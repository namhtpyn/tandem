import { consola } from 'consola';
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';

import { PROPOSAL_KIND } from '#shared/enums';
import type { RoutingProposal } from '#shared/run-verdict';
// Agent runner: dispatch a task to its AI assignee over SSH as ONE ACP
// prompt turn (Agent Client Protocol v1 over stdio), stream session updates
// back, persist the FULL output on the run row (appended in chunks, never
// tailed). Secrets (SSH identity, agent LLM key) are decrypted in memory only
// and NEVER placed on argv — they ride
// a stdin env blob inside the remote shell (byte-count framed ahead of the
// JSON-RPC stream), per the M5 law. One ACP session per task: first dispatch
// creates it, later dispatches resume it (the agent keeps its own task
// memory across runs); the agent PROCESS dies after every turn.
//
// TANDEM_FAKE_RUNNER=1 short-circuits SSH with a synthetic emitter so CI and
// local e2e can exercise the full dispatch→stream→finish loop with no host.
import { nonNull } from '#shared/utils/non-null';

import { asDb, db, type DbExecutor } from '../../db/index';
import { environments, tasks, taskRuns, taskAttachments, taskMessages, user } from '../../db/schema';
import { env } from '../kernel/env';
import { publishChange } from '../kernel/kernel';
import { redisQueue } from '../kernel/queue';
import { buildMcpServersFor, mcpDispatchLine } from '../mcp/mcp.service';
import { decryptSecret } from '../vault/secret/secret-crypto.service';
import { transcriptSnapshotColumns } from './run-transcript';

// FULL output is kept on the run row (user law 2026-10-15: "the task output must
// show full output") — no line tailing; the DB text column carries whatever the
// agent produced.

// stream-flush cadence; overridable so tests can exercise the flush path quickly
function flushMs() {
  return Number(env.TANDEM_RUN_FLUSH_MS ?? 500);
}

// SSE-AMPLIFICATION LAW (#253): RUNS change events ride lifecycle transitions
// (start, settle) plus AT MOST one publish per heartbeat while streaming — never
// the DB-append flush. The row lands at flush cadence (durable); the SSE feed
// re-emits at heartbeat cadence, so the transcript payload ships bounded per
// viewer regardless of output size. Overridable so tests can exercise the gate.
function publishHeartbeatMs() {
  return Number(env.TANDEM_RUN_PUBLISH_MS ?? 3000);
}

// hard cap on one run; a hung agent (frozen process, TCP never drops) becomes a failure
import { getRunTimeoutMs } from '../settings/settings.service';

// failure backoff ladder: consecutive failures -> wait before the next claim
const BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000]; // 1min, 5min, 15min cap
/** consecutive failed work attempts before the task parks for a human — the ladder is bounded */
export const WORK_FAIL_CEILING = 4;

/** quota/limit signatures in run output jump straight to the longest backoff tier */
const QUOTA_PATTERN =
  /(402|429|insufficient[ _]?(quota|credit)|rate.?limit|out of (usage|credits|quota)|exceeded your|billing)/i;

export function backoffFor(failStreak: number, output: string) {
  const quota = QUOTA_PATTERN.test(output);
  if (quota) return nonNull(BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1]);
  return nonNull(BACKOFF_STEPS_MS[Math.min(Math.max(failStreak - 1, 0), BACKOFF_STEPS_MS.length - 1)]);
}

export type RunHandle = {
  runId: string;
  finished: Promise<{ status: FinishedStatus; exitCode: number | null }>;
};

/** live ACP turns by runId — a note sent while a run executes steers it (a second
 * session/prompt on the open stream); gone the moment the turn settles.
 * STEER-HOOK LIFECYCLE (#161, SPEC): each value closes over the run's ACP client
 * context (connection + bridged streams) — an entry surviving its run pins that
 * context forever. executeRun's finally is the single delete point every settle
 * path passes exactly once (the only other delete is a FAILED steer, :96). */
const liveSteers = new Map<string, (text: string) => Promise<boolean>>();

/** live ACP stop hooks by runId — the STOP-RUN VERB's transport (#229): each
 * closes over the run's open stream (session/cancel + cancel-grace kill) and is
 * gone the moment the turn settles — same TRANSIENT lifecycle law as liveSteers. */
const liveStops = new Map<string, () => void>();

/** runIds settled STOPPED by a human stop while their execution is still unwinding
 * (#229) — writer.finish consults it to skip every settle side effect (a stop is
 * not a verdict: no message rewrite, no bounce, no park). Entries live exactly as
 * long as the in-flight execution: added only on a won CAS, deleted in executeRun's
 * finally alongside the hooks. */
const stoppedRuns = new Set<string>();

/** runIds currently INSIDE executeRun's guarded region (guards passed, settle
 * pending). The stop verb consults it to tell a LIVE execution — whose stop-
 * settled marker must survive until the execution's own cleanup — from a dead
 * queued/replayed job whose marker has no future consumer (#291 r3). */
const executingRuns = new Set<string>();

/** test/probe visibility (#291 r3): runIds currently between executeRun's guards
 * and its settle — nonempty only while executions are genuinely mid-flight */
export function executingRunIds(): string[] {
  return [...executingRuns.keys()];
}

/** test/probe visibility (#161/#229): runIds currently holding a live stop hook —
 * must be empty whenever no run is mid-turn (a settled run retains nothing) */
export function liveStopRunIds(): string[] {
  return [...liveStops.keys()];
}

/** test/probe visibility (#291 F9): runIds currently holding a stop-settled
 * marker — nonempty only while a stop is mid-flight or its run is mid-turn */
export function stoppedRunMarkerIds(): string[] {
  return [...stoppedRuns.keys()];
}

/** test/probe visibility (#161): runIds currently holding a live steer hook —
 * must be empty whenever no run is mid-turn (a settled run retains nothing) */
export function liveSteerRunIds(): string[] {
  return [...liveSteers.keys()];
}

/** pure decision: the newest candidate run that is still RUNNING (candidates newest-first) */
export function pickLiveRun(candidates: Array<{ id: string; status: string }>): string | null {
  return candidates.find((r) => r.status === RUN_STATUS.RUNNING)?.id ?? null;
}

/** the runs lookup config — exported so the query shape is pinned by test:
 *  runs joined to THEIR message's task, newest run first (never newest-message) */
export function liveRunsQuery(taskId: string) {
  return {
    columns: { id: true, status: true },
    where: { message: { taskId: { eq: taskId } } },
    orderBy: { startedAt: 'desc', id: 'desc' },
    limit: 10,
  } as const;
}

/** the "newest run of a task" findFirst shape — pinned by test (#163: the check
 * was triplicated; the reaper's copy fetched ALL runs of the task and JS-sorted,
 * an unbounded scan; this is the one shared query: newest started_at, LIMIT 1) */
export function latestRunOfTaskScan(taskId: string) {
  return {
    columns: { id: true },
    where: { message: { taskId: { eq: taskId } } },
    orderBy: { startedAt: 'desc' },
  } as const;
}

/** id of the newest run of a task (startedAt desc) — the single shared helper for
 * every is-this-the-latest-run check (run bounce, superseded-intent, reaper bounce) */
export async function latestRunIdForTask(taskId: string): Promise<string | null> {
  const latest = await db.query.taskRuns.findFirst(latestRunOfTaskScan(taskId));
  return latest?.id ?? null;
}

/** the tasks on this page holding a live RUNNING run — the RUN LOCK bit for
 *  list/board rows (#264). ONE batched join over the page's task ids (runs reach
 *  the task through their thread message — task_runs has no task_id), never a
 *  serialized runningRunIdForTask per row. */
export async function runningTaskIdsFor(taskIds: string[]): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const rows = await db
    .select({ taskId: taskMessages.taskId })
    .from(taskRuns)
    .innerJoin(taskMessages, eq(taskRuns.messageId, taskMessages.id))
    .where(and(inArray(taskMessages.taskId, taskIds), eq(taskRuns.status, RUN_STATUS.RUNNING)));
  return new Set(rows.map((r) => r.taskId));
}

/** the task's live run id, if any — status/assignee edits are locked while it runs.
 *  Queries the RUNS table (runs → its thread message → task), never "newest thread
 *  message": notes dual-write to the thread, so the newest message is usually a
 *  bare note whose runless row answered "stopped" and poisoned both the steer
 *  lookup and the run-lock guard (composer law dead since 2026-10-26). */
export async function runningRunIdForTask(taskId: string): Promise<string | null> {
  const runs = await db.query.taskRuns.findMany(liveRunsQuery(taskId));
  return pickLiveRun(runs);
}

/** steer the task's live run. 'stopped' = no live run (safe to dispatch);
 * 'refused' = a run is live but this turn can't take input (fake runner) */
export async function steerRun(taskId: string, text: string): Promise<'steered' | 'stopped' | 'refused'> {
  const runId = await runningRunIdForTask(taskId);
  if (!runId) return 'stopped';
  const steer = liveSteers.get(runId);
  if (!steer) {
    // the run is live but its turn has not connected yet — the note rides the frozen
    // prompt the turn reads at start, so a message sent during the connect wait is kept
    const appended = await db
      .update(taskRuns)
      .set({
        prompt: sql`coalesce(${taskRuns.prompt}, '') || ${`\n\nMESSAGE FROM THE USER (sent while you were getting ready):\n${text}`}`,
      })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)))
      .returning({ id: taskRuns.id });
    return appended.length ? 'steered' : 'refused';
  }
  const ok = await steer(text).catch(() => false);
  if (!ok) liveSteers.delete(runId);
  return ok ? 'steered' : 'refused';
}

/** STOP-RUN VERB (#229, SPEC): settle the task's live run STOPPED — abort the open
 * ACP turn over the runner's stream (session/cancel, then the cancel-grace kill via
 * the live stop hook), flip the row with ONE guarded write whose CAS is the sole
 * race arbiter against the turn's own settle, publish the change event, and
 * thereby release the RUN LOCK. A stop is NOT a verdict: the TASK row is untouched.
 * Idempotent: no live run, or a run whose turn settled first, returns ok and
 * touches nothing. A stopped REVIEW turn never auto-re-fires (re-firing a stopped
 * reviewer fights the human's stop) — the round parks decision-class. */
export async function stopRunForTask(taskId: string, actorId: string): Promise<{ ok: true; stopped: boolean }> {
  void actorId; // the verb is employee-tier; the actor names nothing on the row (the pill is the verdict)
  // the live-run lookup widened with the run's employee (the review-park check
  // needs the reviewer identity); newest-first, RUNNING only (same WHERE as the
  // run lock's liveRunsQuery — the newest live run IS the run the lock holds)
  const live = (
    await db.query.taskRuns.findMany({
      columns: { id: true, employeeId: true },
      where: { message: { taskId: { eq: taskId } }, status: { eq: RUN_STATUS.RUNNING } },
      orderBy: { startedAt: 'desc', id: 'desc' },
      limit: 10,
    })
  )[0];
  const runId = live?.id ?? null;
  const employeeId = live?.employeeId ?? null;
  if (!runId) return { ok: true, stopped: false };
  // THE MARKER GOES DOWN BEFORE THE HOOK FIRES: a stop hook may resolve the turn
  // synchronously (fake runner) or on the next wire message (real ACP) — either
  // way the turn's settle path must already see the stop-settled marker and skip
  // every side effect (a STOPPED run must never bounce or park the task)
  stoppedRuns.add(runId);
  // EXCEPTION-SAFE MARKER WINDOW (#291 r6): a throw between the add and the CAS
  // completion (db failure, stop-hook throw) must unwind exactly like the lost
  // race — but only when no registered execution owns the marker
  let settled: Array<{ id: string }>;
  try {
    // abort the open turn (no-op when none is registered: pre-turn or queued run —
    // the row flip below is still the settle; the queued job's stale-row guard no-ops)
    liveStops.get(runId)?.();
    settled = await db
      .update(taskRuns)
      .set({
        status: RUN_STATUS.STOPPED,
        exitCode: null,
        output: sql`coalesce(${taskRuns.output}, '') || '\n[run] stopped'`,
        finishedAt: new Date(),
      })
      // the CAS is the arbiter: the turn's own settle (writer.finish / the reaper)
      // winning first keeps ITS verdict and this stop becomes a quiet no-op
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)))
      .returning({ id: taskRuns.id });
  } catch (e) {
    if (!executingRuns.has(runId)) stoppedRuns.delete(runId);
    throw e;
  }
  if (settled.length === 0) {
    // the turn settled first with its own verdict — unwind the marker so a late
    // finish keeps its normal path (the winner owns the outcome)
    stoppedRuns.delete(runId);
    return { ok: true, stopped: false };
  }
  // MARKER LIFECYCLE COMPLETION (#291 r3): the marker's only consumers live inside
  // an executeRun that passed its guards BEFORE this CAS won. With no such
  // execution (queued/backoff job, lost worker), a won CAS means NO future
  // consumer can exist — the row is STOPPED, so a replayed job's stale-row guard
  // refuses and cleans up after itself. Delete at the verb: the wedge-then-stop
  // shape (a wedged run the user stops, whose job never replays) would otherwise
  // leak the entry forever — the exact class this closure exists to end.
  if (!executingRuns.has(runId)) stoppedRuns.delete(runId);
  await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
  await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
  // the RUN LOCK's release must reach list/board viewers (#264, r1 finding):
  // the stop leaves the task row untouched, but their rows' runLocked bit rides
  // the TASKS resource — without this publish the board card stays locked until
  // an unrelated TASKS event lands
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
  // a stopped review turn: the round parks decision-class — owner unblock
  // re-dispatches the parked reviewer (never an auto re-fire against the stop)
  if (employeeId) {
    const pendingReview = await db.query.taskReviews.findFirst({
      columns: { id: true },
      where: { taskId: { eq: taskId }, reviewerId: { eq: employeeId }, status: { eq: REVIEW_STATUS.PENDING } },
    });
    if (pendingReview) {
      // UNDELIVERED RETRY (#420): a STOPPED correction run delivered nothing — re-arm
      // the parked intent so the owner's unblock re-fire carries the block (the stop
      // itself is not a verdict and spends nothing).
      await rearmUndeliveredCorrection(taskId, runId);
      const { parkRound } = await import('./review.service');
      await parkRound(taskId, 'review turn stopped — needs a human', { rearmable: false });
      return { ok: true, stopped: true };
    }
  }
  // a stopped WORK run: the sweep must not bounce it back into the agent — the task parks until a human resumes it
  await parkWorkTask(
    taskId,
    runId,
    'stopped — the task waits for a human: send a message or move its status to resume',
    {
      stopped: true,
    },
  );
  return { ok: true, stopped: true };
}

/** EMPLOYEE REMOVAL, settle half (#370): settle the captured RUNNING REVIEW runs
 *  STOPPED after the user delete commits — the same arbiter as the stop verb. The
 *  in-memory marker is what makes an in-flight turn skip EVERY settle side effect (a
 *  deleted reviewer's late verdict must never park or bounce a round it no longer
 *  owns); the guarded CAS keeps the turn's own settle when it won first (the winner
 *  owns the outcome). Each run is fault-isolated: one wedged row must not stop the
 *  rest. */
export async function stopRunsForRemoval(runIds: string[]): Promise<number> {
  let stopped = 0;
  // dedupe: a capture that joins several pending review rows can name one run twice —
  // the second CAS would MISS and unwind the marker a live execution still owns
  for (const runId of new Set(runIds)) {
    stoppedRuns.add(runId);
    try {
      liveStops.get(runId)?.();
      const settled = await db
        .update(taskRuns)
        .set({
          status: RUN_STATUS.STOPPED,
          exitCode: null,
          output: sql`coalesce(${taskRuns.output}, '') || '\n[run] stopped: employee removed'`,
          finishedAt: new Date(),
        })
        .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)))
        .returning({ id: taskRuns.id });
      if (settled.length === 0) {
        // the turn settled first with its own verdict — unwind the marker
        stoppedRuns.delete(runId);
        continue;
      }
      stopped += 1;
    } catch (e) {
      if (!executingRuns.has(runId)) stoppedRuns.delete(runId);
      consola.warn(`employee removal: could not stop run ${runId}:`, e instanceof Error ? e.message : e);
      continue;
    }
    // no live execution can consume the marker — delete it at the verb (same
    // lifecycle completion as the stop path, #291 r3)
    if (!executingRuns.has(runId)) stoppedRuns.delete(runId);
  }
  if (stopped > 0) {
    await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
    await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
  }
  return stopped;
}

async function logRun(
  taskId: string,
  runId: string,
  body: string,
  meta: Record<string, unknown> = {},
  opts: { publishActivity?: boolean } = {},
) {
  // run bookkeeping lives on the run row + the run card's status pill — no
  // activity row since task_activity retired (2026-10-30). The publishes keep
  // the task surface (thread/review caches) current.
  await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
  // dispatch defers this ping until the run's thread turn exists (see dispatchTask):
  // an activity publish before createRunMessage lets the thread cache rebuild
  // without the run bubble and then keep that stale snapshot
  if (opts.publishActivity !== false) await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
}

/** a note that lands in the thread (never a run card): relayed to the reader's next prompt */
async function logActivityNote(
  taskId: string,
  authorId: string | null,
  body: string,
  meta: Record<string, unknown> = {},
) {
  const { insertActivityMessage } = await import('./thread.service');
  await insertActivityMessage({ taskId, authorId, body, payload: { kind: 'NOTE', ...meta } });
  await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
}

/** PROMPT-INLINE IMAGES (SPEC 2026-10-31): read the split's selected input images
 * for the turn's image content blocks; an unreadable file logs and leaves the
 * agent its staged copy — never fails the dispatch. */
async function readInlineImages(
  taskId: string,
  files: Array<{ id: string; filename: string; mime: string; size: number }> | undefined,
  onLine: (line: string) => void,
): Promise<Array<{ data: string; mimeType: string }>> {
  const out: Array<{ data: string; mimeType: string }> = [];
  for (const f of promptImageSplit(files ?? []).inline) {
    try {
      const bytes = await readAttachmentBytes(taskId, f.id);
      out.push({ data: bytes.toString('base64'), mimeType: f.mime });
    } catch {
      onLine(`[dispatch] inline image ${f.filename} unavailable — the agent should use the staged copy`);
    }
  }
  return out;
}

/** persist the first-contact host key fingerprint (TOFU store, SPEC: Environments) */
export async function saveHostKeyFingerprint(envId: string, fingerprint: string) {
  await db.update(environments).set({ hostKeyFingerprint: fingerprint }).where(eq(environments.id, envId));
}

/** sshPlan + host-key TOFU trust state (host-key law, SPEC: Environments) —
 * every transport built from it verifies through this one store */
function sshPlanOf(plan: {
  env: { id: string; host: string; port: string; username: string; hostKeyFingerprint: string | null };
  sshKey?: string;
  sshPassword?: string;
}): SshPlan {
  return {
    env: plan.env,
    sshKey: plan.sshKey,
    sshPassword: plan.sshPassword,
    envId: plan.env.id,
    knownHostFingerprint: plan.env.hostKeyFingerprint ?? null,
    saveHostFingerprint: (fingerprint) => saveHostKeyFingerprint(plan.env.id, fingerprint),
  };
}

/** push the task's input attachments to the sandbox; failures are logged, never fatal */
export async function pushInputAttachments(
  taskId: string,
  briefData: { attachments?: Array<{ id: string; filename: string; mime: string; size: number; remotePath: string }> },
  sshPlan: SshPlan,
  envName: string,
  loadSshClient: () => Promise<Parameters<typeof pushTaskFiles>[0]>,
  onLine: (line: string) => void,
) {
  try {
    const inputFiles: Array<{ localPath: string; remoteName: string }> = [];
    for (const a of briefData.attachments ?? []) {
      if (await attachmentExists(taskId, a.id))
        inputFiles.push({ localPath: attachmentPath(taskId, a.id), remoteName: a.filename });
    }
    if (inputFiles.length) {
      const ClientCtor = await loadSshClient();
      await pushTaskFiles(ClientCtor, sshPlan, taskId, inputFiles);
      onLine(`[dispatch] pushed ${inputFiles.length} attachment(s) to ${envName}`);
    }
  } catch (e) {
    onLine(`[dispatch] attachment push failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** active-sibling scan for the staging sweep (#160): RUNNING runs of the task
 * EXCLUDING the settling run itself — its own status flips only later, in
 * writer.finish (after collect), so a self-inclusive check would block the
 * sweep forever and out/ would grow until the 50MB cap silently dropped every
 * later deliverable. */
export function sweepActiveSiblingScan(ex: DbExecutor, taskId: string, runId: string) {
  return asDb(ex)
    .select({ id: taskRuns.id })
    .from(taskRuns)
    .innerJoin(taskMessages, eq(taskMessages.id, taskRuns.messageId))
    .where(and(eq(taskRuns.status, RUN_STATUS.RUNNING), eq(taskMessages.taskId, taskId), ne(taskRuns.id, runId)));
}

/** remove the task's whole sandbox staging dir once NO OTHER run of the task is
 * still running (SPEC attachments flow). Best-effort on both sides: a failed
 * sweep never fails a settle, and an active sibling just leaves staging for its
 * own settle to sweep. Returns whether the sweep ran. */
export async function sweepTaskSandboxWhenLastRun(taskId: string, runId: string, sshPlan: SshPlan): Promise<boolean> {
  try {
    const active = await sweepActiveSiblingScan(db, taskId, runId);
    if (active.length > 0) return false;
    const { loadClient } = await import('./ssh-exec.util');
    const ClientCtor = await loadClient();
    await cleanupTaskFiles(ClientCtor, sshPlan, taskId);
    return true;
  } catch {
    /* sweep is best-effort */
    return false;
  }
}

/** after a run settles: collect agent outputs from the sandbox, then clean up when last.
 * Returns the message-attachment tokens for the collected images (RESULT-MESSAGE
 * ATTACHMENTS, SPEC 2026-10-31) — the caller appends them to the run message body. */
export async function settleAttachments(
  taskId: string,
  runId: string,
  sshPlan: SshPlan,
  _status: FinishedStatus,
): Promise<{ collected: number; tokens: string[] }> {
  try {
    const { loadClient } = await import('./ssh-exec.util');
    const ClientCtor = await loadClient();
    const tmp = mkdtempSync(path.join(tmpdir(), 'tandem-out-'));
    try {
      const collected = await collectRunOutputs(ClientCtor, sshPlan, taskId, tmp, COLLECTION_MAX_BYTES);
      const stored: ResultFile[] = [];
      for (const f of collected) {
        try {
          const bytes = Buffer.from(await Bun.file(f.localPath).arrayBuffer());
          const mime = normalizeMime(guessMime(f.filename));
          if (!mimeAllowed(mime)) continue;
          const sha256 = sha256Hex(bytes);
          // idempotent collect (#160): staging survives while a sibling run is
          // active, so the next collect re-lists files this task already stores
          // — a byte-identical output must not become a second row (it would
          // also re-embed old images into every new result message)
          const dups = await db
            .select({ id: taskAttachments.id })
            .from(taskAttachments)
            .where(
              and(
                eq(taskAttachments.taskId, taskId),
                eq(taskAttachments.kind, 'output'),
                eq(taskAttachments.sha256, sha256),
              ),
            );
          if (dups.length > 0) continue;
          const id = uuidv7();
          await saveAttachmentBytes(taskId, id, bytes);
          await db.insert(taskAttachments).values({
            id,
            taskId,
            runId,
            kind: 'output',
            // sandbox filenames are agent-controlled text — never stored raw
            filename: sanitizeFilename(f.filename),
            mime,
            size: bytes.byteLength,
            sha256,
            createdBy: null,
          });
          stored.push({ id, filename: sanitizeFilename(f.filename), mime, size: bytes.byteLength });
        } catch (e) {
          // one unreadable/unstorable file never aborts the rest of the batch
          consola.warn(`[settle] skipped collected output '${f.filename}': ${String(e)}`);
        }
      }
      if (collected.length) {
        await logRun(taskId, runId, `collected ${collected.length} output file(s)`, {
          outputs: collected.map((c) => c.filename),
        });
        await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
      }
      // sweep staging on the SUCCESS path too (#160): the old code returned
      // before cleanup, so out/ only ever grew until the 50MB cap silently
      // dropped all later deliverables
      await sweepTaskSandboxWhenLastRun(taskId, runId, sshPlan);
      return { collected: collected.length, tokens: resultImageTokens(stored) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  } catch {
    /* collection is best-effort; never fail a finished run over it */
  }
  await sweepTaskSandboxWhenLastRun(taskId, runId, sshPlan);
  return { collected: 0, tokens: [] };
}

export function guessMime(filename: string) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    zip: 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}

import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { v7 as uuidv7 } from 'uuid';

import { CHANGE_RESOURCE, CHANGE_ACTION, SECRET_USAGE } from '#shared/enums';
import { CATEGORY, RUN_STATUS, REVIEW_STATUS, type FinishedStatus } from '#shared/enums';
import type { ReviewEnvelope, RunEnvelope } from '#shared/run-verdict';
import { STATUS } from '#shared/status';
// One shared verdict contract: the review brief renders the SAME JSON envelope as the
// work brief (owner no-truncation law: title/description/result/activity ship WHOLE).

import {
  attachmentExists,
  attachmentPath,
  COLLECTION_MAX_BYTES,
  mimeAllowed,
  normalizeMime,
  readAttachmentBytes,
  sanitizeFilename,
  saveAttachmentBytes,
  sha256Hex,
} from './attachments.util';
/** everything the dispatched agent needs, decrypted; returns null pieces when unconfigured */
import { buildBrief, loadBriefData } from './brief.service';
import { promptImageSplit } from './prompt-images.util';
import { recordProposals } from './proposals.service';
import { resultImageTokens, type ResultFile } from './result-attachments.util';
import { recordVerdict, parkRound, currentRound, dispatchedReviewRoundRow } from './review.service';
import type { SshPlan } from './ssh-exec.util';
import { collectRunOutputs, cleanupTaskFiles, pushTaskFiles, ensureOutDir } from './ssh-files.util';
import { appendMessageAttachments, createRunMessage, updateRunMessageBody } from './thread.service';
import { submitResult, askQuestion } from './workflow.service';

export async function loadDispatchPlan(taskId: string) {
  const taskRows = await db.query.tasks.findMany({
    columns: { id: true, title: true, description: true, assigneeId: true },
    where: { id: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  const task = taskRows[0];
  if (!task) throw new Error('task not found');
  if (!task.assigneeId) throw new Error('task has no assignee');
  const aiRows = await db.query.aiEmployees.findMany({
    columns: {
      userId: true,
      environmentId: true,
      executable: true,
      providerId: true,
      model: true,
      apiKeySecretId: true,
    },
    where: { userId: { eq: task.assigneeId } },
    orderBy: { userId: 'asc' },
  });
  const ai = aiRows[0];
  if (!ai) throw new Error('assignee is not an AI employee');
  const envRows = await db.query.environments.findMany({
    columns: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      secretId: true,
      secretUsage: true,
      hostKeyFingerprint: true,
    },
    where: { id: { eq: ai.environmentId } },
    orderBy: { createdAt: 'asc' },
  });
  const env = envRows[0];
  /* v8 ignore next -- FK prevents a dangling environment_id; kept as defense */
  if (!env) throw new Error('agent environment not found');
  const empRows = await db.query.user.findMany({
    columns: { name: true },
    where: { id: { eq: ai.userId } },
    orderBy: { createdAt: 'asc' },
  });

  // SSH secret (key or password)
  let sshKey: string | undefined;
  let sshPassword: string | undefined;
  if (env.secretId) {
    // FK is ON DELETE SET NULL: a present secretId implies the row exists
    const secret = nonNull(
      (
        await db.query.vaultSecrets.findMany({
          columns: { ciphertext: true },
          where: { id: { eq: env.secretId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const plain = decryptSecret(secret.ciphertext);
    if (env.secretUsage === SECRET_USAGE.PASSWORD) sshPassword = plain;
    else sshKey = plain;
  }

  // agent LLM access: provider endpoint + key + pinned model
  let llmEnv: Record<string, string> = {};
  if (ai.providerId && ai.model && ai.apiKeySecretId) {
    // all three FKs resolve (SET NULL on delete): present ids imply present rows
    const provider = nonNull(
      (
        await db.query.modelProviders.findMany({
          columns: { baseUrl: true },
          where: { id: { eq: ai.providerId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const keySecret = nonNull(
      (
        await db.query.vaultSecrets.findMany({
          columns: { ciphertext: true },
          where: { id: { eq: ai.apiKeySecretId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const key = decryptSecret(keySecret.ciphertext);
    llmEnv = {
      CUSTOM_API_KEY: key,
      CUSTOM_BASE_URL: provider.baseUrl,
      HERMES_MODEL: ai.model,
    };
  }

  /* v8 ignore next -- ?? 'agent' arm is FK-protected (ai row implies user row) */
  return { task, ai, env, envName: env.name, agentName: empRows[0]?.name ?? 'agent', sshKey, sshPassword, llmEnv };
}

/** the employee's latest ACP session on this task (per task PER EMPLOYEE —
 * reviewers and assignees never share a session). Null = first turn: session/new. */
async function lastSessionFor(taskId: string, employeeId: string, excludeRunId?: string) {
  // excludeRunId: the CURRENT run's own row (inserted before the turn, sessionId
  // still null) would otherwise shadow the previous run's session.
  const conds = [eq(taskMessages.taskId, taskId), eq(taskRuns.employeeId, employeeId)];
  if (excludeRunId) conds.push(ne(taskRuns.id, excludeRunId));
  const row = (
    await db
      .select({ sessionId: taskRuns.sessionId })
      .from(taskRuns)
      .innerJoin(taskMessages, eq(taskMessages.id, taskRuns.messageId))
      .where(and(...conds))
      .orderBy(desc(taskRuns.startedAt))
      .limit(1)
  )[0];
  return row?.sessionId ?? null;
}

/** REVIEW LAW: a review turn runs ON the task but BY a reviewer — their own AI env,
 * their own ACP session (per task PER EMPLOYEE — never the assignee's session), and a
 * review brief carrying the submitted result. Envelope settles the verdict at run end. */
export async function loadReviewPlan(taskId: string, reviewerId: string, resultBody: string, correction = false) {
  const base = await loadDispatchPlanFor(reviewerId, taskId);
  // reviewer's own session on this task = their latest run's sessionId (null on first).
  // correction (#276): structured flag — the fake runner keys on the PLAN, never on
  // user-authored brief content.
  return {
    ...base,
    review: { reviewerId, resultBody, correction, resumeSessionId: await lastSessionFor(taskId, reviewerId) },
  };
}

/** loadDispatchPlan for a specific employee (the reviewer), not the task assignee.
 * Same secret/LLM loading as the assignee path — a reviewer turn is a real run. */
async function loadDispatchPlanFor(employeeId: string, taskId: string) {
  const taskRows = await db.query.tasks.findMany({
    columns: { id: true, title: true, description: true, assigneeId: true },
    where: { id: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  const task = taskRows[0];
  if (!task) throw new Error('task not found');
  const aiRows = await db.query.aiEmployees.findMany({
    columns: {
      userId: true,
      environmentId: true,
      executable: true,
      providerId: true,
      model: true,
      apiKeySecretId: true,
    },
    where: { userId: { eq: employeeId } },
    orderBy: { userId: 'asc' },
  });
  const ai = aiRows[0];
  if (!ai) throw new Error('reviewer is not an AI employee');
  const envRows = await db.query.environments.findMany({
    columns: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      secretId: true,
      secretUsage: true,
      hostKeyFingerprint: true,
    },
    where: { id: { eq: ai.environmentId } },
    orderBy: { createdAt: 'asc' },
  });
  const env = envRows[0];
  /* v8 ignore next -- FK prevents a dangling environment_id; kept as defense */
  if (!env) throw new Error('agent environment not found');
  const empRows = await db.query.user.findMany({
    columns: { name: true },
    where: { id: { eq: employeeId } },
    orderBy: { createdAt: 'asc' },
  });

  let sshKey: string | undefined;
  let sshPassword: string | undefined;
  if (env.secretId) {
    const secret = nonNull(
      (
        await db.query.vaultSecrets.findMany({
          columns: { ciphertext: true },
          where: { id: { eq: env.secretId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const plain = decryptSecret(secret.ciphertext);
    if (env.secretUsage === SECRET_USAGE.PASSWORD) sshPassword = plain;
    else sshKey = plain;
  }
  let llmEnv: Record<string, string> = {};
  if (ai.providerId && ai.model && ai.apiKeySecretId) {
    const provider = nonNull(
      (
        await db.query.modelProviders.findMany({
          columns: { baseUrl: true },
          where: { id: { eq: ai.providerId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const keySecret = nonNull(
      (
        await db.query.vaultSecrets.findMany({
          columns: { ciphertext: true },
          where: { id: { eq: ai.apiKeySecretId } },
          orderBy: { createdAt: 'asc' },
        })
      )[0],
    );
    const key = decryptSecret(keySecret.ciphertext);
    llmEnv = { CUSTOM_API_KEY: key, CUSTOM_BASE_URL: provider.baseUrl, HERMES_MODEL: ai.model };
  }
  /* v8 ignore next -- ?? 'reviewer' arm is FK-protected (ai row implies user row) */
  return { task, ai, env, envName: env.name, agentName: empRows[0]?.name ?? 'reviewer', sshKey, sshPassword, llmEnv };
}

/** REVIEW LAW: the brief for a review turn — reviewer identity, the task under
 * review, the submitted result, and the verdict contract. Ends like every brief:
 * the SAME RunVerdictSchema JSON envelope (no marker fallback — only the parser's
 * contract parses), and NO truncation — the reviewer must see the whole ticket. */
/** routing folded into the envelope: map the settled verdict's optional fields to proposal payloads */
function envelopeProposals(envelope: RunEnvelope | null): RoutingProposal[] {
  const payloads: RoutingProposal[] = [];
  if (envelope?.subtasks?.length) payloads.push({ kind: PROPOSAL_KIND.SUBTASKS, items: envelope.subtasks });
  if (envelope?.reassign)
    payloads.push({
      kind: PROPOSAL_KIND.REASSIGN,
      targetName: envelope.reassign.assigneeName,
      reason: envelope.reassign.reason,
    });
  return payloads;
}

/** the env blob written to the remote agent's stdin (never argv) */
/** hermes reads the API key for a custom endpoint from <VENDOR>_API_KEY where VENDOR is
 * derived from the endpoint HOST (registrable label, api./www. stripped, non-alnum -> _,
 * uppercase). Mirrors hermes_cli _host_derived_api_key; empty string when the host yields
 * nothing (IPs, loopback, single-label hosts). */
export function hostDerivedKeyEnv(baseUrl: string) {
  try {
    const host = new URL(baseUrl).hostname;
    const tld = nonNull(host.split('.').pop());
    if (host === 'localhost' || /\d/.test(tld)) return 'CUSTOM_API_KEY';
    const labels = host.split('.').filter(Boolean);
    while (labels.length && ['api', 'www'].includes(nonNull(labels[0]))) labels.shift();
    if (labels.length < 2) return 'CUSTOM_API_KEY';
    const vendor = nonNull(labels[labels.length - 2])
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase();
    if (!vendor || !/^[A-Z]/.test(vendor) || ['OPENAI', 'OPENROUTER', 'OLLAMA'].includes(vendor))
      return 'CUSTOM_API_KEY';
    return `${vendor}_API_KEY`;
  } catch {
    return 'CUSTOM_API_KEY';
  }
}

/** shell-quote one value for a single-quoted blob slot: every ' becomes '\''
 * (close quote, escaped quote, reopen) so nothing can break out of the assignment */
export function shQ(v: string) {
  return v.replace(/'/g, `'\\''`);
}

export function buildEnvBlob(plan: Awaited<ReturnType<typeof loadDispatchPlan>>, _tandemUrl: string) {
  return [
    // set -a: every assignment below is EXPORTED to the agent child process env
    // (plain `VAR=...` after `.` only sets shell vars, hermes would see nothing)
    'set -a',
    // non-interactive ssh shells get a minimal PATH (~/.local/bin, ~/.bun/bin missing) —
    // extend it or the agent executable is 'command not found' (exit 127)
    // double quotes: $HOME/$PATH must EXPAND when the blob is sourced
    `PATH="/opt/hermes/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"`,
    `CUSTOM_BASE_URL='${shQ(plan.llmEnv.CUSTOM_BASE_URL ?? '')}'`,
    // hermes's credential ladder is HOST-GATED: for host a.b.example.com it reads only
    // <BEXAMPLE>_API_KEY (registrable label of the host), NOT CUSTOM_API_KEY, for the chat
    // call. Emit BOTH so any OpenAI-compat client works while hermes finds its key.
    `CUSTOM_API_KEY='${shQ(plan.llmEnv.CUSTOM_API_KEY ?? '')}'`,
    // hermes host-gated credential (mirrors _host_derived_api_key: drop leading api./www.,
    // take the registrable label pair, strip non-alnum, uppercase) + keep CUSTOM_API_KEY for
    // every other OpenAI-compatible client
    `${hostDerivedKeyEnv(plan.llmEnv.CUSTOM_BASE_URL ?? '')}='${shQ(plan.llmEnv.CUSTOM_API_KEY ?? '')}'`,
    `HERMES_MODEL='${shQ(plan.llmEnv.HERMES_MODEL ?? '')}'`,
    `TANDEM_TASK_ID='${shQ(plan.task.id)}'`,
    // NO HERMES_HOME override: the host's own agent home is the employee's
    // environment; per-task isolation comes from ACP sessions, not homes

    'set +a',
    // shQ escapes EVERY value: titles carry quotes/spaces; an unescaped ' would
    // close the assignment and execute injected words when the blob is sourced
    `TANDEM_TASK_TITLE='${shQ(plan.task.title)}'`,
    '',
  ].join('\n');
}

/** fake runner: synthetic streaming emitter for tests/CI */
export function fakeScriptFromEnv(
  envName?: 'TANDEM_FAKE_SCRIPT' | 'TANDEM_FAKE_SCRIPT_REVIEW' | 'TANDEM_FAKE_SCRIPT_REVIEW_CORRECTED',
): string[] | null {
  const raw = env[envName ?? 'TANDEM_FAKE_SCRIPT'];
  if (!raw) return null;
  return raw.split('\n');
}

function fakeRun(
  onLine: (line: string) => void,
  scriptOverride?: string[],
  onStop?: (stop: () => void) => void,
): RunHandle {
  const script = scriptOverride ??
    fakeScriptFromEnv() ?? [
      'thinking about the task…',
      'reading context',
      'working: step 1/3',
      'working: step 2/3',
      'working: step 3/3',
      'RESULT: task complete as requested',
    ];

  const runId = uuidv7();
  // executor assigns synchronously — definite-assignment asserted for the CFA
  let finished!: (v: { status: FinishedStatus; exitCode: number | null }) => void;
  const promise = new Promise<{ status: FinishedStatus; exitCode: number | null }>((resolve) => {
    finished = resolve;
  });
  // STOP-RUN VERB (#229): the fake turn is stoppable exactly like a real one —
  // the registered hook resolves the turn STOPPED (the stop path's CAS wins the
  // row; the e2e suite drives the human stop through this)
  onStop?.(() => finished({ status: RUN_STATUS.STOPPED, exitCode: null }));
  void (async () => {
    const delay = Number(env.TANDEM_FAKE_DELAY_MS ?? 30);
    for (const line of script) {
      // ::wait:<ms> — a silent pause inside the script (e2e live-window: a run
      // must stay RUNNING long enough for a human stop click to land)
      const wait = /^::wait:(\d+)$/.exec(line);
      if (wait) {
        await new Promise((r) => setTimeout(r, Number(wait[1])));
        continue;
      }
      await new Promise((r) => setTimeout(r, delay));
      onLine(line);
    }
    // TANDEM_FAKE_FAIL=1: the fake run FAILS (drives the backoff ladder in tests
    // without the ssh emitError choreography, which hung under CI coverage runs)
    const failed = env.TANDEM_FAKE_FAIL === '1';
    finished({ status: failed ? RUN_STATUS.FAILED : RUN_STATUS.DONE, exitCode: failed ? 1 : 0 });
  })();
  return { runId, finished: promise };
}

/**
 * Run-level retry law (owner ruling 2026-10-28, task 01a182f2): a dispatch intent is
 * ONE run row. Transport failures (SSH refused, plan load, pre-turn errors) are
 * retried by BullMQ ON THE SAME ROW — same frozen prompt, appended output — so a
 * retry can never drift the prompt the way scan-loop re-enqueues did (fresh
 * `buildBrief` per attempt pulled newer context each time). Attempts live on the
 * job (DISPATCH_ATTEMPTS + custom ladder backoff); `task_runs.attempts` mirrors the
 * executions for the UI. The task-level ladder (fail_streak/dispatch_after) now only
 * governs the NEXT dispatch intent after a run settles FAILED.
 */
export const DISPATCH_ATTEMPTS = 4; // first try + 3 retries = the 60s/5m/15m ladder

/** per-agent dispatch queue name (bullmq forbids ':' in queue names). The optional
 * namespace is set per test file (worker-setup.ts) so a file's queues can never
 * collide with a zombie worker left by a previous file sharing the same process
 * and redis db index. */
export function dispatchQueueName(employeeId: string) {
  const ns = process.env.TANDEM_QUEUE_NS;
  return `${DISPATCH_QUEUE_PREFIX}${ns ? `-${ns}` : ''}-${employeeId}`;
}

export const DISPATCH_QUEUE_PREFIX = 'tandem-dispatch';

/** the dispatch job payload — the RUN is the unit of work (identity only; the row
 * owns the frozen prompt/output, never the queue) */
export type DispatchJob = {
  runId: string;
  tandemUrl: string;
  reviewBy?: string;
  resultBody?: string;
  verdictCorrection?: boolean;
};

/** dispatch intent options — review turns carry their reviewer + the body being reviewed.
 * verdictCorrection (VERDICT-LESS CORRECTION #276): set ONLY by the verdict-less
 * settle path's bounded re-dispatch — the frozen brief then carries the CORRECTION
 * block (never on a first-turn brief). verdictlessReviewerId binds the block to
 * THAT reviewer: a different pending reviewer picked by the sequential loop gets a
 * clean first-turn brief. */
export type DispatchOpts = {
  reviewBy?: string;
  resultBody?: string;
  verdictCorrection?: boolean;
  verdictlessReviewerId?: string;
  /** TARGET a specific reviewer's pending row (the stalled-review sweep decided on THAT
   *  row; the plain mint would otherwise dispatch the round's first pending AI reviewer,
   *  which may be the one that already had a turn — #397 r2). */
  targetReviewerId?: string;
  /** SKIP a reviewer whose newest run this round already reached DONE (#402 r6): the
   *  settle owns them — a settled turn either resolved the row or minted the next one,
   *  and a LOST settle is replayed by the settle-replay arm. Only the lazy mint fired by
   *  ANOTHER reviewer's verdict sets this; the recovery callers (owner unblock-resume,
   *  removal/heal re-fires) keep the fallback so a parked round can never strand. */
  skipSettled?: boolean;
  /** the round the caller's settle was DISPATCHED for (#380): a verdict-less correction
   *  that loses the mint lock parks its intent against THIS round, never against whatever
   *  `currentRound` would read later (a new round's first-turn brief must not carry the
   *  block, and the park must land synchronously with the lock check). */
  round?: number;
};

/** DISPATCH CLAIM LAW (#162, SPEC): the dispatch claim is ONE conditional flip of
 * the task row — status must still be in a ready-category when the flip lands; the
 * flip's RETURNING arbitrates every concurrent claimant (scan tick × direct paths ×
 * manual dispatch) so exactly one wins. 0 rows = lost the race = stale duplicate:
 * the caller aborts PRE-INSERT (no run row, no dispatch note, no thread turn, no
 * per-agent job, no cap consumption — a stale dispatch call must quietly no-op).
 * CLAIM-RUN ATOMICITY (#406): the claim runs INSIDE the caller's transaction, together
 * with the run's message + RUNNING row, and pins the assignee the plan was built for
 * (a reassignment in the plan→claim window loses the claim instead of dispatching the
 * stale assignee). The executor and the assignee are REQUIRED — a bare autocommit flip
 * would reproduce the claim-without-run window this law closes. */
export async function claimTaskForDispatch(taskId: string, ex: DbExecutor, assigneeId: string): Promise<boolean> {
  const d = asDb(ex);
  const ready = await d.query.taskStatuses.findMany({
    columns: { id: true },
    where: { category: { eq: 'ready' } },
  });
  if (ready.length === 0) return false;
  const claimed = await d
    .update(tasks)
    .set({ status: STATUS.doing, updatedAt: new Date() })
    .where(
      and(
        eq(tasks.id, taskId),
        inArray(
          tasks.status,
          ready.map((s) => s.id),
        ),
        // the claim authorises THIS plan: a concurrent reassignment must not dispatch
        // the assignee the plan was read for (#406)
        eq(tasks.assigneeId, assigneeId),
      ),
    )
    .returning({ id: tasks.id });
  return claimed.length > 0;
}

/** PLAN-RETRY LAW (#406): a work dispatch's plan/brief read failure flips NOTHING
 * (there is no claim state to heal), but it must not leave the task at the head of the
 * scan — the scan takes ONE candidate per tick (oldest first), so a single unplannable
 * task (e.g. an environment secret that no longer decrypts) would occupy every tick
 * and stall EVERY agent. Defer its next attempt instead; the error still surfaces to
 * the caller. The write only ever PUSHES the task later (a longer failure-ladder
 * backoff is preserved) and a review turn defers nothing — it has no scan attempt. */
const PLAN_RETRY_MS = 60_000;

async function deferUnplannable(taskId: string) {
  const until = new Date(Date.now() + PLAN_RETRY_MS);
  await db
    .update(tasks)
    .set({ dispatchAfter: until, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), or(isNull(tasks.dispatchAfter), lt(tasks.dispatchAfter, until))));
}

/** the run's plan + frozen brief — every read createRun needs, all BEFORE its write
 * transaction. Review turns run ON the task but must not claim it: flipping
 * in-review → doing here would make the human verdict verbs (approve/request-changes)
 * throw on the status gate — only the ASSIGNEE's dispatch owns the doing transition. */
async function loadPlanAndBrief(taskId: string, opts?: DispatchOpts) {
  try {
    const plan: Awaited<ReturnType<typeof loadDispatchPlan>> & {
      review?: Awaited<ReturnType<typeof loadReviewPlan>>['review'];
    } = opts?.reviewBy // eslint-disable-line @typescript-eslint/consistent-type-definitions -- union widening
      ? await loadReviewPlan(taskId, opts.reviewBy, opts.resultBody ?? '', opts?.verdictCorrection === true)
      : await loadDispatchPlan(taskId);

    // freeze the brief NOW (the drift fix): every attempt of this run replays exactly
    // this prompt — no rebuild at retry time. Review turns compose through the SAME
    // buildBrief in review mode (org, company, task-under-review, relay, submitted
    // result, collected evidence, verdict contract — one composer, no parallel system).
    const briefData = await loadBriefData(taskId, plan.ai.userId, { review: Boolean(plan.review) });
    let reviewCtx: { resultBody: string; verdictsSoFar: string[]; correction?: boolean } | undefined;
    if (plan.review) {
      const { verdictsSoFarFor } = await import('./review.service');
      reviewCtx = {
        resultBody: plan.review.resultBody,
        verdictsSoFar: await verdictsSoFarFor(taskId),
        correction: opts?.verdictCorrection === true,
      };
    }
    const brief = buildBrief({
      ...briefData,
      outDir: `~/.tandem/${taskId}/attachments/out/`,
      review: reviewCtx,
      workCorrection: opts?.verdictCorrection === true && !plan.review,
    });
    return { plan, brief };
  } catch (e) {
    // never mask the cause: the deferral is best-effort, the original error wins.
    // A review turn has no scan attempt to defer — its failure belongs to the round.
    if (!opts?.reviewBy) await deferUnplannable(taskId).catch(() => {});
    throw e;
  }
}

/** create the run row for a dispatch intent: claim the task (conditional flip — the
 * race arbiter), write the dispatch note, create the run's thread turn, freeze the
 * brief on the row. Transport-neutral — the caller enqueues {runId} (or executes
 * inline in tests). Returns null when the claim was lost — the loser is a stale
 * duplicate and must not insert anything (CLAIM LAW #162).
 *
 * CLAIM-RUN ATOMICITY (#406): every READ (plan, brief, verdict history) lands BEFORE
 * the write transaction, so a read failure flips NOTHING (PLAN-RETRY LAW defers the
 * task instead of leaving it at the scan's head); the claim, the run's thread message
 * and the RUNNING run row then commit in ONE transaction. A task in a working status
 * therefore always has its live run row committed with it — the composer's liveness
 * gate (steer / running-run reads), the per-agent cap and the liveness sweep can
 * never observe a claim without a run. */
export async function createRun(
  taskId: string,
  opts?: DispatchOpts,
): Promise<{ runId: string; employeeId: string } | null> {
  // every read happens before the write transaction (PLAN-RETRY LAW below)
  const { plan, brief } = await loadPlanAndBrief(taskId, opts);

  const runId = uuidv7();
  const won = await db.transaction(async (tx) => {
    if (!opts?.reviewBy) {
      const d = asDb(tx);
      // LOCK ORDER (#400/#406): key-share the employee row this transaction later
      // FK-references (task_messages.author_id, task_runs.employee_id) in ONE
      // statement BEFORE the tasks row — the employee-delete path holds a user row
      // while its ON DELETE SET NULL action reaches tasks, so any user lock taken
      // AFTER the task row inverts the order and deadlocks (40P01).
      const locked = await d.select({ id: user.id }).from(user).where(eq(user.id, plan.ai.userId)).for('key share');
      // a vanished employee row is a LOST attempt, never a raw FK error (#400)
      if (locked.length === 0) return false;
      if (!(await claimTaskForDispatch(taskId, tx, nonNull(plan.task.assigneeId)))) return false;
    }
    // the run's thread turn: message first (blank body — settle parses the result
    // into it), the run row links the task through it. Same transaction as the
    // claim, so a claimed task can never be seen without its live run.
    const messageId = await createRunMessage({ taskId, authorId: plan.ai.userId }, tx);
    await tx.insert(taskRuns).values({
      id: runId,
      messageId,
      employeeId: plan.ai.userId,
      environmentId: plan.env.id,
      status: RUN_STATUS.RUNNING,
      output: '',
      attempts: 1,
      prompt: brief,
      // VERDICT-LESS CORRECTION identity (#276/#420): the run row's write record —
      // the delivered-check and the undelivered-retry re-arm read THIS, never the
      // brief text (an echoed marker line in agent-controlled text is forgeable)
      verdictCorrection: opts?.verdictCorrection === true,
    });
    return true;
  });
  if (!won) return null;
  // only now is the thread turn complete — publish the activity ping here so a
  // listener rebuilding off it sees the run bubble, not a message-less gap
  await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
  await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
  // the doing flip happened inside the claim transaction (see above — #406)
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);

  return { runId, employeeId: plan.ai.userId };
}

/** settle a failed run's TASK side: bounce to ready under the fail-streak ladder so
 * the NEXT dispatch intent waits. Only the latest run of a still-doing task may
 * bounce it — a cancelled/done/waiting-answer/in-review task is never resurrected. */
/** a work task that cannot continue on its own parks on its owner (blocked, origin kept, no auto re-arm) */
async function parkWorkTask(taskId: string, runId: string, why: string, meta: Record<string, unknown> = {}) {
  const cats = await db.query.taskStatuses.findMany({ columns: { id: true, category: true } });
  const workingIds = cats.filter((c) => c.category === CATEGORY.WORKING).map((c) => c.id);
  if (workingIds.length === 0) return false;
  const parked = await db
    .update(tasks)
    .set({
      status: STATUS.blocked,
      parkFromStatus: sql`${tasks.status}`,
      preBlockStatus: null,
      parkRearmAttempts: 0,
      parkRearmAfter: null,
      updatedAt: new Date(),
    })
    .where(and(eq(tasks.id, taskId), inArray(tasks.status, workingIds)))
    .returning({ id: tasks.id });
  if (!parked.length) return false;
  await logActivityNote(taskId, null, why, { workPark: true, runId, ...meta });
  return true;
}

async function bounceTaskAfterRun(taskId: string, runId: string, output: string) {
  const current = (
    await db.query.tasks.findMany({
      columns: { status: true, failStreak: true },
      where: { id: { eq: taskId } },
      orderBy: { createdAt: 'asc' },
    })
  )[0];
  // only bounce the task if this was its latest run (shared findFirst, #163)
  const latestRunId = await latestRunIdForTask(taskId);
  if (latestRunId !== runId || !current) return;
  // CATEGORY-GATE LAW (#336): any WORKING-category status rides the fail ladder (a
  // custom working status bounces exactly like seeded doing); terminal/paused/waiting
  // rows are never resurrected.
  const catRows = await db.query.taskStatuses.findMany({
    columns: { id: true, category: true },
    where: { id: { eq: current.status } },
  });
  if (catRows.find((r) => r.id === current.status)?.category !== CATEGORY.WORKING) return;
  const streak = current.failStreak + 1;
  if (streak >= WORK_FAIL_CEILING) {
    const parked = await db
      .update(tasks)
      .set({
        status: STATUS.blocked,
        parkFromStatus: current.status,
        preBlockStatus: null,
        parkRearmAttempts: 0,
        parkRearmAfter: null,
        failStreak: streak,
        dispatchAfter: null,
        updatedAt: new Date(),
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, current.status)))
      .returning({ id: tasks.id });
    if (!parked.length) return;
    await logActivityNote(taskId, null, `gave up after ${streak} failed attempts — parked for a human`, {
      workFailCeiling: true,
      streak,
    });
    return;
  }
  const waitMs = backoffFor(streak, output);
  const bounced = await db
    .update(tasks)
    .set({
      status: STATUS.todo,
      failStreak: streak,
      dispatchAfter: new Date(Date.now() + waitMs),
      updatedAt: new Date(),
    })
    // atomic re-check of the guard: a settle/cancel between read and write wins —
    // the bounce only lands on the status this call READ (#336)
    .where(and(eq(tasks.id, taskId), eq(tasks.status, current.status)))
    .returning({ id: tasks.id });
  if (!bounced.length) return; // raced with a status change — nothing to retry
  /* v8 ignore next -- the catch only guards a task deleted between the update and the log */
  await logRun(taskId, runId, `retry scheduled in ${Math.round(waitMs / 60_000)} min (streak ${streak})`, {
    backoffMs: waitMs,
  }).catch(() => {});
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
}

/** enqueue a created run for execution on the per-agent queue. Throws when redis is
 * unreachable — callers decide the retry (the scan's next tick / the RPC error). */
export async function enqueueRun(runId: string, employeeId: string, tandemUrl: string, opts?: DispatchOpts) {
  const hub = await redisQueue();
  await hub.enqueue<DispatchJob>(
    dispatchQueueName(employeeId),
    {
      runId,
      tandemUrl,
      reviewBy: opts?.reviewBy,
      resultBody: opts?.resultBody,
      verdictCorrection: opts?.verdictCorrection === true,
    },
    {
      attempts: DISPATCH_ATTEMPTS,
      jobId: runId,
      removeOnComplete: true,
      // custom strategy = the owner ladder; the worker registers the fn
      backoff: { type: 'custom' },
    },
  );
}

/** dispatch a task to its AI assignee: create the run row (frozen brief) and enqueue
 * it. Returns immediately — the per-agent worker executes; BullMQ retries transport
 * failures on the same row. */
export async function dispatchTask(
  taskId: string,
  tandemUrl: string,
  opts?: DispatchOpts,
): Promise<{ runId: string | null }> {
  // a lost claim is a stale duplicate: quiet no-op, nothing inserted (CLAIM LAW #162)
  const claimed = await createRun(taskId, opts);
  if (!claimed) return { runId: null };
  const { runId, employeeId } = claimed;
  try {
    await enqueueRun(runId, employeeId, tandemUrl, opts);
  } catch (e) {
    // redis down between create and enqueue: settle the row so it can't hang RUNNING
    // past its timeout. Work dispatches bounce the task — the scan/ladder re-dispatches
    // a fresh intent with a fresh frozen brief. REVIEW dispatches never bounce the
    // work task (#292 r1): the review lifecycle owns recovery (park/re-arm in-review;
    // the round-open window fails the submit with the task left working).
    const msg = e instanceof Error ? e.message : String(e);
    if (!opts?.reviewBy) await bounceTaskAfterRun(taskId, runId, `[dispatch] enqueue failed: ${msg}`);
    await db
      .update(taskRuns)
      .set({
        status: RUN_STATUS.FAILED,
        exitCode: null,
        output: `[dispatch] enqueue failed: ${msg}`,
        finishedAt: new Date(),
      })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)));
    throw e;
  }
  return { runId };
}

/** a user row still names this reviewer — the discriminator between a reviewer the
 *  employee delete removed (the removal owns their round; a late/failed turn is a
 *  quiet no-op, #370) and a live reviewer (every anomaly path parks as specced). */
async function reviewerExists(reviewerId: string): Promise<boolean> {
  const row = await db.query.user.findFirst({ columns: { id: true }, where: { id: { eq: reviewerId } } });
  return Boolean(row);
}

/** review-turn failure park (settle throw / FAILED turn) that SKIPS a reviewer the
 *  employee delete already removed (#370): the removal settle owns that round — a
 *  late/failed turn instead resumes the queue (the departing reviewer's turn is done,
 *  so the task-wide mint guard no longer suppresses the next reviewer). A live
 *  reviewer parks exactly as specced (#199/#211), rearmable unless the caller says
 *  otherwise. */
async function parkReviewTurnFailure(
  taskId: string,
  reviewerId: string,
  why: string,
  opts: { rearmable?: boolean } = { rearmable: true },
) {
  if (!(await reviewerExists(reviewerId))) {
    try {
      const { resumeReviewQueueAfterRemoval } = await import('./review.service');
      await resumeReviewQueueAfterRemoval(taskId);
    } catch (e) {
      consola.warn(
        `deleted reviewer: could not resume the review queue for task ${taskId}:`,
        e instanceof Error ? e.message : e,
      );
    }
    return;
  }
  await parkRound(taskId, why, opts);
}

/** UNDELIVERED CORRECTION RE-ARM (#420): detect whether a just-settled (FAILED/STOPPED/
 *  reaped) run was the correction retry itself — its row carries the verdict_correction
 *  WRITE RECORD set at its dispatch (never brief-text forensics: an echoed marker line
 *  in agent-controlled brief text is forgeable) — and re-arm the parked intent for its
 *  dispatched (task, reviewer, round) so the park restore's plain re-fire dispatches
 *  WITH the block. A plain run, or one without a binding round row (removal-owned,
 *  round closed), arms nothing. Best-effort by contract: the failure park must proceed
 *  even if this read dies. */
export async function rearmUndeliveredCorrection(taskId: string, runId: string): Promise<void> {
  try {
    const runRows = await db
      .select({
        employeeId: taskRuns.employeeId,
        startedAt: taskRuns.startedAt,
        verdictCorrection: taskRuns.verdictCorrection,
      })
      .from(taskRuns)
      .where(eq(taskRuns.id, runId))
      .limit(1);
    const run = runRows[0];
    if (!run?.employeeId) return;
    if (run.verdictCorrection !== true) return;
    const { dispatchedReviewRoundRow, rearmReviewMintIntent } = await import('./review.service');
    const binding = await dispatchedReviewRoundRow(taskId, run.employeeId, run.startedAt);
    if (!binding) return;
    rearmReviewMintIntent(taskId, run.employeeId, binding.round);
  } catch (e) {
    consola.warn(`correction re-arm read failed for task ${taskId} run ${runId}:`, e instanceof Error ? e.message : e);
  }
}

/** REVIEW LAW: a review turn's envelope writes the reviewer's verdict row
 * ([RESULT] approve / [BLOCKED] change request); a verdict-less review NEVER
 * silently approves — it re-dispatches once per round with the CORRECTION block,
 * then parks on the owner. Exported for the per-round-bound unit pin (#276). */
export async function settleReviewVerdict(
  taskId: string,
  reviewerId: string,
  envelope: ReviewEnvelope | null,
  runStartedAt: Date,
) {
  // SETTLE BINDING (ALL kinds — #276 blind-review r7): one read resolves the round
  // THIS run was minted for and its row. A settle bound to an older closed round is
  // a quiet no-op for EVERY envelope kind — a stale verdict must not run that
  // round's end-of-round matrix (it would flip the task and cancel the LIVE round's
  // obligations), and a stale referral must not rewrite the live roster. A null
  // binding is an anomaly (rows are minted before any dispatch) and parks.
  const binding = await dispatchedReviewRoundRow(taskId, reviewerId, runStartedAt);
  const current = await currentRound(taskId);
  if (!binding) {
    // EMPLOYEE REMOVAL (#370): a reviewer deleted mid-turn has no row left to bind —
    // the removal voided it and OWNS the round. The late verdict is not an anomaly:
    // check the reviewer still exists before parking a round this run no longer owns.
    // A deleted reviewer instead RESUMES the queue — this run is done, so the task-wide
    // mint guard no longer suppresses the next reviewer (covers a mint that landed
    // between the removal's capture and its delete).
    if (!(await reviewerExists(reviewerId))) {
      try {
        const { resumeReviewQueueAfterRemoval } = await import('./review.service');
        await resumeReviewQueueAfterRemoval(taskId);
      } catch (e) {
        consola.warn(
          `deleted reviewer: could not resume the review queue for task ${taskId}:`,
          e instanceof Error ? e.message : e,
        );
      }
      return;
    }
    const { parkRound } = await import('./review.service');
    await parkRound(taskId, 'review finished without a verdict — no round row for the reviewer (anomaly)');
    return;
  }
  if (binding.round < current) return; // stale settle: the live round owns progression
  // IDENTITY MAP (final spec 2026-10-29): the review envelope kind IS the verdict —
  // no translation layer. `escalate` is the one non-settling kind: a referral.
  if (envelope?.kind === 'approved') {
    /* v8 ignore next -- empty-text fallback */
    await recordVerdict(
      taskId,
      reviewerId,
      REVIEW_STATUS.APPROVED,
      envelope.text || 'approved by review',
      'ai',
      runStartedAt,
    );
  } else if (envelope?.kind === 'rejected') {
    /* v8 ignore next -- empty-text fallback */
    await recordVerdict(
      taskId,
      reviewerId,
      REVIEW_STATUS.REJECTED,
      envelope.text || 'rejected by review',
      'ai',
      runStartedAt,
    );
  } else if (envelope?.kind === 'request_change') {
    /* v8 ignore next -- empty-text fallback */
    await recordVerdict(
      taskId,
      reviewerId,
      REVIEW_STATUS.CHANGE_REQUESTED,
      envelope.text || 'changes requested by review',
      'ai',
      runStartedAt,
    );
  } else if (envelope?.kind === 'escalate') {
    // referral: swap the reviewer up-chain on the TASK roster; a stuck referral
    // (no eligible target) parks the round on the owner with the why intact
    const { escalateReview } = await import('./review.service');
    await escalateReview(taskId, reviewerId, envelope.text || 'escalate for reviewing');
  } else {
    // verdict-less review: the reviewer's turn never produced a verdict envelope —
    // a transport-class failure of the review, so re-dispatch its turn with the
    // CORRECTION block ONCE, then park on the owner (#276). Binding + staleness
    // guards resolved once above (all envelope kinds). The bound counts the
    // reviewer's COMPLETED turns in that round — a reaped/failed turn is not a
    // verdict-less attempt and never consumes the corrected retry.
    const reviewRuns = await db.query.taskRuns.findMany({
      columns: { id: true, startedAt: true, status: true, verdictCorrection: true },
      // BOUNDED to the round (#380): the delivery check below only needs this round's turns —
      // an unbounded read would load every record the reviewer ever had on the task
      where: {
        employeeId: { eq: reviewerId },
        message: { taskId: { eq: taskId } },
        startedAt: { gte: binding.createdAt },
      },
    });
    // COMPLETED turns this round BEFORE this one: the settling run is already DONE
    // and must not count itself — the corrected retry is consumed only by a prior
    // completed (verdict-less) turn, never by a reaped/failed one.
    const priorDone = reviewRuns.filter(
      (r) =>
        r.startedAt &&
        r.startedAt.getTime() >= binding.createdAt.getTime() &&
        r.startedAt.getTime() < runStartedAt.getTime() &&
        r.status === RUN_STATUS.DONE,
    );
    if (priorDone.length === 0) {
      const { dispatchAiReviewTurns } = await import('./review.service');
      // VERDICT-LESS CORRECTION (#276): the retry brief carries the CORRECTION block —
      // a bare replay of the identical brief failed identically in prod (the reviewer
      // never learned its prior turn produced no envelope). Bound to THIS reviewer:
      // the block must never land on a different pending reviewer's first turn.
      await dispatchAiReviewTurns(taskId, undefined, {
        verdictCorrection: true,
        verdictlessReviewerId: reviewerId,
        // the SETTLE's round (#380): the intent must bind to the round this run was
        // dispatched for, not to whatever the round pointer reads when the mint runs
        round: binding.round,
      });
      await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
      return;
    }
    const { dropReviewMintIntent } = await import('./review.service');
    // SPENT only if the block was DELIVERED (#380): the SETTLING turn IS the correction turn
    // in the #276 shape (one plain turn, then the retry), so the check covers every DONE turn
    // of the round INCLUDING this one — identified by the run row's verdict_correction WRITE
    // RECORD set at its dispatch (#420 r2), never by brief TEXT (the brief embeds the result
    // body and other verdicts verbatim, so an echoed marker line in agent-controlled text
    // must not forge a delivery — nor suppress a real one). A plain turn's blockless settle
    // leaves the intent parked: its restore is the only remaining chance to send the
    // CORRECTION block at all.
    const delivered = reviewRuns.some((r) => r.status === RUN_STATUS.DONE && r.verdictCorrection === true);
    if (delivered) dropReviewMintIntent(taskId, reviewerId);
    await parkReviewTurnFailure(
      taskId,
      reviewerId,
      'review finished without a verdict after a re-dispatch — needs a human',
      { rearmable: false },
    );
  }
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
}

/** SETTLE-REPLAY (#402): replay a review turn's lost settle from the run row itself.
 *  finish() writes DONE and then settles; a crash in between leaves a DONE run whose
 *  verdict never landed (PENDING row, no later run — a silent wedge no other arm
 *  scans). The run's stored output IS the settle input, so replaying records the
 *  reviewer's real verdict instead of burning a fresh turn. Every settle guard still
 *  binds (round by run start, row CAS, terminal gate): a concurrent winner makes the
 *  replay a quiet no-op. Caller owns the shape check (the tick's lost-settle sweep) —
 *  this function only replays the row it is given. */
export async function replayLostSettle(runId: string): Promise<'settled' | 'backoff' | 'skipped'> {
  const rows = await db
    .select({
      status: taskRuns.status,
      output: taskRuns.output,
      employeeId: taskRuns.employeeId,
      startedAt: taskRuns.startedAt,
      messageId: taskRuns.messageId,
      taskId: taskMessages.taskId,
    })
    .from(taskRuns)
    .innerJoin(taskMessages, eq(taskMessages.id, taskRuns.messageId))
    .where(eq(taskRuns.id, runId))
    .limit(1);
  const run = rows[0];
  if (!run || run.status !== RUN_STATUS.DONE || !run.employeeId) return 'skipped';
  // the thread bubble becomes the parsed result exactly as finish() would have left it.
  // A review turn collects no attachments (finish() passes [] for review plans), so the
  // rewrite cannot drop collected files.
  await updateRunMessageBody(run.messageId, run.output, true);
  const outcome = await settleDoneRun(
    run.taskId,
    runId,
    { review: { resultBody: '' }, ai: { userId: run.employeeId } },
    run.output,
    run.startedAt,
    { replay: true },
  );
  if (outcome !== 'settled') return outcome;
  // the post-settle fan-out finish() publishes: a viewer holding the pre-settle snapshot
  // must see the run's status pill and the thread's verdict bubble, and a channel-mapped
  // task relays its reply exactly once (best-effort, persist-first, never fails the heal)
  await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
  await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
  // #264 r2: the TASKS resource must re-emit too — the settle's own tail publish is
  // skipped on its early-return arms (a stale round), and a viewer holding the crashed
  // run's dispatch snapshot would keep the runLocked bit with no live run
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
  try {
    const { relaySettledRun } = await import('../channels/channels.service');
    await relaySettledRun(run.taskId, runId, run.messageId);
  } catch (e) {
    consola.warn(
      `[settle] channel relay failed for replayed run ${runId} (best-effort — a failure BEFORE the outbox row loses this turn's relay; a failure AFTER it is re-driven by the boot sweep): ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  return outcome;
}

/** SETTLE REFUSALS (#402 r2): the business refusals a settle hits when the world
 *  already moved — a concurrent winner, a manual move, a closed round. Only these are
 *  the replay's quiet no-op; every other throw is an infra failure that must keep the
 *  retry ladder and surface in the logs. */
const SETTLE_REFUSALS = [
  'task already settled',
  'task has no open review round',
  'not a reviewer in the current round',
  'not a pending reviewer in the current round',
  'verdict already recorded',
  'task is not in review',
  'task not found',
];
/** the replay's quiet no-op: a business refusal while replaying (#402) */
function replayRefusal(replay: boolean | undefined, e: unknown): boolean {
  return replay === true && isSettleRefusal(e);
}

export function isSettleRefusal(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return SETTLE_REFUSALS.some((refusal) => msg.includes(refusal));
}

/** SETTLE FAILURE ARMS: a review turn parks (the work ladder's bounce no-ops on an
 *  in-review task and the round would wedge, SPEC #199 — REARMABLE #211 since a settle
 *  throw is infra-class; a removed reviewer never parks, #370); a work run rides the
 *  bounce ladder. Extracted from settleDoneRun so the replay arm (#402) can pre-empt it
 *  without growing that function's branch count. */
async function settleFailureArm(
  taskId: string,
  runId: string,
  plan: { review?: { resultBody: string }; ai: { userId: string } },
  buffer: string,
  e: unknown,
) {
  // a submit/verdict failure is REAL: log it and take the retry/backoff path —
  // swallowing it then resetting failStreak wedged the task with no retry
  /* v8 ignore start */ // needs a mid-flight workflow mutation so submit throws; the reaper/backoff arms cover the ladder
  const msg = e instanceof Error ? e.message : String(e);
  consola.error(`[settle] task ${taskId} run ${runId} settle failed: ${msg}`);
  if (plan.review) {
    await parkReviewTurnFailure(taskId, plan.ai.userId, `review verdict settle failed — ${msg}`);
  } else {
    await bounceTaskAfterRun(taskId, runId, buffer);
  }
  /* v8 ignore stop */
}

/** settle a DONE run: parse the envelope, route proposals, submit the result (or
 * park the task on a question / a verdict-less review). Returns 'backoff' when the
 * settle itself failed (the task ladder stays armed). */
/** the LAST JSON lines decide the turn: parse the verdict from the buffer's tail */
async function readTurnEnvelopes(plan: { review?: unknown }, buffer: string) {
  const { parseRunEnvelope, parseReviewEnvelope } = await import('#shared/run-verdict');
  const rejoin = (out: string) => out.split('\n').slice(-3).join('');
  return {
    reviewEnvelope: plan.review ? (parseReviewEnvelope(buffer) ?? parseReviewEnvelope(rejoin(buffer))) : null,
    workEnvelope: plan.review ? null : (parseRunEnvelope(buffer) ?? parseRunEnvelope(rejoin(buffer))),
  };
}

/** a work turn that ended without a result envelope: one bounded correction, then a park for a human */
async function settleResultlessWork(taskId: string, runId: string, employeeId: string) {
  if (!(await workCorrectionPending(taskId, employeeId))) {
    await requestWorkCorrection(taskId, runId);
    return;
  }
  await parkWorkTask(taskId, runId, 'work turn ended without a result envelope twice — needs a human', {
    workVerdictless: true,
  });
}

/** the agent handed the task to another agent mid-run: there is nothing to submit as the old
 * assignee — the task reopens for its new one */
async function reopenAfterHandoff(taskId: string, fromEmployeeId: string) {
  await db
    .update(tasks)
    .set({ status: STATUS.todo, dispatchAfter: null, failStreak: 0, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), ne(tasks.assigneeId, fromEmployeeId)));
  await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
}

/** has a correction already been asked for since the last work run that produced a result? */
async function workCorrectionPending(taskId: string, employeeId: string): Promise<boolean> {
  const rows = await db.query.taskMessages.findMany({
    columns: { createdAt: true },
    where: { taskId: { eq: taskId } },
    orderBy: { createdAt: 'desc' },
    limit: 50,
    with: { activityExt: { columns: { payload: true } } },
  });
  const marker = rows.find(
    (m) => (m.activityExt?.payload as { workCorrection?: boolean } | null)?.workCorrection === true,
  );
  if (!marker) return false;
  const { parseRunEnvelope } = await import('#shared/run-verdict');
  const laterRuns = await db
    .select({ output: taskRuns.output })
    .from(taskRuns)
    .innerJoin(taskMessages, eq(taskMessages.id, taskRuns.messageId))
    .where(
      and(
        eq(taskMessages.taskId, taskId),
        eq(taskRuns.employeeId, employeeId),
        eq(taskRuns.status, RUN_STATUS.DONE),
        gte(taskRuns.startedAt, marker.createdAt),
      ),
    );
  return !laterRuns.some((r) => parseRunEnvelope(r.output) !== null);
}

/** flip the task back to ready and re-dispatch the same employee once with a correction block */
async function requestWorkCorrection(taskId: string, runId: string) {
  const current = (
    await db.query.tasks.findMany({
      columns: { status: true },
      where: { id: { eq: taskId } },
      orderBy: { createdAt: 'asc' },
    })
  )[0];
  if (!current) return;
  const flipped = await db
    .update(tasks)
    .set({ status: STATUS.todo, dispatchAfter: null, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), eq(tasks.status, current.status)))
    .returning({ id: tasks.id });
  if (!flipped.length) return;
  await logActivityNote(
    taskId,
    null,
    'work turn ended without a result envelope — re-dispatched once with a correction',
    {
      workCorrection: true,
    },
  );
  try {
    await dispatchTask(taskId, env.TANDEM_PUBLIC_URL ?? 'http://localhost:3000', { verdictCorrection: true });
  } catch (e) {
    consola.warn(`work correction dispatch failed for task ${taskId}:`, e instanceof Error ? e.message : e);
    await bounceTaskAfterRun(taskId, runId, 'correction dispatch failed');
  }
}

async function settleDoneRun(
  taskId: string,
  runId: string,
  plan: { review?: { resultBody: string }; ai: { userId: string } },
  buffer: string,
  runStartedAt: Date,
  opts: { replay?: boolean } = {},
): Promise<'settled' | 'backoff' | 'skipped'> {
  const { reviewEnvelope, workEnvelope } = await readTurnEnvelopes(plan, buffer);

  // routing folded into the envelope (owner ruling 2026-10-26): proposals are read
  // ONLY from the agent's own verdict line — echoed task content can never route.
  // REVIEW runs are exempt: a reviewer's envelope must never route work — recording
  // proposals on the REVIEWER's chain could self-reassign the task to the reviewer.
  if (!plan.review && !workEnvelope) {
    await settleResultlessWork(taskId, runId, plan.ai.userId);
    return 'settled';
  }
  if (!plan.review) {
    const payloads = envelopeProposals(workEnvelope);
    if (payloads.length) {
      let reassigned = false;
      try {
        reassigned = (await recordProposals(taskId, runId, plan.ai.userId, payloads)).reassigned;
      } catch {
        /* proposal recording is best-effort */
      }
      if (reassigned) {
        await reopenAfterHandoff(taskId, plan.ai.userId);
        return 'settled';
      }
    }
  }
  try {
    if (plan.review) {
      await settleReviewVerdict(taskId, plan.ai.userId, reviewEnvelope, runStartedAt);
    } else if (workEnvelope && (workEnvelope.kind === 'question' || workEnvelope.kind === 'blocked')) {
      // empty-text envelopes fall back to the kind as the question body
      /* v8 ignore next */
      await askQuestion(taskId, plan.ai.userId, workEnvelope.text || workEnvelope.kind);
    } else {
      // the REAL result rides the submit — the supervisor's review brief needs it
      // (envelope text, else the tail of what the agent actually said)
      /* v8 ignore next -- bare 'run complete' only when the agent said nothing at all */
      const resultBody =
        workEnvelope?.text?.trim() || buffer.trim().split('\n').slice(-12).join('\n').slice(-2000) || 'run complete';
      await submitResult(taskId, plan.ai.userId, resultBody);
    }
  } catch (e) {
    // REPLAY (#402): a replay runs OUTSIDE finish()'s RUNNING→DONE arbitration, so the
    // loser of a concurrent settle (two replicas, or an overlapping tick) surfaces here
    // as a BUSINESS refusal — the winner owns the outcome and the replay reports a quiet
    // no-op. An infra throw is not a refusal: it keeps the ladder and the error log.
    if (replayRefusal(opts.replay, e)) return 'skipped';
    await settleFailureArm(taskId, runId, plan, buffer, e);
    return 'backoff';
  }
  // streak reset only AFTER a successful settle — a failed settle must keep the ladder
  await db.update(tasks).set({ failStreak: 0, dispatchAfter: null, updatedAt: new Date() }).where(eq(tasks.id, taskId));
  return 'settled';
}

/** flush/finish machinery for one run execution: appends streamed lines to the row
 * (chunked sql-concat, never a full rewrite) and settles the row exactly once.
 * Exported for the publish-cadence unit test (#253). */
export function createRunWriter(runId: string, initial: string, messageId: string) {
  let buffer = initial;
  let flushedLen = buffer.length;
  let lastFlush = 0;
  let flushing = false;
  // start publish already fired pre-execution — the first flush must not re-publish
  let lastPublish = Date.now();
  const onLine = (line: string) => {
    buffer = `${buffer}${buffer ? '\n' : ''}${line}`;
    const now = Date.now();
    if (now - lastFlush > flushMs() && !flushing) {
      lastFlush = now;
      flushing = true;
      // sql-concat append of ONLY the new slice: rewriting the whole buffer each flush is
      // O(n²) write amplification on long runs. Same RUNNING predicate as before — once
      // finish() flips the status, late lines are dropped (finish writes the full buffer).
      const chunk = buffer.slice(flushedLen);
      flushedLen = buffer.length;
      void db
        .update(taskRuns)
        .set({ output: sql`coalesce(${taskRuns.output}, '') || ${chunk}` })
        .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)))
        .then(() => {
          // SSE-AMPLIFICATION LAW (#253): at most one RUNS publish per heartbeat
          // window while streaming — the flush keeps its DB cadence, the SSE
          // feed does not ride it. Lifecycle publishes (start/finish) are outside.
          const now = Date.now();
          if (now - lastPublish < publishHeartbeatMs()) return;
          lastPublish = now;
          return publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
        })
        // flush is best-effort; finish() writes the final tail. A late flush can
        // race teardown (test DB drops, shutdown) — swallow, never an unhandled rejection.
        .catch(
          // v8 ignore next 2
          () => {},
        )
        .finally(() => {
          flushing = false;
        });
    }
  };

  // flushSync: the retry path throws right after logging — the cadence flush would
  // never fire, and the NEXT attempt seeds its buffer from the row, so the error
  // text must already be on it
  const flushSync = async () => {
    const chunk = buffer.slice(flushedLen);
    flushedLen = buffer.length;
    await db
      .update(taskRuns)
      .set({ output: sql`coalesce(${taskRuns.output}, '') || ${chunk}` })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)));
  };

  // finish() settles a run EXACTLY once: a settle error after DONE must not re-enter
  // as FAILED (overwriting submitted work), and a second call must not double-settle
  let settled = false;
  const finish = async (
    taskId: string,
    status: FinishedStatus,
    exitCode: number | null,
    plan: { review?: { resultBody: string }; ai: { userId: string } },
    attachTokens: string[] = [],
    runStartedAt: Date = new Date(),
  ) => {
    if (settled) return;
    // STOP-RUN VERB (#229): a stop-settled run's verdict is already on the row —
    // finish must not re-settle (its RUNNING predicate would no-op anyway) and
    // must not run ANY settle side effect: no message rewrite, no DONE-envelope
    // settle, no bounce, no review park. A stop is not a verdict.
    if (stoppedRuns.has(runId)) {
      settled = true;
      return;
    }
    settled = true;
    // RUNNING predicate: a reaper-settled row is never overwritten mid-flight.
    // SETTLE ARBITRATION (#286): the guarded row write is the arbiter — 0 updated rows
    // (a reaper or cross-replica stop already settled this run) skips every settle side
    // effect: no message rewrite, no attachments, no envelope settle, no park, no
    // bounce, no publishes. The winner owns the outcome.
    const settledRows = await db
      .update(taskRuns)
      .set({ status, exitCode, output: buffer, finishedAt: new Date() })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)))
      .returning({ id: taskRuns.id });
    if (settledRows.length === 0) return;
    // the thread message body becomes the parsed result of the final output
    // the run bubble carries the VERDICT on review turns (one response per turn)
    await updateRunMessageBody(messageId, buffer, Boolean(plan.review));
    // RESULT-MESSAGE ATTACHMENTS: collected images ride the message body — appended
    // AFTER the body write (the parse owns the body; the append must not be overwritten)
    await appendMessageAttachments(messageId, attachTokens);
    // no settle note: the run card's status pill (completed / failed exit N) IS the
    // verdict — a separate 'run finished' pill only duplicated it in the thread
    if (status === RUN_STATUS.DONE) {
      await settleDoneRun(taskId, runId, plan, buffer, runStartedAt);
    } else if (plan.review) {
      // SETTLE-FAILURE PARK (SPEC, #199): a review turn that settles FAILED never
      // rides the work backoff ladder — bounceTaskAfterRun's doing-guard no-ops on an
      // in-review task, wedging the round (PENDING row, nothing re-fires it). parkRound
      // flips in-review -> BLOCKED; owner unblock re-dispatches the parked reviewer.
      // REARMABLE (#211): a failed review turn is infra-class — the ladder re-fires it.
      // DELETED REVIEWER (#370): a failed turn of a removed reviewer never parks.
      // UNDELIVERED RETRY (#420): a FAILED correction run never delivered its block —
      // re-arm the parked intent so the restore's re-fire dispatches WITH it (a plain
      // retry would spend the bounded retry on an uncorrected turn and park
      // decision-class with the block never sent).
      await rearmUndeliveredCorrection(taskId, runId);
      await parkReviewTurnFailure(taskId, plan.ai.userId, `review turn failed — run settled ${status}`);
    } else {
      await bounceTaskAfterRun(taskId, runId, buffer);
    }
    await publishChange(CHANGE_RESOURCE.RUNS, CHANGE_ACTION.UPDATE);
    // re-publish the thread feed only after the body rewrite AND the settle: the
    // pre-dispatch ping predates both, so a listener holding that snapshot would
    // keep a blank run bubble with a stale status
    await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
    // the settle arms flip/leave the task row and the RUN LOCK lifts here — the
    // TASKS resource must re-emit so list/board rows drop their runLocked bit and
    // catch the status move (#264 r2: the plain DONE arm published only
    // RUNS/TASK_ACTIVITY, latching the lock bit on every viewer). Extra TASKS
    // events on arms that already publish one are harmless snapshot re-emits.
    await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
    // CHANNEL REPLY RELAY (#271 slice 2, SPEC: Reply relay): a DONE run on a
    // channel-mapped task relays its reply — best-effort, persist-first (the
    // outbox row survives; the boot sweep re-drives), NEVER fails the settle.
    if (status === RUN_STATUS.DONE) {
      try {
        const { relaySettledRun } = await import('../channels/channels.service');
        await relaySettledRun(taskId, runId, messageId);
      } catch (e) {
        consola.warn(
          `[settle] channel relay failed for run ${runId} (best-effort trigger — a failure BEFORE the outbox row loses this turn's relay; a failure AFTER it is re-driven by the boot sweep): ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    }
  };

  return {
    onLine,
    flushSync,
    finish,
    get buffer() {
      return buffer;
    },
  };
}

/** classify + settle a failed attempt: a PRE-TURN transport failure with attempts
 * left returns 'retry' (the caller rethrows for BullMQ backoff — same row, frozen
 * prompt); anything else settles the run FAILED and bounces the task. */
async function attemptFailed(
  runId: string,
  taskId: string,
  attempt: { attempt: number; maxAttempts: number },
  turnStarted: boolean,
  writer: ReturnType<typeof createRunWriter>,
  plan: { review?: { resultBody: string }; ai: { userId: string } },
  e: unknown,
): Promise<{ status: FinishedStatus; exitCode: number | null } | 'retry'> {
  const message = e instanceof Error ? e.message : String(e);
  writer.onLine(`[dispatch] ${message}`);
  // run-level retry: only PRE-TURN transport failures replay the row (the turn
  // never reached the agent); post-turn errors settle as a real FAILED verdict
  const retryable = !turnStarted && attempt.attempt < attempt.maxAttempts;
  if (!turnStarted) {
    // record the execution + the error on the row synchronously (see flushSync):
    // the next attempt seeds its buffer from the row — the error text must be on it
    if (retryable)
      writer.onLine(`[retry] attempt ${attempt.attempt}/${attempt.maxAttempts} failed — retrying with backoff`);
    await writer.flushSync();
    await db
      .update(taskRuns)
      .set({ attempts: attempt.attempt })
      .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)));
    if (retryable) return 'retry';
  }
  try {
    // no-ops when finish() already settled this run (e.g. after DONE)
    await writer.finish(taskId, RUN_STATUS.FAILED, null, plan);
  } catch (finishError) {
    /* v8 ignore start -- needs settle + finish to BOTH fail; injected in e2e only */
    // the worker slot frees via return — a failing settle must never leak it
    consola.error(`[dispatch] run ${runId} finish failed: ${String(finishError)}`);
    /* v8 ignore stop */
  }
  return { status: RUN_STATUS.FAILED, exitCode: null };
}

/** GUARD-SETTLE LAW (#162, SPEC): a guard that refuses to execute a still-RUNNING
 * row settles it FIRST — returning without settling left the row RUNNING until the
 * reaper (run-timeout + margin), during which it counted toward the agent's
 * per-agent cap: the agent silently claimed nothing. The TASK is untouched — the
 * winning intent owns the task's status. */
async function settleZombieRow(runId: string, priorOutput: string, reason: string) {
  await db
    .update(taskRuns)
    .set({
      status: RUN_STATUS.FAILED,
      exitCode: null,
      output: priorOutput ? `${priorOutput}\n[dispatch] ${reason}` : `[dispatch] ${reason}`,
      finishedAt: new Date(),
    })
    .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)));
}

/** fetch the run row for execution; the stale-job guard settles a still-RUNNING
 * relic it refuses (GUARD-SETTLE LAW #162) and returns null. */
async function runnableRowOrSettled(runId: string) {
  const row = await db.query.taskRuns.findFirst({
    columns: { id: true, status: true, attempts: true, output: true, prompt: true, messageId: true, startedAt: true },
    where: { id: { eq: runId } },
    with: { message: { columns: { taskId: true } } },
  });
  // stale-job guard: the run was settled while this attempt sat in backoff
  // (cancelled + reaped, human re-dispatched) — nothing to execute, job completes
  if (!row || row.status !== RUN_STATUS.RUNNING || !row.message) {
    // GUARD-SETTLE (#162): a RUNNING row the guard refuses (a message-less relic)
    // settles here instead of lingering RUNNING for the reaper
    if (row && row.status === RUN_STATUS.RUNNING)
      await settleZombieRow(row.id, row.output, 'stale dispatch job — the run was settled elsewhere');
    return null;
  }
  return row;
}

/** superseded-intent check + settle: a NEWER run for this task (re-arm, human
 * re-dispatch) makes this job stale — replaying it would apply an outdated prompt.
 * The loser row settles FAILED (GUARD-SETTLE #162) instead of RUNNING for the
 * reaper while consuming a per-agent cap slot. */
async function supersededByNewerRun(runId: string, taskId: string, priorOutput: string) {
  const newestRunId = await latestRunIdForTask(taskId);
  if (newestRunId === runId) return false;
  await settleZombieRow(runId, priorOutput, 'superseded by a newer run of this task — never executed');
  return true;
}

/** execute ONE attempt of a created run on the per-agent queue worker (or inline in
 * tests). Retryable PRE-TURN failures throw so BullMQ backs off and replays the SAME
 * row with its frozen prompt; post-turn failures and the final attempt settle the run. */
/** one execution attempt of a dispatch/review run (the queue job's payload slice) */
type ExecAttempt = {
  attempt: number;
  maxAttempts: number;
  reviewBy?: string;
  resultBody?: string;
  verdictCorrection?: boolean;
};
/** a note sent between the turn's start and its session opening: hand it to the open session */
async function flushConnectingNotes(
  taskId: string,
  runStartedAt: Date,
  openedAt: Date,
  steer: (text: string) => Promise<boolean>,
) {
  const rows = await db.query.taskMessages.findMany({
    columns: { id: true, body: true, createdAt: true, authorId: true },
    where: { taskId: { eq: taskId }, createdAt: { gte: runStartedAt, lt: openedAt } },
    orderBy: { createdAt: 'asc' },
    limit: 20,
    with: { activityExt: { columns: { payload: true } } },
  });
  for (const m of rows) {
    if (!m.authorId || !m.body.trim()) continue;
    const payload = (m.activityExt?.payload ?? null) as { kind?: unknown } | null;
    if (typeof payload?.kind !== 'string' || payload.kind.toLowerCase() !== 'note') continue;
    await steer(m.body).catch(() => false);
  }
}

type PreTryRow = NonNullable<Awaited<ReturnType<typeof runnableRowOrSettled>>>;

/** PRE-TRY WINDOW load (#291 r1 review): plan load, frozen brief, brief data, MCP
 * servers and the run writer — the region between executeRun's row guards and the
 * try that owns the finally cleanup. A rejection here has NO finally: the catch
 * deletes the stop-settled marker (added pre-CAS by the stop verb) before
 * rethrowing, or the entry would outlive the execution forever (#291 F9). */
async function loadPreTryWindow(runId: string, taskId: string, row: PreTryRow, attempt: ExecAttempt) {
  try {
    const plan: Awaited<ReturnType<typeof loadDispatchPlan>> & {
      review?: Awaited<ReturnType<typeof loadReviewPlan>>['review'];
    } = attempt.reviewBy // eslint-disable-line @typescript-eslint/consistent-type-definitions -- union widening
      ? await loadReviewPlan(taskId, attempt.reviewBy, attempt.resultBody ?? '', attempt.verdictCorrection === true)
      : await loadDispatchPlan(taskId);
    // THE drift fix: the prompt is the one frozen at createRun — never rebuilt here
    const brief = nonNull(row.prompt, 'run prompt (frozen at createRun)');
    const briefData = await loadBriefData(taskId, plan.ai.userId, { review: Boolean(plan.review) });
    // MCP DISPATCH INJECTION (#270): the employee's bindings ride EVERY dispatch —
    // decrypted server-side here, serialized onto session/new + session/resume by
    // acp.client; the fake path prints the plan (server NAMES only, never credentials)
    const mcpServers = await buildMcpServersFor(plan.ai.userId);
    const writer = createRunWriter(runId, row.output ?? '', row.messageId);
    return { plan, brief, briefData, mcpServers, writer };
  } catch (e) {
    executingRuns.delete(runId); // the registry rides the marker's lifecycle (#291 r3)
    stoppedRuns.delete(runId); // no finally covers this window (#291 F9)
    throw e;
  }
}

export async function executeRun(
  runId: string,
  tandemUrl: string,
  attempt: ExecAttempt,
): Promise<{ status: FinishedStatus; exitCode: number | null }> {
  // IN-FLIGHT REGISTRY (#291 r4): registered at ENTRY, before any await — the
  // stop verb's post-CAS consumer check must have zero blind window. An execution
  // parked at its guard reads is still a live consumer of the stop-settled marker
  // the verb is about to add; registering only after the guards (r3) left a two-
  // awaited gap where the verb stripped the marker from a run about to execute.
  executingRuns.add(runId);
  // GUARD-READ WINDOW (#291 r5): the two awaited reads below are pre-try too — a
  // rejection there must clean both registries (a stop that won its CAS while this
  // execution sat parked mid-read keeps marker + registry alive through them), or
  // a DB failure at the guard resurrects the wedge-then-stop leak the verb-side
  // delete exists to end
  let guarded: PreTryRow;
  try {
    const r = await runnableRowOrSettled(runId);
    if (!r) {
      // STOP-MARKER LIFECYCLE (#291 F9): this return sits BEFORE the try that owns
      // the finally cleanup, and the stop verb adds its marker pre-CAS — a stop that
      // settled a queued/just-started run (the guard refuses the STOPPED row) would
      // otherwise leak the marker forever (unbounded Set growth). Its only consumers
      // (the finish-path skip + the in-try early return) live inside that try.
      executingRuns.delete(runId);
      stoppedRuns.delete(runId);
      return { status: RUN_STATUS.FAILED, exitCode: null };
    }
    // the helper's guard refused any message-less row — asserted here for the CFA
    if (await supersededByNewerRun(runId, nonNull(r.message).taskId, r.output)) {
      executingRuns.delete(runId);
      stoppedRuns.delete(runId); // same pre-try leak window (#291 F9)
      return { status: RUN_STATUS.FAILED, exitCode: null };
    }
    guarded = r;
  } catch (e) {
    executingRuns.delete(runId);
    stoppedRuns.delete(runId);
    throw e;
  }
  const taskId = nonNull(guarded.message).taskId;
  const { plan, brief, briefData, mcpServers, writer } = await loadPreTryWindow(runId, taskId, guarded, attempt);
  const { onLine } = writer;
  // a run queued behind a busy worker has not started yet: the timeout runs from the real
  // turn start, so a queued review turn never times out before its turn begins
  const turnStart = new Date();
  await db
    .update(taskRuns)
    .set({ startedAt: turnStart })
    .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, RUN_STATUS.RUNNING)));

  // turnStarted marks the point of no return for retries: once the ACP stream is
  // open the agent may have begun acting on the prompt — a failure past it is a
  // real FAILED verdict, never a transport replay (double-apply protection)
  let turnStarted = false;
  try {
    if (env.TANDEM_FAKE_RUNNER === '1') {
      // fake path: deterministic per-(task, employee) session so resume
      // separation (assignee vs reviewer) is exercised without a real ACP host
      const fakeSession = `${plan.review ? 'rev' : 'sess'}-${taskId}-${plan.ai.userId}`;
      await db.update(taskRuns).set({ sessionId: fakeSession }).where(eq(taskRuns.id, runId));
      // fake-runner MCP parity (SPEC): the dispatch plan really carried these
      const mcpLine = mcpDispatchLine(mcpServers);
      if (mcpLine) onLine(mcpLine);
      // VERDICT-LESS CORRECTION (#276, fake-runner parity): the STRUCTURED plan flag
      // (never user-authored brief content) picks the corrected-script env — e2e
      // drives "verdict-less first turn -> conforming envelope on the corrected
      // re-dispatch".
      const fake = fakeRun(
        onLine,
        fakeScriptFromEnv(
          plan.review
            ? plan.review.correction
              ? 'TANDEM_FAKE_SCRIPT_REVIEW_CORRECTED'
              : 'TANDEM_FAKE_SCRIPT_REVIEW'
            : 'TANDEM_FAKE_SCRIPT',
        ) ?? undefined,
        (stop) => liveStops.set(runId, stop),
      );
      const r = await fake.finished;
      await writer.finish(taskId, r.status, r.exitCode, plan, [], guarded.startedAt);
      return r;
    }
    const envBlob = buildEnvBlob(plan, tandemUrl);
    const { openAcpSshStream } = await import('./acp-ssh.util');
    const { runAcpTurn, verdictFor } = await import('./acp.client');
    const { loadClient: loadSshClient } = await import('./ssh-exec.util');
    // host-key law (SPEC: Environments): the plan carries the TOFU trust state —
    // every transport (push, out-dir, ACP stream, collect) verifies through it
    const sshPlan = sshPlanOf(plan);
    // push input attachments (idempotent; no-op when none)
    await pushInputAttachments(taskId, briefData, sshPlan, plan.envName, loadSshClient, onLine);
    // PROMPT-INLINE IMAGES (SPEC 2026-10-31): selected input images ride the turn
    // as ACP image content blocks (staging already covered every input — this is
    // additive; an unreadable file logs and leaves the agent the staged copy)
    const inlineImages = await readInlineImages(taskId, briefData.attachments, onLine);
    // ALWAYS pre-create the out dir so deliverables have a real home (7d06bae0
    // law). Fired detached: mkdir lands in ms, the turn starts immediately, and a
    // slow/unreachable host must never delay dispatch.
    /* v8 ignore next 2 -- the catch only fires on ssh failure before the turn */
    void ensureOutDir(await loadSshClient(), sshPlan, taskId).catch((e) =>
      onLine(`[dispatch] out-dir prepare failed: ${e instanceof Error ? e.message : String(e)}`),
    );
    // one ACP prompt turn: session per task (resume when one exists)
    const stream = await openAcpSshStream(sshPlan, envBlob, plan.ai.executable, onLine);
    // the turn is ON THE HOST from here: a failure past this point is the agent's
    // run (terminal verdict), never a transport replay — replaying the same prompt
    // after a half-executed turn would double-apply work
    turnStarted = true;
    const acp = await runAcpTurn({
      stream,
      onSessionOpen: ({ steer, stop }) => {
        const openedAt = new Date();
        liveSteers.set(runId, steer);
        // STOP-RUN VERB (#229): the stop hook rides the same TRANSIENT lifecycle —
        // registered at session open, deleted with the steer hook in the finally
        liveStops.set(runId, stop);
        // notes sent while the turn was still connecting never met the steer hook
        void flushConnectingNotes(taskId, turnStart, openedAt, steer).catch(() => {});
      },
      /* v8 ignore next -- the review-resume arm runs on real ACP review turns;
       * unit coverage drives review turns through the fake runner */
      resumeSessionId: plan.review ? plan.review.resumeSessionId : await lastSessionFor(taskId, plan.ai.userId, runId),
      prompt: brief,
      images: inlineImages,
      mcpServers,
      timeoutMs: await getRunTimeoutMs(),
      onLine,
    });
    // sessions are per (task, employee) — every run persists its own session id
    await db.update(taskRuns).set({ sessionId: acp.sessionId }).where(eq(taskRuns.id, runId));
    // STOP-RUN VERB (#229): a stop-settled row owns its verdict — the stop path's
    // CAS already wrote STOPPED + finishedAt; skip the whole verdict machinery
    // (collect, envelope settle, message rewrite). The finally clears the registry.
    if (stoppedRuns.has(runId)) return { status: RUN_STATUS.STOPPED, exitCode: null };
    const { status, exitCode } = verdictFor(acp.stopReason);
    // evidence ordering (final spec 2026-10-29): an assignee run that submits for
    // review must have its collected artifacts on the server BEFORE the reviewer's
    // brief is frozen — bounded await (slow/unreachable host must never stall the
    // verdict path). Review runs collect detached: their outputs feed no one.
    const collectP = settleAttachments(taskId, runId, sshPlan, status).catch(() => undefined);
    // tokens are only known once collect returns: work runs bound the wait at 20s —
    // a slower collect still stores its rows (gallery) but the message ships without
    // them. Review runs collect detached: their outputs feed no one.
    let attachTokens: string[] = [];
    if (!plan.review)
      attachTokens =
        (await Promise.race([collectP, new Promise<undefined>((r) => setTimeout(() => r(undefined), 20_000))]))
          ?.tokens ?? [];
    else void collectP;
    await writer.finish(taskId, status, exitCode, plan, attachTokens, guarded.startedAt);
    return { status, exitCode };
  } catch (e) {
    /* v8 ignore next -- service throws are Error by construction */
    const failed = await attemptFailed(runId, taskId, attempt, turnStarted, writer, plan, e);
    if (failed === 'retry') throw e instanceof Error ? e : new Error(String(e));
    return failed;
  } finally {
    // STEER-HOOK LIFECYCLE (#161): the hook is transient — it closes over the ACP
    // client context, so surviving the run pins one connection per finished run
    // forever (silent RSS climb). Every settle path (done, failed, retry-throw)
    // exits through here exactly once; a retry-throw never registered a hook (the
    // set happens only after the session opens, past the retryable window).
    liveSteers.delete(runId);
    // STOP-RUN VERB (#229): the stop hook + the stop-settled marker share the
    // same lifecycle — nothing survives a settled run
    liveStops.delete(runId);
    stoppedRuns.delete(runId);
    executingRuns.delete(runId); // the in-flight registry ends with the settle (#291 r3)
  }
}

/** integration-test convenience: create the run and execute attempt 1 INLINE (what
 * the worker does) without the queue — the caller awaits the verdict directly. */
/** runs for one task, newest first — RUN-TRANSCRIPT LAW (#130 slice 2): the
 * snapshot select never carries transcript text; `output` rides ONLY for the
 * RUNNING run (live stream surface) and `prompt` never rides (flags instead) */
/** THREAD BOUNDING LAW (#175): the runs snapshot carries the newest 50 runs —
 * a run history beyond that is history, not a live snapshot surface */
export const RUNS_SNAPSHOT_CAP = 50;

export function runsListScan(ex: DbExecutor, taskId: string) {
  return asDb(ex)
    .select({
      id: taskRuns.id,
      employeeId: taskRuns.employeeId,
      environmentId: taskRuns.environmentId,
      status: taskRuns.status,
      attempts: taskRuns.attempts,
      exitCode: taskRuns.exitCode,
      ...transcriptSnapshotColumns(),
      startedAt: taskRuns.startedAt,
      finishedAt: taskRuns.finishedAt,
    })
    .from(taskRuns)
    .innerJoin(taskMessages, eq(taskMessages.id, taskRuns.messageId))
    .where(eq(taskMessages.taskId, taskId))
    .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id))
    .limit(RUNS_SNAPSHOT_CAP);
}

export async function listRuns(taskId: string) {
  const rows = await runsListScan(db, taskId);
  return rows.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
}
