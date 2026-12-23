import { os } from '@orpc/server';
// tasks router — business logic lives in services/utils; this file only wires procedures
import { and, desc, EmptyFilter, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import {
  ACTIVITY_KIND,
  CHANGE_RESOURCE,
  CHANGE_ACTION,
  RUN_STATUS,
  type RunStatus,
  type ActivityKind,
} from '#shared/enums';
import type { TaskRow, TaskRowFull } from '#shared/types';
import { isUuid } from '#shared/utils/is-uuid';
import { nonNull } from '#shared/utils/non-null';
import { storable, storableId, storableIdRef } from '#shared/utils/storable-text';

import { asDb, db } from '../../db/index';
import {
  projects as projectsTable,
  taskRuns as taskRunsTable,
  tasks as tasksTable,
  taskProposals,
  taskMessages,
  user as userTable,
} from '../../db/schema';
import { env } from '../kernel/env';
import { requireUuid } from '../kernel/id-shape';
import {
  ORPCError,
  employeeProcedure,
  humanProcedure,
  liveGenerator,
  protectedProcedure,
  publishChange,
} from '../kernel/kernel';
import { recordAssignment, listAssignments } from './assignments.service';
import { deleteTaskAttachmentBytes } from './attachments.util';
import { refreshParentGating } from './gating.service';
import {
  approvalsInRoundBatch,
  openObligations,
  pendingForUser,
  pendingCounts,
  pendingTaskIds,
} from './obligations.service';
import { confirmProposal, rejectProposal } from './proposals.service';
import { listReviews, logActivity } from './review.service';
import { fetchRunTranscript } from './run-transcript';
import { dispatchTask, listRuns, runningTaskIdsFor, stopRunForTask } from './runner.service';
import { fetchTaskDescription, taskGetScan, taskListColumns } from './task-description';
import { buildTaskListWhere } from './task-list-filters';
import { listTaskThread, threadOlderPage } from './thread.service';
import {
  addNote,
  askQuestion,
  forwardQuestion,
  answerQuestion,
  submitResult,
  approveReview,
  requestChanges,
  rejectReview,
  abandonTask,
  listActivity,
} from './workflow.service';

type WorkflowSession = { getSession: () => Promise<{ user: { id: string } } | null> };

async function selfIdOf(context: unknown) {
  const session = await (context as unknown as WorkflowSession).getSession();
  return session?.user?.id ?? '';
}

/** run a workflow action, mapping service errors (all Error) to BAD_REQUEST */
async function runWorkflow<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    // every service throw is an Error by construction
    throw new ORPCError('BAD_REQUEST', { message: (e as Error).message });
  }
}

/** group output attachments by their run id (inputs are not part of run payloads) */
export function groupOutputsByRun(
  atts: Array<{ id: string; runId: string | null; kind: string; filename: string; mime: string; size: number }>,
) {
  const outputsByRun = new Map<string, Array<{ id: string; filename: string; mime: string; size: number }>>();
  for (const a of atts) {
    if (a.kind !== 'output' || !a.runId) continue;
    const list = outputsByRun.get(a.runId) ?? [];
    list.push({ id: a.id, filename: a.filename, mime: a.mime, size: a.size });
    outputsByRun.set(a.runId, list);
  }
  return outputsByRun;
}

const listTasksSnapshot = async (): Promise<TaskRow[]> => {
  const rows = await db.query.tasks.findMany({
    columns: taskListColumns(),
    orderBy: { createdAt: 'desc' },
  });
  return mapTaskRows(rows);
};

/** BY-ID READ LAW (#220): single-task surfaces read one row — the list-row shape
 * plus the description body; null = unknown task (the router maps to NOT_FOUND).
 * One PK lookup + the same mapping joins the snapshot uses, scoped to ONE id. */
export async function fetchTaskRowFull(taskId: string): Promise<TaskRowFull | null> {
  const row = await db.query.tasks.findFirst(taskGetScan(taskId));
  if (!row) return null;
  const rows = await mapTaskRows([row]);
  const mapped = rows[0];
  if (!mapped) return null;
  return { ...mapped, description: row.description };
}

/** exact list column set — the snapshot and the paged variant share it */
type TaskListRow = Pick<
  typeof tasksTable.$inferSelect,
  | 'id'
  | 'title'
  | 'status'
  | 'projectId'
  | 'assigneeId'
  | 'ownerId'
  | 'createdBy'
  | 'reviewers'
  | 'parentTaskId'
  | 'dispatchAfter'
  | 'failStreak'
  | 'createdAt'
  | 'updatedAt'
>;

/** shared row → payload mapping for every tasks list shape (snapshot + paged) */
async function mapTaskRows(rows: TaskListRow[]): Promise<TaskRow[]> {
  const open = await openObligations(rows.map((r) => r.id));
  const holders = new Map<string, string>();
  for (const [tid, o] of open) if (o.holders[0]) holders.set(tid, o.holders[0]);
  const approvalsByTask = await approvalsInRoundBatch(rows.map((r) => r.id));
  // RUN LOCK bit (#264): one batched live-run lookup per page — the list/board
  // surfaces disable status moves on it instead of erroring after the fact
  const lockedIds = await runningTaskIdsFor(rows.map((r) => r.id));
  const projRows = await db.query.projects.findMany({ columns: { id: true, name: true }, orderBy: { name: 'asc' } });
  const projNameById = new Map(projRows.map((p) => [p.id, p.name]));
  const users = await db.query.user.findMany({ columns: { id: true, name: true }, orderBy: { name: 'asc' } });
  const aiRows = await db.query.aiEmployees.findMany({ columns: { userId: true }, orderBy: { userId: 'asc' } });
  const aiIds = new Set(aiRows.map((r) => r.userId));
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    projectId: r.projectId,
    projectName: (r.projectId && projNameById.get(r.projectId)) || null,
    assigneeId: r.assigneeId,
    assigneeName: (r.assigneeId && nameById.get(r.assigneeId)) || null,
    assigneeKind: r.assigneeId ? (aiIds.has(r.assigneeId) ? 'ai' : 'human') : null,
    ownerId: r.ownerId ?? r.createdBy,
    ownerName: nameById.get(r.ownerId ?? r.createdBy ?? '') ?? null,
    reviewers: r.reviewers,
    reviewerNames: r.reviewers.map((id) => nameById.get(id) ?? id),
    creatorName: nameById.get(r.createdBy ?? '') ?? null,
    reviewApprovals: approvalsByTask.get(r.id) ?? [],
    questionHolderId: holders.get(r.id) ?? null,
    questionHolderName: (holders.get(r.id) && nameById.get(nonNull(holders.get(r.id)))) || null,
    parentTaskId: r.parentTaskId,
    dispatchAfter: r.dispatchAfter ? r.dispatchAfter.toISOString() : null,
    failStreak: r.failStreak,
    runLocked: lockedIds.has(r.id),
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** paged/searched/filtered variant of the snapshot; total reflects the same filters */
async function listTasksPaged(
  input: {
    page: number;
    pageSize: number;
    q?: string;
    statusId?: string;
    projectId?: string;
    assigneeId?: string;
    inboxOfMe?: boolean;
    awaitingDecision?: boolean;
  },
  selfId: string,
) {
  // ASSIGNEE SCOPE LAW (#353): tasks.assignee_id is a uuid column, so a
  // non-uuid filter value can never match AND passing it into the comparison
  // throws a Postgres uuid parse error (a 500 instead of the specced empty
  // page). A filter is not a lookup: short-circuit the miss before the query.
  if (input.assigneeId !== undefined && !isUuid(input.assigneeId)) {
    return { data: [] as TaskRow[], total: 0 };
  }
  // user-facing filters (search / status / project / assignee scope) in ONE
  // pure builder (#339, #353); the obligation filters below need the db and
  // AND-compose with them
  // inboxOfMe = tasks with a PENDING obligation on the caller — the same taskId
  // set `inbox` items come from (pendingForUser); empty set short-circuits
  let inboxFilter: { id: { inArray: string[] } } | undefined;
  if (input.inboxOfMe) {
    const pending = await pendingForUser(selfId);
    const ids = [...new Set(pending.map((p) => p.taskId))];
    if (ids.length === 0) return { data: [] as TaskRow[], total: 0 };
    inboxFilter = { id: { inArray: ids } };
  }
  // awaitingDecision = tasks with a PENDING obligation for ANYONE — the
  // company-wide queue (#91, SPEC: session tier); empty set short-circuits
  let awaitingFilter: { id: { inArray: string[] } } | undefined;
  if (input.awaitingDecision) {
    const ids = await pendingTaskIds();
    if (ids.length === 0) return { data: [] as TaskRow[], total: 0 };
    awaitingFilter = { id: { inArray: ids } };
  }
  const where =
    buildTaskListWhere(
      input,
      [inboxFilter, awaitingFilter].filter((f) => f !== undefined),
    ) ?? EmptyFilter;
  const { data, total } = await db.query.tasks.findManyAndCount({
    columns: taskListColumns(),
    where: where as never,
    // id tiebreaker: rows sharing a createdAt (same-ms inserts) must have a total
    // order or limit/offset pages duplicate and skip them
    orderBy: { createdAt: 'desc', id: 'desc' },
    limit: input.pageSize,
    offset: (input.page - 1) * input.pageSize,
  });
  return { data: await mapTaskRows(data), total };
}

async function runsSnapshot(taskId: string) {
  const rows = await listRuns(taskId);
  const atts = await db.query.taskAttachments.findMany({
    columns: { id: true, runId: true, kind: true, filename: true, mime: true, size: true },
    where: { taskId: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  const outputsByRun = groupOutputsByRun(atts);
  const users = await db.query.user.findMany({
    columns: { id: true, name: true, title: true },
    orderBy: { name: 'asc' },
  });
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  const titleById = new Map(users.map((u) => [u.id, u.title]));
  return rows.map((r) => ({
    id: r.id,
    taskId,
    employeeId: r.employeeId,
    // `?? null` unreachable by FK (employee_id references user.id) — defensive only
    /* v8 ignore next */
    agentTitle: r.employeeId ? (titleById.get(r.employeeId) ?? null) : null,
    // `?? null` is unreachable by FK (employee_id references user.id) — defensive only
    /* v8 ignore next */
    agentName: r.employeeId ? (nameById.get(r.employeeId) ?? null) : null,
    environmentId: r.environmentId,
    status: r.status as RunStatus,
    exitCode: r.exitCode,
    // RUN-TRANSCRIPT LAW (#130 slice 2): output rides ONLY for the RUNNING run;
    // settled transcripts + prompts fetch on demand via tasks.runTranscript
    output: r.output,
    hasOutput: r.hasOutput,
    hasPrompt: r.hasPrompt,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    outputs: outputsByRun.get(r.id) ?? [],
  }));
}

async function activitySnapshot(taskId: string) {
  const rows = await listActivity(taskId);
  const users = await db.query.user.findMany({ columns: { id: true, name: true }, orderBy: { name: 'asc' } });
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    id: r.id,
    taskId: r.taskId,
    kind: r.kind as ActivityKind,
    authorId: r.authorId,
    authorName: (r.authorId && nameById.get(r.authorId)) || null,
    body: r.body,
    meta: r.meta as Record<string, unknown>,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** canonical wire form for a uuid id, or the handler's own BAD_REQUEST */
function canonicalUuid(id: string, message: string): string {
  requireUuid(id, 'BAD_REQUEST', message);
  return id.toLowerCase();
}

/** ID-SHAPE (writes): shape-check AND canonicalize every uuid-typed task ref.
 *  Postgres compares uuid columns case-insensitively and stores lowercase, so the
 *  ids written and the JS comparisons that follow (assignee lock diff, reviewer
 *  round diff, assignment ledger, reviewer display) must all use the lowercase
 *  form — an uppercase echo of an unchanged id must not read as a change, and
 *  mixed-case duplicates of one reviewer must not reach task_reviews' unique
 *  index. Reviewer EXISTENCE is checked by requireExistingRefs — stored ids are
 *  grandfathered because tasks.reviewers is a text[] that can retain a former
 *  employee's id (REVIEWER EXISTENCE, SPEC: Review law). */
function normalizeTaskRefs(input: {
  assigneeId?: string | null;
  ownerId?: string | null;
  reviewers?: string[] | null;
}): { assigneeId?: string | null; ownerId?: string | null; reviewers?: string[] | null } {
  const out: { assigneeId?: string | null; ownerId?: string | null; reviewers?: string[] | null } = {};
  if (input.assigneeId !== undefined) {
    out.assigneeId = input.assigneeId === null ? null : canonicalUuid(input.assigneeId, 'invalid assignee id');
  }
  if (input.ownerId !== undefined) {
    out.ownerId = input.ownerId === null ? null : canonicalUuid(input.ownerId, 'invalid owner id');
  }
  if (input.reviewers !== undefined) {
    out.reviewers =
      input.reviewers === null
        ? null
        : [...new Set(input.reviewers.map((reviewerId) => canonicalUuid(reviewerId, 'invalid reviewer id')))];
  }
  return out;
}

/** the referenced assignee/owner/project must exist before a task write points at them */
async function requireExistingRefs(input: {
  assigneeId?: string | null;
  ownerId?: string | null;
  projectId?: string | null;
  reviewers?: string[] | null;
  /** ids already on the task (lowercased) — a former employee's id stays
   *  grandfathered so a legacy task remains editable (SPEC: Review law) */
  storedReviewers?: string[];
}) {
  if (input.assigneeId) {
    const u = await db.query.user.findFirst({ columns: { id: true }, where: { id: { eq: input.assigneeId } } });
    if (!u) throw new ORPCError('BAD_REQUEST', { message: 'assignee does not exist' });
  }
  if (input.ownerId) {
    const u = await db.query.user.findFirst({ columns: { id: true }, where: { id: { eq: input.ownerId } } });
    if (!u) throw new ORPCError('BAD_REQUEST', { message: 'owner does not exist' });
  }
  if (input.projectId) {
    const p = await db
      .select({ id: projectsTable.id })
      .from(projectsTable)
      .where(eq(projectsTable.id, input.projectId));
    if (p.length === 0) throw new ORPCError('BAD_REQUEST', { message: 'project does not exist' });
  }
  if (input.reviewers && input.reviewers.length > 0) {
    // only ids NOT already stored are new writes — keep/edit of a stale id must pass
    const grandfathered = new Set(input.storedReviewers ?? []);
    const candidates = input.reviewers.filter((id) => !grandfathered.has(id));
    if (candidates.length > 0) {
      const rows = await db.query.user.findMany({
        columns: { id: true },
        where: { id: { in: candidates } },
        orderBy: { id: 'asc' },
      });
      const present = new Set(rows.map((r) => r.id));
      if (candidates.some((id) => !present.has(id))) {
        throw new ORPCError('BAD_REQUEST', { message: 'reviewer does not exist' });
      }
    }
  }
}

/** first status by position unless the caller names one; a named one must exist
 *  AND be ready-category — dispatch eligibility starts at creation */
async function resolveCreatedStatus(requested?: string) {
  const statusRows = await db.query.taskStatuses.findMany({
    columns: { id: true, category: true },
    orderBy: { position: 'asc' },
  });
  if (statusRows.length === 0) throw new ORPCError('BAD_REQUEST', { message: 'no task statuses defined' });
  if (!requested) return nonNull(statusRows[0]).id;
  const found = statusRows.find((r) => r.id === requested);
  if (!found) throw new ORPCError('BAD_REQUEST', { message: 'status does not exist' });
  if (found.category !== 'ready') {
    throw new ORPCError('BAD_REQUEST', { message: 'created tasks must start in a ready-category status' });
  }
  return found.id;
}

/** the workflow owns status moves — reject raw status writes with a targeted error */
const updateInput = z.preprocess(
  (raw) => {
    if (raw !== null && typeof raw === 'object' && 'status' in raw) {
      throw new ORPCError('BAD_REQUEST', { message: 'status changes go through the workflow endpoints' });
    }
    return raw;
  },
  z.strictObject({
    id: storableId('id'),
    title: storable('title', z.string().min(1).max(200)).optional(),
    description: storable('description', z.string().max(10_000).nullable().optional()),
    projectId: storableIdRef('projectId').nullable().optional(),
    assigneeId: storableIdRef('assigneeId').nullable().optional(),
    ownerId: storableIdRef('ownerId').nullable().optional(),
    reviewers: z.array(storableIdRef('reviewers')).max(10).nullable().optional(),
  }),
);

/** every status write must reference a seeded task_statuses id: tasks.status has
 *  no FK by design (status deletes re-home their tasks), so a dangling value —
 *  e.g. the legacy string 'doing' that survived the uuid remap — persists
 *  silently and turns the task into a dispatch/board ghost (inner-join drops it) */
async function requireExistingStatus(status: string) {
  const found = await db.query.taskStatuses.findFirst({
    columns: { id: true },
    where: { id: { eq: status } },
  });
  if (!found) throw new ORPCError('BAD_REQUEST', { message: 'status does not exist' });
}

/** the dispatcher's eligibility rule restated for the manual path: ready-category
 *  status, AI assignee, and no run already in flight */
async function requireDispatchable(taskId: string) {
  const rows = await db.query.tasks.findMany({
    columns: { id: true, status: true, assigneeId: true },
    where: { id: { eq: taskId } },
    orderBy: { createdAt: 'asc' },
  });
  const task = rows[0];
  // an unknown (or padded / malformed) id is an ordinary miss — never a raw
  // nonNull throw (that surfaced as an opaque 500 on this verb)
  if (!task) throw new ORPCError('NOT_FOUND', { message: 'task does not exist' });
  const statusRows = await db.query.taskStatuses.findMany({
    columns: { id: true },
    where: { category: { eq: 'ready' } },
    orderBy: { position: 'asc' },
  });
  const readyIds = new Set(statusRows.map((s) => s.id));
  const aiRows = await db.query.aiEmployees.findMany({ columns: { userId: true }, orderBy: { userId: 'asc' } });
  const aiIds = new Set(aiRows.map((r) => r.userId));
  if (!readyIds.has(task.status) || !task.assigneeId || !aiIds.has(task.assigneeId)) {
    throw new ORPCError('BAD_REQUEST', {
      message: 'task is not dispatchable (needs a ready-category status and an AI assignee)',
    });
  }
  const running = await db
    .select({ id: taskRunsTable.id })
    .from(taskRunsTable)
    .innerJoin(taskMessages, eq(taskMessages.id, taskRunsTable.messageId))
    .where(and(eq(taskMessages.taskId, taskId), eq(taskRunsTable.status, RUN_STATUS.RUNNING)));
  if (running.length > 0) throw new ORPCError('BAD_REQUEST', { message: 'task already has a running run' });
}

/** reviewers are stored unique (schema unique index) — write paths dedupe input */
const uniqueReviewers = (reviewers: string[]) => [...new Set(reviewers)];

/** only fields the caller actually sent land in the patch; explicit nulls clear nothing */
function buildUpdatePatch(input: {
  title?: string;
  description?: string | null;
  projectId?: string | null;
  assigneeId?: string | null;
  ownerId?: string | null;
  reviewers?: string[] | null;
}) {
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (input.projectId !== undefined) patch.projectId = input.projectId;
  if (input.title !== undefined) patch.title = input.title;
  if (input.description !== undefined && input.description !== null) patch.description = input.description;
  if (input.assigneeId !== undefined) patch.assigneeId = input.assigneeId;
  if (input.ownerId !== undefined) patch.ownerId = input.ownerId;
  if (input.reviewers !== undefined && input.reviewers !== null) patch.reviewers = uniqueReviewers(input.reviewers);
  return patch;
}

/** note a newly created subtask on the parent task's activity thread */
async function logSubtaskCreation(parentTaskId: string, authorId: string | null, childId: string, childTitle: string) {
  await logActivity(parentTaskId, ACTIVITY_KIND.STATUS, authorId, `subtask created: ${childTitle}`, { childId });
}

/** an assignee never reviews their own work */
function assertReviewerNotAssignee(nextAssignee: string | null, nextReviewers: string[]) {
  if (nextAssignee && nextReviewers.includes(nextAssignee))
    throw new ORPCError('BAD_REQUEST', { message: 'the assignee cannot review their own work' });
}

/** an edit is news the running agent (and the next relay turn) must see: the relay only ships
 * messages newer than the reader's last turn, so a title/description change lands as a thread note */
async function noteTaskEdit(
  taskId: string,
  actorId: string | null,
  before: { title: string; description: string },
  input: { title?: string; description?: string | null },
) {
  const flat = (v: string) => v.replace(/\s*\n\s*/g, ' / ');
  const edited: string[] = [];
  if (input.title !== undefined && input.title !== before.title) edited.push(`title: ${input.title}`);
  if (input.description !== undefined && input.description !== before.description)
    edited.push(`description: ${input.description ? flat(input.description) : '(empty)'}`);
  if (!edited.length) return;
  const { insertActivityMessage } = await import('./thread.service');
  await insertActivityMessage({
    taskId,
    authorId: actorId,
    body: `task edited — ${edited.join(' | ')}`,
    payload: { kind: 'NOTE', taskEdited: true },
  });
}

export const tasksRouter = os.router({
  /** live list — tasks with assignee info, newest first */
  /** plain GET list (first-load data per the SSE law) */
  list: protectedProcedure.handler(() => listTasksSnapshot()),

  /** BY-ID READ LAW (#220): single-task read — full row + description body,
   * NOT_FOUND on unknown id; single-task surfaces never subscribe to the snapshot */
  get: protectedProcedure.input(z.strictObject({ taskId: storableIdRef('taskId') })).handler(async ({ input }) => {
    const row = await fetchTaskRowFull(input.taskId);
    if (!row) throw new ORPCError('NOT_FOUND', { message: 'task does not exist' });
    return row;
  }),

  /** paged + searched + filtered rows for the tasks manager table (same row shape as list) */
  listPaged: protectedProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
        q: storable('q', z.string().trim()).optional(),
        statusId: storableIdRef('statusId').optional(),
        projectId: storableIdRef('projectId').optional(),
        // blank/non-uuid values are a miss, not an error (ASSIGNEE SCOPE LAW):
        // listTasksPaged short-circuits them to an empty page before the uuid query
        assigneeId: z.string().optional(),
        inboxOfMe: z.boolean().optional(),
        awaitingDecision: z.boolean().optional(),
      }),
    )
    .handler(async ({ input, context }) =>
      // the caller identity is only resolved when the inbox filter asks for it
      listTasksPaged(input, input.inboxOfMe ? await selfIdOf(context) : ''),
    ),

  live: protectedProcedure.handler(({ context }) => liveGenerator([CHANGE_RESOURCE.TASKS], listTasksSnapshot, context)),

  /** create a task */
  create: employeeProcedure
    .input(
      z.strictObject({
        title: storable('title', z.string().min(1).max(200)),
        description: storable('description', z.string().max(10_000)).optional(),
        projectId: storableIdRef('projectId').nullable().optional(),
        assigneeId: storableIdRef('assigneeId').nullable().optional(),
        ownerId: storableIdRef('ownerId').nullable().optional(),
        reviewers: z.array(storableIdRef('reviewers')).max(10).optional(),
        status: storableIdRef('status', 64).optional(),
        parentId: storableIdRef('parentId').nullable().optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const refs = normalizeTaskRefs(input);
      await requireExistingRefs({ ...refs, projectId: input.projectId });
      if (refs.assigneeId && (refs.reviewers ?? []).includes(refs.assigneeId))
        throw new ORPCError('BAD_REQUEST', { message: 'the assignee cannot review their own work' });
      const status = await resolveCreatedStatus(input.status);
      const session = await (
        context as unknown as { getSession: () => Promise<{ user: { id: string } } | null> }
      ).getSession();
      const selfId = session?.user?.id ?? null;
      if (input.parentId) {
        const parent = await db.query.tasks.findFirst({ columns: { id: true }, where: { id: { eq: input.parentId } } });
        if (!parent) throw new ORPCError('BAD_REQUEST', { message: 'parent task does not exist' });
      }
      const id = uuidv7();
      await db.insert(tasksTable).values({
        id,
        title: input.title,
        description: input.description ?? '',
        status,
        projectId: input.projectId ?? null,
        assigneeId: refs.assigneeId ?? null,
        ownerId: refs.ownerId ?? selfId,
        reviewers: refs.reviewers ?? [],
        parentTaskId: input.parentId ?? null,
        createdBy: selfId,
      });
      if (refs.assigneeId) await recordAssignment(id, refs.assigneeId, 'created', selfId);
      if (input.parentId) {
        await logSubtaskCreation(input.parentId, selfId, id, input.title);
        await refreshParentGating(id);
      }
      await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.CREATE);
      await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
      return { id };
    }),

  /** update a task (title/description/assignee) — status moves live in the workflow */
  update: employeeProcedure.input(updateInput).handler(async ({ input, context }) => {
    // shape + canonical form first: a malformed ref is decided before the
    // task-state locks, and a case-variant echo of an unchanged id is not a change
    const refs = normalizeTaskRefs(input);
    const rows = await db.query.tasks.findMany({
      columns: { status: true, assigneeId: true, reviewers: true, title: true, description: true },
      where: { id: { eq: input.id } },
      orderBy: { createdAt: 'asc' },
    });
    if (rows.length === 0) throw new ORPCError('NOT_FOUND', { message: 'task not found' });
    // owner ruling 2026-10-27: the assignee is locked while the agent is mid-run
    if (refs.assigneeId !== undefined && refs.assigneeId !== nonNull(rows[0]).assigneeId) {
      const { runningRunIdForTask } = await import('./runner.service');
      if (await runningRunIdForTask(input.id)) {
        throw new ORPCError('BAD_REQUEST', { message: 'task is running — assignee is locked until it settles' });
      }
    }
    // the review round already handed out verdict slots: adding/removing reviewers
    // mid-round would leave live checklists that never sum to a decision
    const storedReviewers = nonNull(rows[0]).reviewers;
    // one equivalence for stored ids on BOTH sides: legacy braced/hyphenless
    // spellings canonicalize, junk falls back to its trimmed lowercase form (#361 r3)
    const { canonicalStoredUuid } = await import('./review.service');
    const storedCanonical = [
      ...new Set(storedReviewers.map((id) => canonicalStoredUuid(id) ?? id.trim().toLowerCase())),
    ];
    if (input.reviewers !== undefined && input.reviewers !== null) {
      const next = [...(refs.reviewers ?? [])].sort();
      const prev = [...storedCanonical].sort();
      const changed = next.length !== prev.length || next.some((v, i) => v !== prev[i]);
      if (changed) {
        const { openRoundLive } = await import('./review.service');
        if (await openRoundLive(input.id)) {
          throw new ORPCError('BAD_REQUEST', {
            message: 'a review round is in progress — reviewers are locked until it is decided',
          });
        }
      }
    }
    await requireExistingRefs({
      ...refs,
      projectId: input.projectId,
      storedReviewers: storedCanonical,
    });
    assertReviewerNotAssignee(
      refs.assigneeId !== undefined ? refs.assigneeId : nonNull(rows[0]).assigneeId,
      input.reviewers !== undefined && input.reviewers !== null ? (refs.reviewers ?? []) : storedCanonical,
    );
    const actorId = await selfIdOf(context);
    await db
      .update(tasksTable)
      .set(buildUpdatePatch({ ...input, ...refs }))
      .where(eq(tasksTable.id, input.id));
    if (refs.assigneeId !== undefined && refs.assigneeId !== nonNull(rows[0]).assigneeId) {
      await recordAssignment(input.id, refs.assigneeId, 'manual', actorId);
    }
    await noteTaskEdit(input.id, actorId, nonNull(rows[0]), input);
    await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
    await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
    return { ok: true };
  }),

  /** manual status move: graph-legal + category-allowed; done/in-review stay workflow-only */
  setStatus: employeeProcedure
    .input(z.strictObject({ id: storableId('id'), status: storableIdRef('status') }))
    .handler(async ({ input, context }) => {
      const rows = await db.query.tasks.findMany({
        columns: { status: true, parentTaskId: true },
        where: { id: { eq: input.id } },
        orderBy: { createdAt: 'asc' },
      });
      if (rows.length === 0) throw new ORPCError('NOT_FOUND', { message: 'task not found' });
      // membership first: an unknown status id is dead input regardless of run state
      await requireExistingStatus(input.status);
      // owner rulings 2026-10-27: manual status is free (graph is advisory), but a
      // live run locks it — the running agent owns the status until it settles
      const { runningRunIdForTask } = await import('./runner.service');
      if (await runningRunIdForTask(input.id)) {
        throw new ORPCError('BAD_REQUEST', { message: 'task is running — status is locked until it settles' });
      }
      const cur = nonNull(rows[0]).status;
      const actorId = await selfIdOf(context);
      // OWNER-MOVE RECORD (#430): the status write and its `status: <from> → <to>` activity
      // row commit in ONE transaction. The prod probe's manual-freedom discriminator reads
      // that row to tell an owner move from a machine status write, so a landed move must
      // never exist without it — the teardown/resume side effects below are fallible and run
      // AFTER the commit, and events publish only once both writes land.
      await db.transaction(async (ex) => {
        // LOCK ORDER (#430): take the actor's user row FIRST — the activity insert's
        // author FK needs KEY SHARE on it, and an employee delete holds that row FOR
        // UPDATE and then cascades into tasks; locking the task row first inverts the
        // order and turns a concurrent offboarding into a 40P01 deadlock. A vanished row
        // is a LOST attempt (the #400 rule), never a raw 23503 from the insert below.
        if (actorId) {
          const actor = await asDb(ex)
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.id, actorId))
            .for('key share');
          if (actor.length === 0) throw new ORPCError('BAD_REQUEST', { message: 'the acting user no longer exists' });
        }
        await asDb(ex)
          .update(tasksTable)
          // owner resolution clears park-origin memory (#202): the owner's move is the
          // verdict of record — a stale park_from_status must never outlive the park.
          // PARK-REARM LAW (#211): the owner's move also clears the re-arm ladder —
          // a fresh owner context restarts the machine ledger at zero.
          .set({
            status: input.status,
            // MACHINE-BLOCK MEMORY (#401): the owner's move is the verdict of record, so it
            // clears BOTH machine origins — park_from_status (a review park) and
            // pre_block_status (a gating auto-block). A surviving origin let a later manual
            // block look machine-recorded and let a closing verdict flip a task the owner had
            // parked by hand; clearing it also keeps a fresh auto-block's restore target
            // honest (gating records the CURRENT status, never a stale origin).
            parkFromStatus: null,
            preBlockStatus: null,
            parkRearmAttempts: 0,
            parkRearmAfter: null,
            updatedAt: new Date(),
          })
          .where(eq(tasksTable.id, input.id));
        await logActivity(input.id, ACTIVITY_KIND.STATUS, actorId, `status: ${cur} → ${input.status}`, {}, ex, {
          publish: false,
        });
      });
      await publishChange(CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_ACTION.CREATE);
      // manual settle tears the round down (final spec 2026-10-29 #8): the owner's
      // move IS the verdict of record — pending rows supersede, obligations cancel.
      // OBLIGATION LIFECYCLE (#205): category-resolved, never seeded ids — custom
      // done/cancelled statuses settle too, and leaving waiting_answer cancels
      // the ANSWER obligation
      const { teardownOnManualMove } = await import('./review.service');
      await teardownOnManualMove(input.id, cur, input.status);
      // unblock-resume: back to an IN-REVIEW-CATEGORY status with a live round → the
      // sequence continues. CATEGORY-GATE LAW (#336): the target's CATEGORY decides
      // (leaf helper — unit-pinned), so an owner unblock to a custom in-review status
      // re-fires the parked turn exactly like the seeded one (the seeded-id check
      // silently skipped it and wedged the round).
      const { resumeRoundAfterManualMove } = await import('./review-resume');
      await resumeRoundAfterManualMove(input.id, input.status, cur);
      const parentId = rows.at(0)?.parentTaskId;
      if (parentId) await refreshParentGating(parentId);
      await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.UPDATE);
      return { ok: true };
    }),

  /** assignee asks the owner a question (task → waiting-answer) */
  /** the waiting-on-you inbox: tasks with a pending obligation on me, plus counts */
  inbox: protectedProcedure.handler(async ({ context }) => {
    const me = await selfIdOf(context);
    const items = await pendingForUser(me);
    const counts = await pendingCounts(me);
    return { items, counts };
  }),

  /** subtask children of a task (for the detail page subtasks section) */
  subtasks: protectedProcedure.input(z.object({ taskId: storableIdRef('taskId') })).handler(async ({ input }) => {
    const rows = await db
      .select({
        id: tasksTable.id,
        title: tasksTable.title,
        status: tasksTable.status,
        assigneeId: tasksTable.assigneeId,
      })
      .from(tasksTable)
      .where(eq(tasksTable.parentTaskId, input.taskId))
      .orderBy(tasksTable.createdAt);
    return { items: rows };
  }),

  /** assignment history for a task (append-only ledger) */
  assignments: protectedProcedure.input(z.object({ taskId: storableIdRef('taskId') })).handler(async ({ input }) => {
    const rows = await listAssignments(input.taskId);
    const users = await db.query.user.findMany({ columns: { id: true, name: true }, orderBy: { name: 'asc' } });
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    return {
      items: rows.map((x) => ({
        id: x.id,
        employeeId: x.employeeId,
        employeeName: x.employeeId ? (nameById.get(x.employeeId) ?? null) : null,
        reason: x.reason,
        actorId: x.actorId,
        startedAt: x.startedAt.toISOString(),
        endedAt: x.endedAt ? x.endedAt.toISOString() : null,
      })),
    };
  }),

  /** proposals on a task (agent [SUBTASKS]/[REASSIGN] awaiting decision) */
  proposals: protectedProcedure.input(z.object({ taskId: storableIdRef('taskId') })).handler(async ({ input }) => {
    const rows = await db
      .select()
      .from(taskProposals)
      .where(eq(taskProposals.taskId, input.taskId))
      .orderBy(desc(taskProposals.createdAt));
    return {
      items: rows.map((p) => ({
        id: p.id,
        kind: p.kind,
        payload: p.payload,
        status: p.status.toLowerCase(),
        decisionNote: p.decisionNote,
        createdAt: p.createdAt.toISOString(),
      })),
    };
  }),

  /** confirm an agent proposal (single writer executes: creates subtasks / reassigns) */
  confirmProposal: employeeProcedure
    .input(
      z.object({ proposalId: storableIdRef('proposalId'), note: storable('note', z.string().max(2000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const me = await selfIdOf(context);
      // runWorkflow maps service errors (the RUN LOCK refusal among them) to
      // BAD_REQUEST — a bare throw surfaced as an opaque 500 (r4)
      return await runWorkflow(() => confirmProposal(input.proposalId, me, input.note ?? ''));
    }),

  /** reject an agent proposal (note rides the next brief to prevent re-propose loops) */
  rejectProposal: employeeProcedure
    .input(
      z.object({ proposalId: storableIdRef('proposalId'), note: storable('note', z.string().max(2000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const me = await selfIdOf(context);
      return rejectProposal(input.proposalId, me, input.note ?? '');
    }),

  ask: employeeProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().min(1).max(4_000)) }))
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => askQuestion(input.taskId, selfId, input.body));
    }),

  /** a plain conversation note: thread-only, no state change */
  note: employeeProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().min(1).max(10_000)) }))
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      const outcome = await runWorkflow(
        () => addNote(input.taskId, selfId, input.body) as Promise<{ steered: boolean; dispatched?: true }>,
      );
      return { ok: true, ...(outcome as { steered: boolean; dispatched?: true }) };
    }),

  /** current holder forwards the question down the chain */
  forward: employeeProcedure
    .input(
      z.strictObject({
        taskId: storableIdRef('taskId'),
        toEmployeeId: storableIdRef('toEmployeeId'),
        body: storable('body', z.string().max(4_000)).optional(),
      }),
    )
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      // the forward target becomes a task_obligations.employee_id (uuid) and is
      // stored in the question_chain text[] — canonicalize so the chain's JS
      // comparisons and the uuid columns agree with Postgres
      const toEmployeeId = canonicalUuid(input.toEmployeeId, 'invalid employee id');
      return await runWorkflow(() => forwardQuestion(input.taskId, selfId, toEmployeeId, input.body ?? ''));
    }),

  /** anyone in the chain answers → assignee resumes */
  answer: employeeProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().min(1).max(10_000)) }))
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => answerQuestion(input.taskId, selfId, input.body));
    }),

  /** assignee submits the result for review (or done when no reviewers) */
  submit: employeeProcedure
    .input(
      z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().max(10_000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => submitResult(input.taskId, selfId, input.body ?? ''));
    }),

  /** reviewer approves (unanimous → done) — HUMAN-only verdict */
  approve: humanProcedure
    .input(
      z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().max(4_000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => approveReview(input.taskId, selfId, input.body ?? ''));
    }),

  /** reviewer requests changes → assignee back to work — HUMAN-only verdict */
  requestChanges: humanProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().min(1).max(10_000)) }))
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => requestChanges(input.taskId, selfId, input.body));
    }),

  /** reviewer's reject vote — unanimous reject (round end) cancels the task — HUMAN-only verdict */
  reject: humanProcedure
    .input(
      z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().max(4_000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      /* v8 ignore next -- protectedProcedure already rejects sessionless callers */
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => rejectReview(input.taskId, selfId, input.body ?? ''));
    }),

  /** REVIEW LAW: per-reviewer verdict checklist for the task page */
  reviews: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input }) => listReviews(input.taskId)),

  /** abandon = cancel: review rounds (reviewer/owner) and work states (owner or
   *  assignee, never over a live run — RUN LOCK) land the same terminal */
  abandon: employeeProcedure
    .input(
      z.strictObject({ taskId: storableIdRef('taskId'), body: storable('body', z.string().max(4_000)).optional() }),
    )
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => abandonTask(input.taskId, selfId, input.body ?? ''));
    }),

  /** activity feed for one task (live) */
  activityList: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input }) => activitySnapshot(input.taskId)),

  activity: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input, context }) =>
      liveGenerator(
        [CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_RESOURCE.TASKS],
        () => activitySnapshot(input.taskId),
        context,
      ),
    ),

  /** runs for a task (live) — streaming output tail from agent dispatches */
  runsList: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input }) => runsSnapshot(input.taskId)),

  /** on-demand full transcript (fold-open) — RUN-TRANSCRIPT LAW (#130 slice 2):
   * settled transcripts + every prompt never ride list snapshots */
  runTranscript: protectedProcedure
    .input(z.strictObject({ runId: storableIdRef('runId') }))
    .handler(async ({ input }) => {
      const row = await fetchRunTranscript(input.runId);
      if (!row) throw new ORPCError('NOT_FOUND', { message: 'run does not exist' });
      return row;
    }),

  /** on-demand description body (task page brief + editor modal prefill) —
   * SNAPSHOT-SLIMMING LAW (#130 slice 3): never rides list payloads */
  getDescription: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(async ({ input }) => {
      const row = await fetchTaskDescription(input.taskId);
      if (!row) throw new ORPCError('NOT_FOUND', { message: 'task does not exist' });
      return row;
    }),

  /** the unified conversation thread (snapshot) — base messages with their run/activity extension;
   * bounded envelope {items, hasMore} (THREAD BOUNDING LAW #175) */
  threadList: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input }) => listTaskThread(input.taskId)),

  /** on-demand previous thread page (older history) — THREAD BOUNDING LAW (#175):
   * cursor = the oldest held item's (createdAt,id) -> same {items, hasMore} envelope */
  threadOlderPage: protectedProcedure
    .input(
      z.strictObject({
        taskId: storableIdRef('taskId'),
        before: z.strictObject({
          createdAt: storable('createdAt', z.string().min(1)),
          // a cursor READ key: a padded value is an ordinary miss, never a 400
          id: storableIdRef('id'),
        }),
      }),
    )
    .handler(({ input }) => threadOlderPage(input.taskId, input.before)),

  thread: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input, context }) =>
      liveGenerator(
        [CHANGE_RESOURCE.TASK_ACTIVITY, CHANGE_RESOURCE.RUNS, CHANGE_RESOURCE.TASKS],
        () => listTaskThread(input.taskId),
        context,
      ),
    ),

  runs: protectedProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(({ input, context }) =>
      liveGenerator([CHANGE_RESOURCE.RUNS, CHANGE_RESOURCE.TASKS], () => runsSnapshot(input.taskId), context),
    ),

  /** manually dispatch a task to its AI assignee (the dispatcher also fires automatically) */
  dispatch: employeeProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(async ({ input, context }) => {
      const session = await (
        context as unknown as { getSession: () => Promise<{ user: { id: string } } | null> }
      ).getSession();
      const selfId = session?.user?.id ?? null;
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      // the manual path must not bypass the queue worker's eligibility rule
      await requireDispatchable(input.taskId);
      return await runWorkflow(async () => {
        const tandemUrl = env.TANDEM_PUBLIC_URL ?? 'http://localhost:3000';
        const handle = await dispatchTask(input.taskId, tandemUrl);
        return { runId: handle.runId };
      });
    }),

  /** STOP-RUN VERB (#229): settle the task's live run STOPPED — aborts the open
   * ACP turn over the runner's stream and releases the RUN LOCK; the task row is
   * untouched. Idempotent (a settled run returns ok). */
  stop: employeeProcedure
    .input(z.strictObject({ taskId: storableIdRef('taskId') }))
    .handler(async ({ input, context }) => {
      const selfId = await selfIdOf(context);
      if (!selfId) throw new ORPCError('UNAUTHORIZED', { message: 'no session' });
      return await runWorkflow(() => stopRunForTask(input.taskId, selfId));
    }),

  /** delete a task — blocked while a run is in flight; parents re-gate after */
  remove: employeeProcedure.input(z.strictObject({ id: storableId('id') })).handler(async ({ input }) => {
    const rows = await db.query.tasks.findMany({
      columns: { id: true, parentTaskId: true },
      where: { id: { eq: input.id } },
      orderBy: { createdAt: 'asc' },
    });
    if (rows.length === 0) throw new ORPCError('NOT_FOUND', { message: 'task not found' });
    const running = await db
      .select({ id: taskRunsTable.id })
      .from(taskRunsTable)
      .innerJoin(taskMessages, eq(taskMessages.id, taskRunsTable.messageId))
      .where(and(eq(taskMessages.taskId, input.id), eq(taskRunsTable.status, RUN_STATUS.RUNNING)));
    if (running.length > 0) throw new ORPCError('BAD_REQUEST', { message: 'cancel the running run first' });
    await db.delete(tasksTable).where(eq(tasksTable.id, input.id));
    // BYTES-WITH-TASK (#150): the rows are gone (attachments cascaded) — sweep the
    // per-task byte dir best-effort; the sweep never throws, the remove stays atomic
    await deleteTaskAttachmentBytes(input.id);
    // deleting a subtask can release the parent's auto-block
    const parentId = nonNull(rows[0]).parentTaskId;
    if (parentId) await refreshParentGating(parentId);
    await publishChange(CHANGE_RESOURCE.TASKS, CHANGE_ACTION.DELETE);
    return { ok: true };
  }),
});
