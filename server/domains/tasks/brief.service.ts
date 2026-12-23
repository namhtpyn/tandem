import { consola } from 'consola';
import { and, eq } from 'drizzle-orm';

import { PROPOSAL_STATUS } from '#shared/enums';
import { parseRunEnvelope, ReviewVerdictSchema, RunVerdictSchema } from '#shared/run-verdict';
import { renderOutputContract } from '#shared/structured-output';
import { nonNull } from '#shared/utils/non-null';

// Per-task brief: identity + org chains + task context + mention chains + output contract.
// Pure functions — no I/O; loadBriefData gathers rows.
import { db } from '../../db/index';
import { taskProposals } from '../../db/schema';
import { stripAttachments } from './attachments.util';
import { dropEchoNotes } from './echo-notes';
import { promptImageSplit } from './prompt-images.util';

/** jsonb payloads arrive as raw strings through RQB relation selects — normalize to the
 * kind; one corrupt payload must never brick dispatch, so unparseable reads as '' (note) */
export function activityKindOf(payload: unknown): string {
  try {
    const obj = (typeof payload === 'string' ? JSON.parse(payload) : payload) as { kind?: unknown } | null;
    return typeof obj?.kind === 'string' ? obj.kind.toLowerCase() : '';
  } catch {
    /* v8 ignore next */
    return '';
  }
}

export type BriefPerson = { id: string; name: string; title: string | null; kind: string };

/** exact-name mention matcher: metachars escaped ($& would be a no-op — it reinserts
 * the match), boundary rejects letters/digits so @Zed never matches @Zed2.
 * Null when the pattern cannot compile — the caller skips that name. */
export function mentionMatcher(name: string): RegExp | null {
  try {
    return new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u');
  } catch {
    /* v8 ignore next 2 -- correct escaping compiles every name; skip is engine-limit defense */
    return null;
  }
}

/** mentions in the description: @[Label](id) tiptap links, HTML spans, or plain @Label tokens.
 * Labels resolve against known employee names (mention menu only offers employees), so
 * plain @Name matching is exact-by-construction, never fuzzy. */
export function extractMentionedEmployeeIds(description: string, nameToId: Map<string, string>) {
  const ids = new Set<string>();
  for (const m of description.matchAll(/@\[[^\]]*\]\(mention-([^)]+)\)/g)) ids.add(nonNull(m[1]));
  for (const m of description.matchAll(/\[@ label="([^"]+)"\]/g)) {
    const id = nameToId.get(nonNull(m[1]));
    if (id) ids.add(id);
  }
  let uncompiled = 0;
  for (const [name, id] of nameToId) {
    const re = mentionMatcher(name);
    /* v8 ignore next 3 -- correct escaping compiles every name; skip is engine-limit defense */
    if (!re) {
      uncompiled++;
      continue;
    }
    if (re.test(description)) ids.add(id);
  }
  // one warn for the whole batch, never per name
  /* v8 ignore next -- same defensive arm as above */
  if (uncompiled) consola.warn(`[brief] skipped ${uncompiled} employee name(s) that failed mention-pattern compile`);
  return [...ids];
}

/** one level per management layer; a level lists every supervisor of the level
 * below (a person can report to several), deduped and cycle-safe */
export function chainToRoot(startId: string, edges: Array<{ employeeId: string; supervisorId: string }>) {
  const supersOf = new Map<string, string[]>();
  for (const e of edges) {
    const list = supersOf.get(e.employeeId) ?? [];
    if (!list.includes(e.supervisorId)) list.push(e.supervisorId);
    supersOf.set(e.employeeId, list);
  }
  const levels: string[][] = [];
  const seen = new Set([startId]);
  let cur = supersOf.get(startId) ?? [];
  while (cur.length) {
    levels.push(cur);
    for (const id of cur) seen.add(id);
    const next = [...new Set(cur.flatMap((id) => supersOf.get(id) ?? []))].filter((id) => !seen.has(id));
    cur = next;
  }
  return levels;
}

export type BriefChild = { title: string; status: string; assigneeName: string | null; result: string | null };

type BriefInput = {
  companyPrompt?: string;
  projectPrompt?: string;
  agent: BriefPerson;
  agentInstructions: string;
  upChain: BriefPerson[][];
  directReports: BriefPerson[];
  extraChains: Array<{ person: BriefPerson; chain: BriefPerson[][] }>;
  task: {
    title: string;
    description: string;
    ownerName: string | null;
    ownerId?: string | null;
    reviewerNames: string[];
    projectName: string | null;
    parentTitle?: string | null;
  };
  /** exact deliverable out-dir for this run's task — agents must not guess it */
  outDir?: string;
  /** REVIEW turn (final spec 2026-10-29): same composer, review vocabulary — the
   * submitted result is judged, verdicts-so-far ride every later brief, no out-dir.
   * correction (VERDICT-LESS CORRECTION #276): true ONLY on the verdict-less
   * settle path's one bounded re-dispatch — the brief then carries the CORRECTION
   * block (previous turn had no valid envelope; final line MUST be the envelope
   * JSON; incomplete verification rides request_change, never prose). */
  review?: { resultBody: string; verdictsSoFar: string[]; correction?: boolean };
  recentActivity: Array<{ kind: string; authorName: string | null; body: string | null }>;
  /** reader already ran this task: the ticket lives in their session, prompt is a relay */
  relay: boolean;
  attachments?: BriefAttachment[];
  /** child tasks and their outcome — the parent reads these on its next turn */
  children?: BriefChild[];
  /** a work turn re-dispatched once after ending without a result envelope */
  workCorrection?: boolean;
};

/** files listed in the brief's ATTACHMENTS section; inline marks the ones that
 * also ride the ACP prompt as image content blocks (SPEC 2026-10-31) */
export type BriefAttachment = {
  id: string;
  filename: string;
  mime: string;
  size: number;
  remotePath: string;
  inline: boolean;
  /** an assignee output listed as evidence for a review turn */
  evidence?: boolean;
};

/** PROMPT-INLINE IMAGES (SPEC 2026-10-31): label which inputs will ride the
 * prompt as image blocks — the same pure split the runner applies at execute
 * time, so the frozen brief's labels match the blocks it actually sends. */
function markInline(attachments: Array<Omit<BriefAttachment, 'inline'>>): BriefAttachment[] {
  const { inline } = promptImageSplit(attachments);
  const ids = new Set(inline.map((i) => i.id));
  return attachments.map((a) => ({ ...a, inline: ids.has(a.id) }));
}

export function buildBrief(input: BriefInput) {
  if (input.review) {
    return [
      ...orgSection(input),
      ...contextSection(input),
      ...reviewTaskSection(input),
      ...verdictsSoFarSection(input.review.verdictsSoFar),
      ...activitySection(input),
      ...attachmentsSection(input),
      ...reviewContractSection(input.review.correction === true),
    ].join('\n');
  }
  if (input.relay) {
    // continuation: the ticket already lives in this agent's session
    return [
      ...orgSection(input),
      '',
      'CONTINUATION — you worked on this task before; the messages below are everything new since your last turn. If you are missing earlier context (fresh session), ask for the full ticket via a blocked envelope.',
      ...childrenSection(input),
      ...activitySection(input),
      ...attachmentsSection(input),
      ...contractSection(input),
    ].join('\n');
  }
  return [
    ...orgSection(input),
    ...contextSection(input),
    ...taskSection(input),
    ...childrenSection(input),
    ...activitySection(input),
    ...attachmentsSection(input),
    ...contractSection(input),
  ].join('\n');
}

/** who the agent is and where it sits in the org */
function orgSection(input: BriefInput) {
  const lines = [`You are ${input.agent.name}${input.agent.title ? `, ${input.agent.title}` : ''}.`];
  if (input.upChain.length)
    lines.push(`You report to: ${input.upChain.map((lvl) => lvl.map(personLine).join(' & ')).join(' -> ')}.`);
  else lines.push('You report to: (nobody — top of organization).');
  if (input.directReports.length) lines.push(`Reports to you: ${input.directReports.map(personLine).join(', ')}.`);
  if (input.agentInstructions.trim()) lines.push(`Standing instructions: ${input.agentInstructions.trim()}`);
  for (const c of input.extraChains) {
    if (c.chain.length)
      lines.push(
        `${c.person.name}: ${personLine(c.person)}; their chain: ${c.chain.map((lvl) => lvl.map(personLine).join(' & ')).join(' -> ')}.`,
      );
    else lines.push(`${c.person.name}: ${personLine(c.person)}; their chain: (unknown).`);
  }
  return lines;
}

/** layered standing context: company-wide, then project-specific prompts */
function contextSection(input: BriefInput) {
  const lines: string[] = [];
  if (input.companyPrompt?.trim()) {
    lines.push('');
    lines.push('COMPANY (applies to all your work)');
    lines.push(input.companyPrompt.trim());
  }
  if (input.projectPrompt?.trim()) {
    lines.push('');
    lines.push(`PROJECT ${input.task.projectName ? `— ${input.task.projectName}` : ''}`.trim());
    lines.push(input.projectPrompt.trim());
  }
  return lines;
}

/** the TASK block: identity, description, people, project */
function taskSection(input: BriefInput) {
  const lines = ['', 'TASK'];
  if (input.task.parentTitle) lines.push(`This is a subtask of: ${input.task.parentTitle}`);
  lines.push(`Title: ${input.task.title}`);
  if (input.task.description.trim())
    lines.push(`Description: ${stripAttachments(stripMentions(input.task.description))}`);
  lines.push(
    `Owner: ${input.task.ownerName ?? 'unassigned'}${input.task.ownerId ? ` (id: ${input.task.ownerId})` : ''}`,
  );
  if (input.task.reviewerNames.length)
    lines.push(`Reviewers (all must approve): ${input.task.reviewerNames.join(', ')}`);
  if (input.task.projectName) lines.push(`Project: ${input.task.projectName}`);
  return lines;
}

/** review-mode TASK block: same facts, review header — verify and verdict */
function reviewTaskSection(input: BriefInput) {
  const lines = ['', 'TASK UNDER REVIEW', `Title: ${input.task.title}`];
  if (input.task.description.trim())
    lines.push(`Description: ${stripAttachments(stripMentions(input.task.description))}`);
  lines.push(`Owner: ${input.task.ownerName ?? 'unassigned'}`);
  if (input.task.projectName) lines.push(`Project: ${input.task.projectName}`);
  lines.push('');
  lines.push('SUBMITTED RESULT (by the assignee — this is what you judge):');
  lines.push(input.review?.resultBody || '(no result text)');
  return lines;
}

/** verdicts-so-far: the current round's decided verdicts ALWAYS ship (sequential
 * reviewers vote informed, never blind) — cutoff rules never hide them */
function verdictsSoFarSection(verdicts: string[]) {
  if (!verdicts.length) return [];
  return ['', 'VERDICTS SO FAR (other reviewers of this round):', ...verdicts.map((v) => `- ${v}`)];
}

/** review output contract: pure-3 verdicts + escalate, no routing, no out-dir.
 * VERDICT-LESS CORRECTION (#276): on the bounded re-dispatch (correction=true) a
 * CORRECTION block precedes the contract — the previous turn produced no valid
 * verdict envelope, the final line MUST be the envelope JSON, and incomplete
 * verification rides request_change (what is unresolved), never prose. */
export const REVIEW_CORRECTION_MARKER = 'CORRECTION (verdict-less re-dispatch)';

function reviewContractSection(correction = false) {
  const lines: string[] = [''];
  if (correction)
    lines.push(
      REVIEW_CORRECTION_MARKER,
      'Your previous review turn ended WITHOUT a valid verdict envelope, so this turn was re-dispatched with the same brief.',
      'The FINAL line of your response MUST be exactly one verdict JSON envelope as specified below (no code fence, no prose after it).',
      'If your verification is incomplete, do NOT answer in prose — emit {"kind": "request_change", "body": "<what is unresolved>"} instead.',
      '',
    );
  lines.push(
    renderOutputContract(ReviewVerdictSchema, {
      intro:
        'VERDICT — end your response with exactly one JSON line (no code fence). kind "approved" APPROVES the submission, "rejected" votes to cancel the task, "request_change" sends it back to the assignee with your note, "escalate" hands YOUR review to your supervisor when you cannot judge it (wrong domain, missing access) — write it as "escalate to <their name> for reviewing — <why>". This is a REVIEW turn: verify, do not redo the work. Never write your verdict as a file (no review-verdict.md) — the JSON line is the only verdict:',
      examples: [
        '{"kind": "approved", "body": "<why it passes>"}',
        '{"kind": "rejected", "body": "<why the task is wrong entirely>"}',
        '{"kind": "request_change", "body": "<what must change — sent back to the assignee>"}',
        '{"kind": "escalate", "body": "escalate to <supervisor name> for reviewing — <why>"}',
      ],
    }),
  );
  return lines;
}

/** what already happened on this task (loader keeps the newest 20) */
function activitySection(input: BriefInput) {
  if (!input.recentActivity.length) return [];
  const lines = ['', 'Recent activity on this task (oldest first):'];
  for (const a of input.recentActivity)
    // owner law 2026-10-26: prompt message lines ship whole — never truncated
    lines.push(`- ${a.kind.toLowerCase()} by ${a.authorName ?? 'system'}: ${a.body ?? ''}`);
  return lines;
}

/** files already staged on this machine for the run */
function childrenSection(input: BriefInput) {
  if (!input.children?.length) return [];
  const lines = ['', 'SUBTASKS (what each produced or why it stopped):'];
  for (const c of input.children)
    lines.push(
      `- ${c.title} — ${c.status}${c.assigneeName ? ` (${c.assigneeName})` : ''}: ${c.result?.trim() || '(no result recorded)'}`,
    );
  lines.push('Use their outcome — do not redo their work.');
  return lines;
}

function attachmentsSection(input: BriefInput) {
  if (!input.attachments?.length) return [];
  const lines = ['', 'ATTACHMENTS (already on this machine — do not re-download):'];
  for (const a of input.attachments) {
    // PROMPT-INLINE IMAGES (SPEC 2026-10-31): inlined images ride the prompt
    // itself as image blocks; staged-only ones point at the sandbox copy
    const kind = a.mime.startsWith('image/')
      ? a.inline
        ? 'image — inlined into this prompt'
        : 'image — view with your image tool'
      : 'document — read with file tools';
    lines.push(
      `- ${a.remotePath} (${a.filename}, ${kind}, ${Math.max(1, Math.round(a.size / 1024))}KB${a.evidence ? ', submitted by the assignee' : ''})`,
    );
  }
  return lines;
}

/** deliverable location + machine-readable output contract + routing syntax */
export const WORK_CORRECTION_MARKER = 'CORRECTION (result-less re-dispatch)';

function workCorrectionSection(input: BriefInput) {
  if (input.workCorrection !== true) return [];
  return [
    WORK_CORRECTION_MARKER,
    'Your previous turn on this task ended WITHOUT a valid result envelope, so this turn was re-dispatched with the same brief.',
    'The FINAL line of your response MUST be exactly one JSON envelope as specified below (no code fence, no prose after it).',
    'If you are blocked or need an answer, do NOT answer in prose — emit {"kind": "question", "body": "<…>"} or {"kind": "blocked", "body": "<…>"} instead.',
    '',
  ];
}

function contractSection(input: BriefInput) {
  return [
    '',
    ...workCorrectionSection(input),
    renderOutputContract(RunVerdictSchema, {
      intro:
        'OUTPUT CONTRACT — end your response with exactly one JSON line (no code fence). ROUTING rides the same line: propose subtasks when a meaningful part belongs to someone else; reassign only when the WHOLE task belongs elsewhere; routing inside your own supervision chain executes immediately, anything outside goes to a human. This JSON line is MANDATORY on every turn:',
      examples: [
        '{"kind": "result", "body": "<final answer or summary of work done>"}',
        '{"kind": "question", "body": "<blocking question for the owner>"}',
        '{"kind": "blocked", "body": "<what you need and from whom>"}',
        '{"kind": "result", "body": "<…>", "subtasks": [{"title": "<…>", "description": "<…>", "assigneeName": "<name>"}]}',
        '{"kind": "result", "body": "<…>", "reassign": {"assigneeName": "<name>", "reason": "<why>"}}',
      ],
    }),
    '',
    `DELIVERABLES (artifacts only) — real output files (screenshots, exports, generated docs) go to ${nonNull(input.outDir)} (create it if needed; that EXACT path, not the environment name) and are collected automatically. NEVER write your result, summary or verdict as a file there — no RESULT.md: the JSON line above is the only result; files never substitute for it.`,
  ];
}

function personLine(p: BriefPerson) {
  return p.title ? `${p.name} (${p.title})` : p.name;
}

/** mentions -> plain Name refs for the prompt (agent sees names, not markdown ids) */
function stripMentions(desc: string) {
  return desc.replace(/@\[([^\]]*)\]\(mention-[^)]+\)/g, (_m, label) => `${label}`).trim();
}

/** gather everything the brief needs from the DB (single dispatch-time read) */
/** child tasks with their outcome — the parent's next turn reads these */
async function loadChildOutcomes(taskId: string, nameById: Map<string, string>): Promise<BriefChild[]> {
  const childRows = await db.query.tasks.findMany({
    columns: { id: true, title: true, status: true, assigneeId: true },
    where: { parentTaskId: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  if (childRows.length === 0) return [];
  const statusName = new Map(
    (await db.query.taskStatuses.findMany({ columns: { id: true, name: true } })).map((s) => [s.id, s.name]),
  );
  const children: BriefChild[] = [];
  for (const c of childRows) {
    const latest = (
      await db.query.taskMessages.findMany({
        columns: { body: true },
        where: { taskId: { eq: c.id } },
        orderBy: { createdAt: 'desc', id: 'desc' },
        limit: 1,
        with: { run: { columns: { output: true } } },
      })
    )[0];
    const envelope = latest?.run ? parseRunEnvelope(latest.run.output) : null;
    children.push({
      title: c.title,
      status: statusName.get(c.status) ?? c.status,
      assigneeName: c.assigneeId ? (nameById.get(c.assigneeId) ?? null) : null,
      result: (envelope?.text ?? latest?.body ?? '').trim() || null,
    });
  }
  return children;
}

/** the files a turn sees: every input, plus (on a review turn) the assignee's outputs as evidence */
function briefAttachments(
  taskId: string,
  attachmentRows: Array<{ id: string; kind: string; filename: string; mime: string; size: number }>,
  review: boolean,
) {
  const base = (a: (typeof attachmentRows)[number]) => ({
    id: a.id,
    filename: a.filename,
    mime: a.mime,
    size: a.size,
    remotePath: `~/.tandem/${taskId}/attachments/${a.filename}`,
  });
  const inputs = attachmentRows.filter((a) => a.kind === 'input').map(base);
  if (!review) return markInline(inputs);
  const evidence = attachmentRows.filter((a) => a.kind === 'output').map((a) => ({ ...base(a), evidence: true }));
  return markInline([...inputs, ...evidence]);
}

type RelayRow = {
  body: string;
  createdAt: Date;
  run: { finishedAt: Date | null; employeeId: string | null; output: string } | null;
  author: { name: string } | null;
};
type ConvoRow = Pick<RelayRow, 'body' | 'run' | 'author'> & { extKind: string };

/** the relayed conversation for a reader: everything newer than its last finished turn */
function relayConvo<T extends RelayRow>(
  rows: T[],
  extKind: (m: T) => string,
  lastFinished: Date | null,
  readerEmployeeId?: string,
): ConvoRow[] {
  const out: ConvoRow[] = [];
  for (const m of rows) {
    if (lastFinished && m.createdAt <= lastFinished) continue;
    const k = extKind(m);
    if (k === 'status') continue;
    if (m.run && !(m.run.finishedAt && m.body.trim() !== '' && m.run.employeeId !== readerEmployeeId)) continue;
    out.push({ body: m.body, run: m.run, author: m.author, extKind: k });
  }
  return out;
}

function briefActivity(convo: ConvoRow[], nameById: Map<string, string>) {
  return convo.map((m) => {
    const envelope = m.run ? parseRunEnvelope(m.run.output) : null;
    return {
      kind: m.run ? (envelope?.kind ?? 'result') : m.extKind || 'note',
      authorName: m.run ? (nameById.get(m.run.employeeId ?? '') ?? 'agent') : (m.author?.name ?? null),
      body: m.body,
    };
  });
}

/** people named in the description who are outside the reader's own chain still need their line */
function mentionExtras(
  mentionIds: string[],
  readerId: string,
  upIds: string[],
  downIds: string[],
  users: Array<{ id: string }>,
  person: (id: string) => BriefPerson,
  edges: Array<{ employeeId: string; supervisorId: string }>,
) {
  const extra: Array<{ person: BriefPerson; chain: BriefPerson[][] }> = [];
  for (const mid of mentionIds) {
    if (mid === readerId || upIds.includes(mid) || downIds.includes(mid)) continue;
    if (!users.some((u) => u.id === mid)) continue;
    extra.push({ person: person(mid), chain: chainToRoot(mid, edges).map((lvl) => lvl.map(person)) });
  }
  return extra;
}

export async function loadBriefData(taskId: string, readerEmployeeId?: string, opts: { review?: boolean } = {}) {
  const task = await db.query.tasks.findFirst({
    columns: {
      title: true,
      description: true,
      assigneeId: true,
      ownerId: true,
      reviewers: true,
      projectId: true,
      parentTaskId: true,
    },
    where: { id: { eq: taskId } },
  });
  if (!task) throw new Error('task not found');
  // FK invariant: parent_task_id set => the row exists (ON DELETE SET NULL keeps it true)
  const parentTitle = task.parentTaskId
    ? nonNull(await db.query.tasks.findFirst({ columns: { title: true }, where: { id: { eq: task.parentTaskId } } }))
        .title
    : null;
  const assigneeId = nonNull(task.assigneeId);
  // the brief speaks as its READER (the assignee on a work turn, the reviewer on a review turn)
  const readerId = readerEmployeeId ?? assigneeId;
  const edges = await db.query.employeeSupervisors.findMany({
    columns: { employeeId: true, supervisorId: true },
    orderBy: { employeeId: 'asc' },
  });
  const users = await db.query.user.findMany({
    columns: { id: true, name: true, title: true },
    orderBy: { name: 'asc' },
  });
  const aiRows = await db.query.aiEmployees.findMany({
    columns: { userId: true, instructions: true },
    orderBy: { userId: 'asc' },
  });
  const aiById = new Map(aiRows.map((r) => [r.userId, r]));
  const person = (id: string): BriefPerson => {
    const u = nonNull(users.find((x) => x.id === id));
    return { id, name: nonNull(u).name, title: nonNull(u).title || null, kind: aiById.has(id) ? 'ai' : 'human' };
  };
  const upLevels = chainToRoot(readerId, edges);
  const upIds = upLevels.flat();
  const downIds = edges.filter((e) => e.supervisorId === readerId).map((e) => e.employeeId);
  const nameToId = new Map(users.map((u) => [u.name, u.id] as const));
  const mentionIds = extractMentionedEmployeeIds(task.description, nameToId);
  const extra = mentionExtras(mentionIds, readerId, upIds, downIds, users, person, edges);
  // prompt source = task_messages (owner ruling 2026-10-26); the relay filter
  // below decides what actually ships. Newest 200 only — the brief relays recent
  // context, never the full archive (desc + reverse keeps asc render order).
  const threadRows = (
    await db.query.taskMessages.findMany({
      columns: { id: true, body: true, authorId: true, createdAt: true },
      where: { taskId: { eq: taskId } },
      orderBy: { createdAt: 'desc', id: 'desc' },
      limit: 200,
      with: {
        author: { columns: { name: true } },
        run: { columns: { finishedAt: true, employeeId: true, output: true, sessionId: true } },
        activityExt: { columns: { payload: true } },
      },
    })
  ).reverse();
  // echo notes (agent-side runners re-posting their own settled result) read as fresh
  // author messages here — they are the author's own turn, never relay signal
  const relayRows = dropEchoNotes(threadRows);
  const finishedAts = threadRows
    .map((m) => m.run?.finishedAt)
    .filter((t): t is Date => t instanceof Date)
    .sort((a, b) => a.getTime() - b.getTime());
  // relay law (owner ruling 2026-10-26): the prompt is a conversation relay, not a
  // re-brief. The TASK block ships only on the reader's first run of the task; later
  // prompts carry just the messages since the reader's own last finished turn —
  // other agents' results are the relay, own turns live in session memory, STATUS
  // bookkeeping never ships.
  const ownFinished = finishedAts.filter(
    (f) =>
      !readerEmployeeId ||
      threadRows.some((m) => m.run?.employeeId === readerEmployeeId && m.run.finishedAt?.getTime() === f.getTime()),
  );
  const hasPrior = ownFinished.length > 0;
  const lastFinished = hasPrior ? (ownFinished.at(-1) ?? null) : null;
  // relay keys on a RESUMABLE session (owner ruling 2026-10-29): the reader has a
  // run whose ACP turn actually opened (sessionId set). Failed pre-turn runs count
  // as finished but hold no session — treating them as prior shipped a
  // CONTINUATION with zero context (task 01a182f2's drift run); a session-less
  // reader gets the full ticket again instead.
  const resumable = readerEmployeeId
    ? threadRows.some((m) => m.run?.employeeId === readerEmployeeId && !!m.run.sessionId)
    : false;
  const isRelay = hasPrior && resumable;
  // declined proposals ride the same relay cutoff as thread rows — pre-cutoff
  // declines are old news to a reader who already saw them
  const rejectedNotes = (
    await db
      .select()
      .from(taskProposals)
      .where(and(eq(taskProposals.taskId, taskId), eq(taskProposals.status, PROPOSAL_STATUS.REJECTED)))
  )
    .filter((p) => p.decisionNote)
    .filter((p) => !lastFinished || p.createdAt > lastFinished)
    // no leading "- ": the activity renderer already dashes every line
    .map((p) => `proposal declined: ${p.kind} — ${p.decisionNote}`);
  const extKind = (m: (typeof threadRows)[number]) => activityKindOf(m.activityExt?.payload);
  const convo = relayConvo(relayRows, extKind, lastFinished, readerEmployeeId);
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  const children = await loadChildOutcomes(taskId, nameById);
  const recent = briefActivity(convo, nameById);
  const ai = aiById.get(readerId);
  // company + project prompts ride every brief (user law 2026-10-16: layered context)
  const { getCompanyPrompt } = await import('../settings/settings.service');
  const companyPrompt = await getCompanyPrompt();
  const projectRow = task.projectId
    ? await db.query.projects.findFirst({
        columns: { name: true, prompt: true },
        where: { id: { eq: task.projectId } },
      })
    : undefined;
  const attachmentRows = await db.query.taskAttachments.findMany({
    columns: { id: true, kind: true, filename: true, mime: true, size: true },
    where: { taskId: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  const attachments = briefAttachments(taskId, attachmentRows, opts.review === true);
  return {
    companyPrompt,
    projectPrompt: projectRow?.prompt ?? '',
    agent: person(readerId),
    agentInstructions: ai?.instructions ?? '',
    upChain: upLevels.map((lvl) => lvl.map(person)),
    directReports: downIds.map(person),
    extraChains: extra,
    task: {
      parentTitle,
      title: task.title,
      description: task.description,
      ownerName: task.ownerId ? nonNull(nameById.get(task.ownerId)) : null,
      ownerId: task.ownerId,
      reviewerNames: task.reviewers.map((id) => nameById.get(id)).filter((n): n is string => Boolean(n)),
      projectName: projectRow?.name ?? null,
    },
    recentActivity: [...recent, ...rejectedNotes.map((n) => ({ kind: 'note', authorName: 'system', body: n }))],
    relay: isRelay,
    attachments,
    children,
  };
}
