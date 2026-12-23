<script setup lang="ts">
// Self-contained tasks manager: server-paged/searched/filtered list
// (tasks.listPaged — q + statusId + inboxOfMe), the statuses/employees/projects
// display joins, the needs-my-decision inbox toggle (badge from tasks.inbox,
// list filtered server-side), status filter chips, the List/Board toggle with
// kanban board, the workflow drawer, the delete confirm and composition of the
// task editor + statuses manager.
import { useMutation, useQuery, useQueryClient, keepPreviousData } from '@tanstack/vue-query';
import { watchDebounced } from '@vueuse/core';
import { computed, ref, watch } from 'vue';
import type { LocationQueryRaw } from 'vue-router';

import { CATEGORY, CHANGE_RESOURCE, RUN_STATUS, toCategory } from '#shared/enums';
import { nonNull } from '#shared/utils/non-null';
import {
  cancelReady,
  composerHint,
  composerReady,
  dispatchReady,
  forwardReady,
  stopReady,
  submitReady,
  useWorkflowActions,
} from '~/composables/useWorkflowActions';
import { formatWhenShort } from '~/utils/format-when';
import { NONE_ID, errorMessage, saveFailed } from '~/utils/forms';
import type { EmployeeRow, TaskRow, TaskRunRow, ThreadPage, ThreadRow } from '~/utils/orpc-types';
import { scopeFromQuery, taskDetailLocation, taskListQueryFrom } from '~/utils/task-scope';
import { activityNotes, buildThread, parseRunEnvelope, threadTime, type ThreadNoteItem } from '~/utils/task-thread';
import {
  activityView,
  aiOptionLabel,
  categoryColor,
  categoryIcon,
  categoryText,
  composerPlaceholder,
  dotClass,
  employeeOptions,
  statusLabel,
  runStatus,
  waitingOnLabel,
  AGENT_RUN_VIEW,
} from '~/utils/ui-labels';

const { $orpc, $client } = useNuxtApp();

const page = ref(1);
const pageSize = ref(20);
const search = ref('');
const searchDebounced = ref('');
watchDebounced(
  search,
  (v) => {
    searchDebounced.value = v.trim();
    page.value = 1;
  },
  { debounce: 300, maxWait: 1000 },
);

// server-side filters: status chips + needs-my-decision (inbox) + the
// company-wide awaiting-decision queue — rows come pre-filtered from the API
const route = useRoute();
const router = useRouter();
const statusId = ref<string | null>(null);
// DECISION-VISIBILITY LAW (#350): the personal inbox filter is URL-backed —
// ?inbox=1 restores it on mount, every toggle writes/clears the param, and the
// task-detail back link carries it (taskListQueryFrom), same as the awaiting chip
const needsDecision = ref(route.query.inbox === '1');
// deep link: /tasks?awaiting=1 opens the company queue (#91); the toggle keeps
// the URL in sync so a filtered view survives a share/reload
const awaitingDecision = ref(route.query.awaiting === '1');
watch(needsDecision, (v) => {
  if ((route.query.inbox === '1') === v) return;
  void router.replace({ query: { ...route.query, inbox: v ? '1' : undefined } });
});
watch(awaitingDecision, (v) => {
  if ((route.query.awaiting === '1') === v) return;
  void router.replace({ query: { ...route.query, awaiting: v ? '1' : undefined } });
});
// URL → state, the other half of both toggles: a query-only navigation (e.g.
// clicking the Tasks sidebar link while already on /tasks) does NOT remount the
// page, so without this the ref would keep filtering while the URL says
// unfiltered — the URL is the source of truth for list state (TASK SCOPE LAW)
watch(
  () => route.query.inbox,
  (v) => {
    const on = v === '1';
    if (on !== needsDecision.value) needsDecision.value = on;
  },
);
watch(
  () => route.query.awaiting,
  (v) => {
    const on = v === '1';
    if (on !== awaitingDecision.value) awaitingDecision.value = on;
  },
);
// PROJECT SCOPE (#339, TASK SCOPE LAW): ONE optional project filter, URL-synced
// like the awaiting toggle so a scoped view survives share/reload. The URL is
// the source of truth on load and on back/forward; the ref change writes it back.
// The query parser lives in utils/task-scope so the task detail's back link
// normalizes the scope by the exact same rules (#341).
const projectScopeId = ref<string | null>(scopeFromQuery(route.query.project));
watch(projectScopeId, (v) => {
  if (scopeFromQuery(route.query.project) === v) return;
  void router.replace({ query: { ...route.query, project: v ?? undefined } });
});
watch(
  () => route.query.project,
  (v) => {
    const next = scopeFromQuery(v);
    if (next !== projectScopeId.value) projectScopeId.value = next;
  },
);
// ASSIGNEE SCOPE (#353, ASSIGNEE SCOPE LAW): ONE optional assignee filter,
// URL-synced by the exact project-scope contract — the URL is the source of
// truth on load and on back/forward, the select writes it back, and a param
// that normalizes to no scope (or to several values) is rewritten once on
// mount. An unknown id stays a scope: the server returns an empty page.
const assigneeScopeId = ref<string | null>(scopeFromQuery(route.query.assignee));
watch(assigneeScopeId, (v) => {
  if (scopeFromQuery(route.query.assignee) === v) return;
  void router.replace({ query: { ...route.query, assignee: v ?? undefined } });
});
watch(
  () => route.query.assignee,
  (v) => {
    const next = scopeFromQuery(v);
    if (next !== assigneeScopeId.value) assigneeScopeId.value = next;
  },
);
// the URL must describe the scopes the page applies: a param that normalizes to
// no scope, or to several values (blank siblings and untrimmed forms included),
// is rewritten once on mount to the resolved single scope (or dropped). ONE
// replace covers BOTH scopes — two independent normalizers spread the same
// stale route.query and the second clobbers the first's fix (#353 review r1).
// Client-only — SSR must never navigate during setup.
onMounted(() => {
  const canonicalScope = (raw: unknown, resolved: string | null): boolean => {
    if (raw === undefined) return true;
    const values = Array.isArray(raw) ? raw : [raw];
    const first = values[0];
    return (
      resolved !== null &&
      values.length === 1 &&
      typeof first === 'string' &&
      first === first.trim() &&
      scopeFromQuery(first) === resolved
    );
  };
  const next: LocationQueryRaw = { ...route.query };
  let changed = false;
  if (!canonicalScope(route.query.project, projectScopeId.value)) {
    next.project = projectScopeId.value ?? undefined;
    changed = true;
  }
  if (!canonicalScope(route.query.assignee, assigneeScopeId.value)) {
    next.assignee = assigneeScopeId.value ?? undefined;
    changed = true;
  }
  if (changed) void router.replace({ query: next });
});
// the list state a task detail must carry: its back link rebuilds this exact
// list, so opening a task inside a scope never drops the scope (#341/#353)
const detailQuery = computed(() =>
  taskListQueryFrom({
    project: projectScopeId.value,
    assignee: assigneeScopeId.value,
    awaiting: awaitingDecision.value ? '1' : undefined,
    inbox: needsDecision.value ? '1' : undefined,
  }),
);
watch([statusId, needsDecision, awaitingDecision, projectScopeId, assigneeScopeId], () => {
  page.value = 1;
});
function toggleStatusFilter(id: string) {
  statusId.value = statusId.value === id ? null : id;
}
/** any active server-side filter (search / status chip / inbox / awaiting / project / assignee) — drives the empty-state copy */
const listFiltered = computed(
  () =>
    !!searchDebounced.value ||
    statusId.value !== null ||
    needsDecision.value ||
    awaitingDecision.value ||
    projectScopeId.value !== null ||
    assigneeScopeId.value !== null,
);

/** one filter-relative empty-state sentence for a named scope: the project
 *  scope (#339) and the assignee scope (#353) share this ladder, so neither can
 *  claim more than the active filters prove — a search/status chip narrows the
 *  same scoped list, and the obligation sentence names it too. `who` carries the
 *  assignee clause (" for Ash" / " for you") and stays empty without a scope. */
function scopedEmptyCopy(projectName: string | null, who: string, narrowing: string, obligations: string[]): string {
  const scope = projectName !== null ? ` in ${projectName}${who}` : who;
  if (obligations.length > 0) {
    return `Nothing${scope} matches your ${obligations.join(' + ')} filter${obligations.length > 1 ? 's' : ''}${narrowing} right now.`;
  }
  if (searchDebounced.value)
    return `No tasks${scope} match this search${statusId.value !== null ? ' with this status' : ''}.`;
  if (statusId.value !== null) return `No tasks${scope} with this status — try another filter.`;
  return `No tasks${scope} yet.`;
}

/** empty-state copy names WHICH filter came up empty — 'no results' under the inbox toggle reads as a bug */
const emptyCopy = computed(() => {
  // the built-in empty state renders its own headline ('No tasks yet' / 'No
  // matches yet') — repeating a 'No …' sentence here printed it twice
  if (!listFiltered.value) return 'Create the first one for your humans or agents.';
  // ASSIGNEE SCOPE (#353): the empty sentence names the assignee in every
  // composed state; the viewer's own scope reads as 'you'
  const who = assigneeScopeName.value !== null ? ` for ${assigneeScopeName.value}` : '';
  const narrowing = `${searchDebounced.value ? ' and this search' : ''}${statusId.value !== null ? ' with this status' : ''}`;
  const obligations = [
    needsDecision.value ? 'decision' : null,
    awaitingDecision.value ? 'awaiting-decision' : null,
  ].filter((x): x is string => x !== null);
  if (projectScopeId.value !== null || assigneeScopeId.value !== null) {
    // the project scope names itself in EVERY composed state (#339 r1/r3); an
    // unresolvable id falls back to a neutral name, never a raw uuid
    const projectName =
      projectScopeId.value !== null ? (projectNameById.value.get(projectScopeId.value) ?? 'this project') : null;
    return scopedEmptyCopy(projectName, who, narrowing, obligations);
  }
  if (needsDecision.value) return 'Nothing is waiting on your decision right now.';
  if (awaitingDecision.value) return 'Nothing is waiting on a decision right now.';
  if (statusId.value !== null)
    return `Nothing in ${statusLabel(statusId.value, statusById.value)} — try another filter.`;
  return 'Try a different search.';
});
const emptyNoun = computed(() => (listFiltered.value ? 'matches' : 'tasks'));

const pagedQuery = useQuery(
  computed(() =>
    $orpc.tasks.listPaged.queryOptions({
      input: {
        page: page.value,
        pageSize: pageSize.value,
        q: searchDebounced.value || undefined,
        statusId: statusId.value ?? undefined,
        projectId: projectScopeId.value ?? undefined,
        assigneeId: assigneeScopeId.value ?? undefined,
        inboxOfMe: needsDecision.value,
        awaitingDecision: awaitingDecision.value,
      },
      queryKey: [
        CHANGE_RESOURCE.TASKS,
        'paged',
        page.value,
        pageSize.value,
        searchDebounced.value,
        statusId.value ?? 'all',
        projectScopeId.value ?? 'all-projects',
        assigneeScopeId.value ?? 'all-assignees',
        needsDecision.value,
        awaitingDecision.value,
      ],
      placeholderData: keepPreviousData,
    }),
  ),
);
const rows = computed<TaskRow[]>(() => pagedQuery.data.value?.data ?? []);
const total = computed(() => pagedQuery.data.value?.total ?? 0);
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));

// deleting the last row of a high page (or an emptied list) clamps back into
// range — keepPreviousData keeps the previous total while a page fetch lands,
// so a transient zero can only mean a genuinely empty result (page 1)
watch(total, (t) => {
  const maxPage = Math.max(1, Math.ceil(t / pageSize.value));
  if (page.value > maxPage) page.value = maxPage;
});

// display joins (small): status names/colors, employee names, project names
const statusesLive = useQuery($orpc.statuses.list.queryOptions({ queryKey: [CHANGE_RESOURCE.STATUSES] }));
const employeesLive = useQuery($orpc.employees.list.queryOptions({ queryKey: [CHANGE_RESOURCE.EMPLOYEES] }));
const projectsLive = useQuery($orpc.projects.list.queryOptions({ queryKey: [CHANGE_RESOURCE.PROJECTS] }));
const statuses = computed(() => unref(statusesLive.data) ?? []);
const statusById = computed(() => new Map(statuses.value.map((x) => [x.id, x])));
const employees = computed(() => (unref(employeesLive.data) ?? []) as EmployeeRow[]);
const assigneeNameById = computed(() => new Map(employees.value.map((e) => [e.id, e.name])));
const projectRows = computed(() => (unref(projectsLive.data) ?? []) as Array<{ id: string; name: string }>);
const projectNameById = computed(() => new Map(projectRows.value.map((p) => [p.id, p.name])));
// project-scope select (#339): 'All projects' clears the scope; a scope id the
// project list no longer knows (deleted project, stale URL) keeps an honest label
// instead of blanking the control
const projectScopeItems = computed(() => {
  const items = [
    { label: 'All projects', value: NONE_ID },
    ...projectRows.value.map((p) => ({ label: p.name, value: p.id })),
  ];
  if (projectScopeId.value !== null && !projectRows.value.some((p) => p.id === projectScopeId.value)) {
    items.splice(1, 0, { label: 'Unknown project', value: projectScopeId.value });
  }
  return items;
});
/** create-default (#339): only a scope the project list resolves can seed the
 *  editor — an unknown/deleted id would be submitted and rejected server-side */
const projectScopeDefault = computed<string | null>(() =>
  projectScopeId.value !== null && projectNameById.value.has(projectScopeId.value) ? projectScopeId.value : null,
);
/** the empty-state create entry makes sense only when the project scope is the
 *  ONLY active filter (a create lands in the scope, never in a search/status/
 *  obligation/assignee filter — the editor seeds the project only, so a create
 *  under an assignee scope would be filtered out of the very list it came from) —
 *  otherwise #210's toolbar entry is the create surface */
const scopeOnlyFilter = computed(
  () =>
    projectScopeId.value !== null &&
    assigneeScopeId.value === null &&
    !searchDebounced.value &&
    statusId.value === null &&
    !needsDecision.value &&
    !awaitingDecision.value,
);
const projectScopeValue = computed<string>({
  get: () => projectScopeId.value ?? NONE_ID,
  set: (v) => {
    projectScopeId.value = !v || v === NONE_ID ? null : v;
  },
});

// ASSIGNEE SCOPE (#353): the filter bar's assignee select — "Anyone" clears the
// scope, "My tasks" is the session's own id (no special URL token), the roster
// renders through the shared label contract, and an id the roster cannot
// resolve (stale URL / removed employee) keeps an honest label so it stays
// clearable. The viewer's own scope names itself 'you' in the empty-state copy.
const assigneeScopeName = computed<string | null>(() => {
  if (assigneeScopeId.value === null) return null;
  if (assigneeScopeId.value === session.value?.user.id) return 'you';
  return assigneeNameById.value.get(assigneeScopeId.value) ?? 'this assignee';
});
const assigneeScopeItems = computed(() => {
  const self = session.value?.user.id ?? null;
  const items: Array<{ label: string; value: string }> = [{ label: 'Anyone', value: NONE_ID }];
  if (self) items.push({ label: 'My tasks', value: self });
  for (const e of employees.value) {
    if (e.id !== self) items.push({ label: aiOptionLabel(e.name, e.kind), value: e.id });
  }
  if (assigneeScopeId.value !== null && !items.some((i) => i.value === assigneeScopeId.value)) {
    items.splice(self ? 2 : 1, 0, { label: 'Unknown employee', value: assigneeScopeId.value });
  }
  return items;
});
const assigneeScopeValue = computed<string>({
  get: () => assigneeScopeId.value ?? NONE_ID,
  set: (v) => {
    assigneeScopeId.value = !v || v === NONE_ID ? null : v;
  },
});

// ---- "needs my decision" inbox: this query drives the COUNT/badge only; the
// list itself is filtered server-side via the inboxOfMe input ----
const inboxQuery = useQuery($orpc.tasks.inbox.queryOptions({ queryKey: [CHANGE_RESOURCE.TASKS, 'inbox'] }));
// ---- company queue count (#91): same listPaged total the overview card uses ----
const awaitingCountQuery = useQuery(
  $orpc.tasks.listPaged.queryOptions({
    input: { page: 1, pageSize: 1, awaitingDecision: true },
    queryKey: [CHANGE_RESOURCE.TASKS, 'count', 'awaiting'],
  }),
);
const awaitingCount = computed(() => unref(awaitingCountQuery.data)?.total ?? 0);
type InboxItem = {
  taskId: string;
  role: string;
  title: string;
  status: string;
};
const inboxItems = computed<InboxItem[]>(
  () => (unref(inboxQuery.data) as { items?: InboxItem[] } | undefined)?.items ?? [],
);
const inboxCount = computed(() => inboxItems.value.length);

const statusOptions = computed(() => statuses.value.map((x) => ({ label: x.name, value: x.id })));
// inline assignee options (#333): same label contract as the task editor —
// "Name (AI)" marks agent employees, a leading Unassigned clears the field
const assigneeOptions = computed(() => employeeOptions(employees.value, { noneLabel: 'Unassigned' }));
/** per-row options: the employees query can trail (or fail behind) the paged row —
 *  splice the row's own assignee in by name so the control never prints a raw id */
function assigneeOptionsFor(row: TaskRow) {
  if (row.assigneeId && row.assigneeName && !assigneeOptions.value.some((o) => o.value === row.assigneeId)) {
    return [
      ...assigneeOptions.value,
      { label: aiOptionLabel(row.assigneeName, row.assigneeKind), value: row.assigneeId },
    ];
  }
  return assigneeOptions.value;
}

// one shared category→color mapping (ui-labels) — statuses agree with the detail page

// solid-dot color for the borderless status selects (list row + mobile card):
// the shared category→color mapping, rendered as a filled dot instead of a badge
function statusDot(s: string) {
  return dotClass(categoryColor(statusById.value.get(s)?.category));
}

/** "Waiting on …" badge text for one row (#91) — null hides the badge */
function waitingForRow(row: TaskRow) {
  return waitingOnLabel(row, statusById.value.get(row.status)?.category);
}

// ---- mutations (list rows) ----
const queryClient = useQueryClient();
const setStatusMutation = useMutation($orpc.tasks.setStatus.mutationOptions());
const updateMutation = useMutation($orpc.tasks.update.mutationOptions());
const removeMutation = useMutation($orpc.tasks.remove.mutationOptions());
const assignMutation = useMutation($orpc.statuses.assign.mutationOptions());

const busy = ref(false);
const message = ref('');
const messageOk = ref(false); // message tone: only auto-assign success renders green

// optimistic row status (same contract as the detail page's selects): the chosen
// value shows at once, and is dropped the moment the live row catches up
const pendingStatus = ref(new Map<string, string>());
function rowStatus(row: TaskRow): string {
  return pendingStatus.value.get(row.id) ?? row.status;
}
/** optimistic row assignee (#333): the pick shows at once and retires on the
 *  first list fetch that lands AFTER the write settles — never on value
 *  equality alone, or another writer's reassignment would stay hidden behind
 *  this overlay until reload. settledAt is null while the mutation is in flight
 *  (an SSE refetch in that window must not drop the pick). */
type PendingAssign = { value: string | null; settledAt: number | null };
const pendingAssignee = ref(new Map<string, PendingAssign>());
function rowAssigneeId(row: TaskRow): string | null {
  const pending = pendingAssignee.value.get(row.id);
  return pending ? pending.value : row.assigneeId;
}
/** RUN LOCK on the list/board (#264): the paged row carries the server's live-run
 *  bit — the same lock the detail page honors, so no move can end in the error */
function rowLocked(row: TaskRow): boolean {
  return !!row.runLocked;
}
const LOCK_HINT = 'Status is locked while the agent runs.';
const ASSIGN_LOCK_HINT = 'Assignee is locked while the agent runs.';
watch(rows, (list) => {
  for (const r of list) {
    if (pendingStatus.value.get(r.id) === r.status) pendingStatus.value.delete(r.id);
    const assign = pendingAssignee.value.get(r.id);
    if (assign && assign.settledAt !== null) pendingAssignee.value.delete(r.id);
  }
});

async function setStatus(row: TaskRow, status: string) {
  if (rowStatus(row) === status || busy.value) return;
  // manual status is FREE (owner ruling 2026-10-27): every status is reachable from
  // every surface — the server is the only gate. busy gates selects + drops so a
  // second move can't race the first one's refetch. A run-locked row refuses the
  // doomed call outright (#264) — the UI never ends in the lock error.
  if (rowLocked(row)) {
    message.value = LOCK_HINT;
    messageOk.value = false;
    return;
  }
  message.value = '';
  messageOk.value = false;
  busy.value = true;
  pendingStatus.value.set(row.id, status);
  try {
    await setStatusMutation.mutateAsync({ id: row.id, status });
    // SSE-down backstop: the list must refetch even without the change bus
    await queryClient.invalidateQueries({ queryKey: [CHANGE_RESOURCE.TASKS] });
  } catch (e) {
    pendingStatus.value.delete(row.id);
    message.value = saveFailed(e, 'status', 'save');
  } finally {
    busy.value = false;
  }
}

/** assign from the list surface (#333): the desktop cell and every card kebab
 *  share this ONE action. Same rails as setStatus — busy gate (no racing picks),
 *  run lock refused before the call, optimistic value, SSE-down refetch backstop. */
async function assignTo(row: TaskRow, employeeId: string | null | undefined) {
  // a control without a bound value can emit undefined — never store it as null
  if (employeeId === undefined) return;
  const next = employeeId === NONE_ID ? null : employeeId;
  if ((rowAssigneeId(row) ?? null) === next || busy.value) return;
  if (rowLocked(row)) {
    message.value = ASSIGN_LOCK_HINT;
    messageOk.value = false;
    return;
  }
  message.value = '';
  messageOk.value = false;
  busy.value = true;
  pendingAssignee.value.set(row.id, { value: next, settledAt: null });
  try {
    await updateMutation.mutateAsync({ id: row.id, assigneeId: next });
    const settled = pendingAssignee.value.get(row.id);
    if (settled) settled.settledAt = Date.now();
    message.value = next ? `Assigned to ${assigneeNameById.value.get(next) ?? 'employee'}` : 'Assignee cleared';
    messageOk.value = true;
    // SSE-down backstop: the list must refetch even without the change bus.
    // Retire the overlay ONLY when a refetch actually landed — a failed refetch
    // keeps the stale row, and dropping the overlay then would show a success
    // banner over a reverted control; the rows watch retires it on the next
    // good fetch instead.
    await queryClient.invalidateQueries({ queryKey: [CHANGE_RESOURCE.TASKS] });
    if (!pagedQuery.isError.value) pendingAssignee.value.delete(row.id);
  } catch (e) {
    // drop the optimistic pick so the control snaps back to the stored row
    pendingAssignee.value.delete(row.id);
    message.value = saveFailed(e, 'assignee', 'save');
  } finally {
    busy.value = false;
  }
}

async function autoAssign(row: TaskRow) {
  if (busy.value) return;
  message.value = '';
  messageOk.value = false;
  busy.value = true;
  try {
    const res = await assignMutation.mutateAsync({ taskId: row.id });
    if (res.assigned) {
      // the score is a routing detail, not something the owner can act on
      message.value = `Assigned to ${assigneeNameById.value.get(res.employeeId) ?? 'employee'}`;
      messageOk.value = true;
    } else {
      message.value = 'No confident match — nobody was auto-assigned';
    }
    // SSE-down backstop: the list must refetch even without the change bus
    await queryClient.invalidateQueries({ queryKey: [CHANGE_RESOURCE.TASKS] });
  } catch (e) {
    message.value = saveFailed(e, 'assignment', 'save');
  } finally {
    busy.value = false;
  }
}

const pendingDelete = ref<TaskRow | null>(null);
const deleteError = ref('');
/** arming the confirm always starts with a clean error slot — a failure from the
 *  previous task must not read as this one's */
function openDelete(row: TaskRow) {
  deleteError.value = '';
  pendingDelete.value = row;
}
const deleteOpen = computed({
  get: () => pendingDelete.value !== null,
  set: (v: boolean) => {
    if (!v) pendingDelete.value = null;
  },
});

async function remove() {
  if (!pendingDelete.value || busy.value) return;
  busy.value = true;
  deleteError.value = '';
  try {
    await removeMutation.mutateAsync({ id: pendingDelete.value.id });
    pendingDelete.value = null;
    // SSE-down backstop: the list must refetch even without the change bus
    await queryClient.invalidateQueries({ queryKey: [CHANGE_RESOURCE.TASKS] });
  } catch (e) {
    deleteError.value = saveFailed(e, 'task', 'delete');
  } finally {
    busy.value = false;
  }
}

// ---- composed controls ----
const editorOpen = ref(false);
const editingTask = ref<TaskRow | null>(null);
function openEditor(row?: TaskRow) {
  editingTask.value = row ?? null;
  editorOpen.value = true;
}
// RUN LOCK freshness (#264 r3): the modal's lock reads props.task.runLocked —
// keep the bit live from the paged rows so a run STARTING mid-edit disables the
// assignee/status fields instead of ending in the server's lock error. The
// modal's form populates on open only (watch on `open`), so the fresh object
// never clobbers in-progress typing.
const editingTaskLive = computed(() =>
  editingTask.value ? (rows.value.find((t) => t.id === editingTask.value?.id) ?? null) : null,
);
const editingTaskWithLock = computed<TaskRow | null>(() => {
  if (!editingTask.value) return null;
  const live = editingTaskLive.value;
  return live ? { ...editingTask.value, runLocked: live.runLocked } : editingTask.value;
});
const statusManagerOpen = ref(false);

function onSaved() {
  // SSE invalidates on the change event too; this keeps non-SSE contexts fresh
  void queryClient.invalidateQueries({ queryKey: [CHANGE_RESOURCE.TASKS] });
}

// ---- workflow drawer ----
const workflowOpen = ref(false);
// the drawer holds the task ID, not a frozen row copy: the displayed task
// re-resolves from the live paged list on every TASKS invalidation so a verdict
// or submit immediately reflects (status change, reviewer state, …). The last
// fresh row is kept as fallback for when the row leaves the current page/filter.
const workflowTaskId = ref<string | null>(null);
const workflowTaskFallback = ref<TaskRow | null>(null);
const workflowTaskLive = computed(() => rows.value.find((t) => t.id === workflowTaskId.value) ?? null);
// the fallback row freezes at open time; when the drawer's task leaves the current
// page/filter (a verdict moved it), the by-id read is the truthful source —
// otherwise the drawer would show yesterday's status forever (BY-ID READ LAW:
// one row, never the whole-list snapshot)
const workflowSnapshotQuery = useQuery(
  computed(() => ({
    ...$orpc.tasks.get.queryOptions({
      input: { taskId: workflowTaskId.value ?? '' },
      queryKey: [CHANGE_RESOURCE.TASKS, workflowTaskId.value ?? ''],
    }),
    enabled: workflowOpen.value && !!workflowTaskId.value && !workflowTaskLive.value,
  })),
);
const workflowTaskSnapshot = computed<TaskRow | null>(() => {
  const row = (unref(workflowSnapshotQuery.data) ?? null) as TaskRowFull | null;
  return row && row.id === workflowTaskId.value ? row : null;
});
const workflowTask = computed<TaskRow | null>(
  () => workflowTaskLive.value ?? workflowTaskSnapshot.value ?? workflowTaskFallback.value,
);
watch(workflowTaskLive, (t) => {
  if (t) workflowTaskFallback.value = t;
});
// gone from the snapshot too = deleted elsewhere: close instead of showing a ghost
watch([workflowTaskLive, workflowTaskSnapshot, () => workflowSnapshotQuery.isFetched.value], () => {
  if (
    workflowSnapshotQuery.isFetched.value &&
    workflowOpen.value &&
    !workflowTaskLive.value &&
    !workflowTaskSnapshot.value
  ) {
    workflowOpen.value = false;
    workflowTaskId.value = null;
  }
});
// the workflow ladder (copy + invalidation) is shared with the task page
const {
  workflowNote,
  workflowBusy,
  workflowMessage,
  workflowOk,
  verdictSeq,
  verdictFailed,
  wfAction,
  sendNote,
  resetWorkflow,
} = useWorkflowActions(() => workflowTask.value?.id ?? null);
// the workflow gate keys off the status CATEGORY (not seeded uuids) via the
// shared server-truth helpers below — submit/cancel render ONLY where the
// server accepts them (#177)
const workflowStatusCategory = computed(() =>
  toCategory(workflowTask.value ? statusById.value.get(workflowTask.value.status)?.category : null),
);
// the SAME gates as the task-page verbs (submit = viewer is the human assignee
// in a working-category status; cancel = owner or assignee in a work state with
// NO live run, fed below from the drawer's own run feed) — the drawer renders
// no verb the server would refuse (#177, #223)
const drawerCanSubmit = computed(
  () =>
    canWork.value &&
    submitReady({
      category: workflowStatusCategory.value,
      assigneeId: workflowTask.value?.assigneeId,
      assigneeKind: workflowTask.value?.assigneeKind,
      userId: session.value?.user.id,
    }),
);

/** drawer composer: send is the answer verb while the task waits for one; a null
 *  category (statuses loading/failed) disables send instead of defaulting to note */
const drawerSendReady = computed(() => composerReady(workflowStatusCategory.value, workflowNote.value));
function sendDrawerNote() {
  if (!drawerSendReady.value) return;
  void sendNote(workflowStatusCategory.value === CATEGORY.WAITING_ANSWER);
}
const forwardTo = ref(NONE_ID);
/** forward picker options — the current question holder can't forward to themselves;
 *  hoisted so the template stays markup (an inline array rebuilt every render) */
const forwardItems = computed(() =>
  employeeOptions(employees.value, { noneLabel: 'Not forwarded', excludeId: workflowTask.value?.questionHolderId }),
);
/** cancel is terminal — the drawer arms a confirm block instead of firing at once */
const cancelArmed = ref(false);
async function confirmCancel() {
  if (await wfAction('abandon')) cancelArmed.value = false;
}

// ---- drawer data: conventional GETs + change-event invalidation (SSE law) ----
// runs/activity load as plain GETs once the drawer opens; the app-wide changes
// subscription refetches them while it stays open — no polling, no per-drawer
// SSE streams. Gated with `enabled`, NOT skipToken: bundlers can duplicate the
// skipToken symbol across chunks (oRPC vs vue-query), which silently defeats
// oRPC's own skip detection and the query fires with a serialized-away input.
const drawerTaskId = computed(() => (workflowOpen.value && workflowTask.value ? workflowTask.value.id : ''));
const drawerRunsQuery = useQuery(
  computed(() =>
    $orpc.tasks.runsList.queryOptions({
      input: { taskId: drawerTaskId.value },
      queryKey: [CHANGE_RESOURCE.RUNS, drawerTaskId.value],
      enabled: !!drawerTaskId.value,
    }),
  ),
);
const runFeed = computed<TaskRunRow[]>(() => (unref(drawerRunsQuery.data) ?? []) as TaskRunRow[]);
// dispatch render parity (#209): the drawer's 'Dispatch now' obeys the SAME
// server-truth gate as the task page — AI assignee, ready category, NO live run
// — with the live-run bit read from the drawer's own run feed. An unsettled
// feed (loading or failed) means unknown run state: the verb renders nothing
// rather than a guaranteed-refusal click.
const drawerAgentRunning = computed(() => runFeed.value.some((r) => r.status === RUN_STATUS.RUNNING));
// cancel render parity (#223): the same server-truth gate as the page — owner or
// assignee in a work state AND no live run — with the live-run bit read from the
// drawer's own feed. An unsettled feed (pending or failed) is unknown run state,
// never idle: an armed confirm must not promise a cancel the server refuses.
const drawerCanCancel = computed(
  () =>
    canWork.value &&
    !drawerRunsQuery.isPending.value &&
    !drawerRunsQuery.isError.value &&
    cancelReady({
      category: workflowStatusCategory.value,
      assigneeId: workflowTask.value?.assigneeId,
      ownerId: workflowTask.value?.ownerId,
      userId: session.value?.user.id,
      running: drawerAgentRunning.value,
    }),
);
const drawerCanDispatch = computed(
  () =>
    canWork.value &&
    !drawerRunsQuery.isPending.value &&
    !drawerRunsQuery.isError.value &&
    dispatchReady({
      category: workflowStatusCategory.value,
      assigneeKind: workflowTask.value?.assigneeKind,
      running: drawerAgentRunning.value,
    }),
);
// STOP-RUN VERB (#229): drawer render-parity — the same gate as the task page's
// stop verb, read from the drawer's OWN run feed; an unsettled feed is unknown
// run state and renders nothing rather than a dead click
const drawerCanStop = computed(
  () =>
    canWork.value &&
    !drawerRunsQuery.isPending.value &&
    !drawerRunsQuery.isError.value &&
    stopReady({ running: drawerAgentRunning.value }),
);
/** COMPOSER HINT LAW (#265): the drawer renders the same send hint as the task
 *  page, mirroring the note verb's server rule — dispatch wording wherever the
 *  send would start an agent turn, steering on a live run, thread-only
 *  otherwise. An unsettled feed is UNKNOWN run state (the same convention the
 *  drawer's verb gates render by): the hint promises nothing (#265 r1). */
const drawerComposerHint = computed(() =>
  composerHint({
    category: workflowStatusCategory.value,
    assigneeKind: workflowTask.value?.assigneeKind,
    running: !drawerRunsQuery.isPending.value && !drawerRunsQuery.isError.value ? drawerAgentRunning.value : null,
    // the answer verb's actor is the question's current holder (r4)
    viewerCanAnswer: workflowTask.value?.questionHolderId
      ? workflowTask.value.questionHolderId === session.value?.user.id
      : undefined,
    // a pending dispatch backoff defers the run — never promise it (r4)
    backoffPending: retryInMin.value > 0,
  }),
);
// the drawer timeline reads the SAME source as the task page (threadList, which
// already drops STATUS bookkeeping rows) through the same buildThread merge —
// the old raw activity feed showed a different, noisier timeline than the thread
const drawerThreadQuery = useQuery(
  computed(() =>
    $orpc.tasks.threadList.queryOptions({
      input: { taskId: drawerTaskId.value },
      queryKey: [CHANGE_RESOURCE.TASK_ACTIVITY, drawerTaskId.value, 'thread'],
      enabled: !!drawerTaskId.value,
    }),
  ),
);
const drawerOlderRows = ref<ThreadRow[]>([]);
const drawerOlderHasMore = ref<boolean | null>(null); // null: never paginated — the newest page decides
const drawerThreadRows = computed<ThreadRow[]>(() => {
  // THREAD BOUNDING LAW (#175): same bounded envelope as the task page — the
  // newest page rides the GET, older pages accumulate on demand below it; SSE
  // refetches replace only the newest page (id-dedupe absorbs boundary overlap)
  const newest = (unref(drawerThreadQuery.data) ?? null) as ThreadPage | null;
  const items = newest?.items ?? [];
  if (!drawerOlderRows.value.length) return items;
  const seen = new Set<string>();
  const merged: ThreadRow[] = [];
  for (const r of [...drawerOlderRows.value, ...items]) {
    if (!seen.has(r.id)) merged.push(r);
    seen.add(r.id);
  }
  return merged;
});
const drawerHasMore = computed(
  () => drawerOlderHasMore.value ?? (unref(drawerThreadQuery.data) as ThreadPage | null)?.hasMore ?? false,
);
const drawerOlderLoading = ref(false);
const drawerOlderFailed = ref(false);
// a drawer opened for another task starts at the newest page — held older pages
// must never leak across tasks (this component is not remounted per task)
watch(drawerTaskId, () => {
  drawerOlderRows.value = [];
  drawerOlderHasMore.value = null;
  drawerOlderFailed.value = false;
});
/** one-shot previous page ($client imperative GET — queryOptions stay on $orpc);
 * cursor = the OLDEST held row's (createdAt,id), same contract as the task page */
async function loadDrawerOlderPage() {
  const oldest = drawerThreadRows.value[0];
  if (!oldest || drawerOlderLoading.value || !drawerHasMore.value) return;
  drawerOlderLoading.value = true;
  drawerOlderFailed.value = false;
  try {
    const page = await $client.tasks.threadOlderPage({
      taskId: drawerTaskId.value,
      before: { createdAt: oldest.createdAt, id: oldest.id },
    });
    drawerOlderRows.value = [...page.items, ...drawerOlderRows.value];
    drawerOlderHasMore.value = page.hasMore;
  } catch {
    drawerOlderFailed.value = true; // the pager button stays — it is the retry
  } finally {
    drawerOlderLoading.value = false;
  }
}
// runs render in their own card above, so the feed keeps notes only
const workflowFeed = computed<ThreadNoteItem[]>(() =>
  buildThread({
    runs: [],
    activity: activityNotes(drawerThreadRows.value),
  }).filter((i): i is ThreadNoteItem => i.kind === 'note'),
);
/** one view lookup per activity row — label and glyph always agree */
const activityViewById = computed(() => new Map(workflowFeed.value.map((a) => [a.id, activityView(a.noteKind)])));

/** RUN-TRANSCRIPT LAW (#130 slice 2): settled runs' transcript text is fetched
 * on demand once per run (cached for the drawer's lifetime) — the live run's
 * output rides the snapshot; drawer cards keep the always-visible transcript */
const drawerTranscripts = ref(new Map<string, { output: string; prompt: string | null }>());
const drawerTranscriptInFlight = new Set<string>();
async function ensureDrawerTranscript(runId: string) {
  if (drawerTranscripts.value.has(runId) || drawerTranscriptInFlight.has(runId)) return;
  drawerTranscriptInFlight.add(runId);
  try {
    // one-shot imperative GET — $orpc is the TanStack utils surface (queryOptions
    // only); raw procedure calls ride $client (same client useChangeEvents uses)
    const row = await $client.tasks.runTranscript({ runId });
    drawerTranscripts.value = new Map(drawerTranscripts.value).set(runId, {
      output: row.output,
      prompt: row.prompt,
    });
  } catch {
    // unknown/gone run: leave uncached — the card simply renders no transcript
  } finally {
    drawerTranscriptInFlight.delete(runId);
  }
}
// pull transcripts for every run the drawer shows without live output (once —
// the in-flight guard + cache keep SSE refetches from re-downloading them)
watch(runFeed, (rows) => {
  for (const r of rows) {
    if (r.output == null && r.hasOutput) void ensureDrawerTranscript(r.id);
  }
});

/** a run's transcript text — live stream, else the fetched transcript; rendered
 * as the thread shows it: the envelope's text, else raw */
function runText(r: TaskRunRow): string {
  const output = r.output ?? drawerTranscripts.value.get(r.id)?.output ?? '';
  return parseRunEnvelope(output)?.text ?? output;
}

// run rows read as sentences — 'Run failed (exit code 1)', never bare status jargon.
// Status normalization + dot + words come from the SHARED ui-labels vocabulary.
function runLabel(r: { status: string; exitCode: number | null }) {
  const s = runStatus(r.status);
  return s === 'failed' && r.exitCode ? `Run failed (exit code ${r.exitCode})` : AGENT_RUN_VIEW[s].run;
}
function runDot(r: { status: string }) {
  return AGENT_RUN_VIEW[runStatus(r.status)].dot;
}

const retryInMin = computed(() => {
  const t = workflowTask.value;
  if (!t?.dispatchAfter) return 0;
  const ms = new Date(t.dispatchAfter).getTime() - Date.now();
  return ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : 0;
});

function openWorkflow(row: TaskRow) {
  workflowTaskId.value = row.id;
  workflowTaskFallback.value = row;
  // a note/verdict for the previously open task must not leak into this one
  resetWorkflow();
  cancelArmed.value = false;
  // reset the forward picker too — a stale pre-armed selection would fire the
  // next Forward at whoever was picked for a previous task
  forwardTo.value = NONE_ID;
  workflowOpen.value = true;
}

// review verdicts are an explicit-reviewer surface — gate on ids, never names:
// a name is display data and two employees can share one
const session = useAppSession();
// statuses save/remove are admin-tier (SPEC "Roles & access" — UI tier
// visibility): the Statuses manager renders its toolbar to admins only
const isAdmin = useIsAdmin();
// tasks/projects writes are employee-tier (#300): every write verb on the
// list, board and drawer hides below the employee tier — a VIEWER session
// reads the surfaces, never edits them
const canWork = useCanWork();
const drawerCanReview = computed(
  () => canWork.value && !!session.value && !!workflowTask.value?.reviewers.includes(session.value.user.id),
);
/** forward renders ONLY where the server accepts it (SPEC): the task is
 *  waiting-answer AND the viewer is the pending answer obligation's holder —
 *  never while the task is merely working (the server rejects that, #92). */
const canForward = computed(
  () =>
    canWork.value &&
    forwardReady({
      category: workflowStatusCategory.value,
      holderId: workflowTask.value?.questionHolderId,
      userId: session.value?.user.id,
    }),
);

// ---- board (kanban) view ----
// Persisted client-side only (localStorage via VueUse) — deliberately NOT a DB setting.
const view = useLocalStorage<'list' | 'board'>('tasks:view', 'list');
const draggingId = ref<string | null>(null);
const dropTarget = ref<string | null>(null);
const boardColumns = computed(() => statuses.value);

// board card kebab menu items — the actions hide behind one menu instead of an
// always-on icon row (accent rationing: delete is a menu item, not a red button)
// kebab menu items are phone-first tap targets (MOBILE-FIRST law: ≥44px) —
// the menu is the ONLY action surface on mobile cards
const BOARD_MENU_ITEM =
  'flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs text-muted transition-colors hover:bg-elevated hover:text-highlighted';

// manual status is FREE on every surface (owner ruling) — any column is a legal drop

function tasksByStatus(status: string) {
  return rows.value.filter((t) => rowStatus(t) === status);
}

function onDragStart(e: DragEvent, id: string) {
  // RUN LOCK (#264): a locked card is not draggable (draggable=false) — this
  // guard keeps a stale bit or a programmatic drag from firing the doomed move
  const row = rows.value.find((t) => t.id === id);
  if (row && rowLocked(row)) return;
  draggingId.value = id;
  if (!e.dataTransfer) return;
  // the payload IS the task id — the drop handler reads it back instead of
  // trusting a ref that a second drag (or another window) could have moved
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', id);
}

function onDrop(status: string, e: DragEvent) {
  if (busy.value) return;
  const id = e.dataTransfer?.getData('text/plain') || draggingId.value;
  draggingId.value = null;
  dropTarget.value = null;
  const row = rows.value.find((t) => t.id === id);
  if (!row || rowStatus(row) === status) return;
  void setStatus(row, status);
}

const tableColumns = [
  { accessorKey: 'title', header: 'Task' },
  { accessorKey: 'assigneeName', header: 'Assignee' },
  { accessorKey: 'status', header: 'Status' },
  { accessorKey: 'updatedAt', header: 'Updated' },
  { id: 'actions', header: 'Actions', meta: { class: { th: 'sr-only' } } },
];

onServerPrefetch(() =>
  Promise.all([
    pagedQuery.suspense(),
    statusesLive.suspense(),
    employeesLive.suspense(),
    projectsLive.suspense(),
    inboxQuery.suspense(),
  ]),
);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <!-- ONE toolbar row: search left, every action right, same baseline.
         The search box is pointless over an empty, unfiltered list — hide it there. -->
    <div class="flex flex-wrap items-center gap-2">
      <UInput
        v-if="total > 0 || !!search || listFiltered"
        v-model="search"
        icon="i-lucide-search"
        placeholder="Search tasks…"
        size="sm"
        class="w-full sm:max-w-xs"
        aria-label="Search tasks"
      />
      <!-- #99: the List/Board toggle is pinned OUTSIDE the right-aligned action
           scroller — inside it, the overflow group pushed the toggle out of the
           visible row at 390×844 and board view had no touch entry point.
           44px tap targets at phone widths (MOBILE-FIRST law), compact from sm. -->
      <div
        class="border-default bg-default inline-flex overflow-hidden rounded-md border"
        role="group"
        aria-label="View"
      >
        <button
          type="button"
          class="h-11 px-3 py-1.5 text-sm font-medium transition-colors sm:h-8"
          :class="
            view === 'list' ? 'bg-elevated text-highlighted' : 'text-muted hover:bg-elevated hover:text-highlighted'
          "
          aria-label="List view"
          :aria-pressed="view === 'list'"
          @click="view = 'list'"
        >
          List
        </button>
        <button
          type="button"
          class="border-default h-11 border-l px-3 py-1.5 text-sm font-medium transition-colors sm:h-8"
          :class="
            view === 'board' ? 'bg-elevated text-highlighted' : 'text-muted hover:bg-elevated hover:text-highlighted'
          "
          aria-label="Board view"
          :aria-pressed="view === 'board'"
          @click="view = 'board'"
        >
          Board
        </button>
      </div>
      <!-- #103: the action scroller gets the same right-edge affordance as the
           status strip below — a trailing control clipped by the edge reads as
           scrollable (fade + peek padding), never as broken. pr-16 lets the
           last control scroll fully clear of the fade. -->
      <div class="relative ms-auto flex min-w-0 items-center">
        <div
          class="flex [scrollbar-width:thin] items-center gap-2 overflow-x-auto [mask-image:linear-gradient(to_right,black_calc(100%-1.5rem),transparent)] pr-16"
        >
          <UButton
            color="neutral"
            :variant="needsDecision ? 'solid' : 'outline'"
            size="sm"
            class="h-11 sm:h-8"
            aria-label="Needs my decision"
            :aria-pressed="needsDecision"
            data-testid="needs-decision-toggle"
            @click="needsDecision = !needsDecision"
          >
            <span class="inline-flex items-center gap-1.5">
              <UIcon name="i-lucide-inbox" class="size-4" />
              <!-- mobile shows the short label — the full words wrap to 3 lines at 390px -->
              <span class="whitespace-nowrap sm:hidden">Decisions</span>
              <span class="hidden whitespace-nowrap sm:inline">Needs my decision</span>
              <span
                v-if="inboxQuery.isPending.value"
                class="bg-accented text-muted inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4 font-semibold"
                data-testid="inbox-count-pending"
                aria-label="Loading the decision count"
                >…</span
              >
              <span
                v-else-if="inboxQuery.isError.value"
                class="bg-error/15 text-error inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4 font-semibold"
                data-testid="inbox-count-error"
                title="Couldn't load the decision count — reopen the page to retry"
                aria-label="Decision count unavailable"
                >!</span
              >
              <span
                v-else-if="inboxCount > 0"
                class="bg-accented text-default inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4 font-semibold"
                data-testid="inbox-count"
                >{{ inboxCount }}</span
              >
            </span>
          </UButton>
          <UButton
            color="neutral"
            :variant="awaitingDecision ? 'solid' : 'outline'"
            size="sm"
            class="h-11 sm:h-8"
            aria-label="Awaiting decision"
            :aria-pressed="awaitingDecision"
            data-testid="awaiting-decision-toggle"
            @click="awaitingDecision = !awaitingDecision"
          >
            <span class="inline-flex items-center gap-1.5">
              <UIcon name="i-lucide-hourglass" class="size-4" />
              <!-- mobile shows the short label — the full words wrap at 390px -->
              <span class="whitespace-nowrap sm:hidden">Awaiting</span>
              <span class="hidden whitespace-nowrap sm:inline">Awaiting decision</span>
              <span
                v-if="awaitingCount > 0"
                class="bg-accented text-default inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4 font-semibold"
                data-testid="awaiting-count"
                >{{ awaitingCount }}</span
              >
            </span>
          </UButton>
          <UButton
            icon="i-lucide-settings-2"
            label="Statuses"
            color="neutral"
            variant="outline"
            size="sm"
            class="h-11 sm:h-8"
            @click="statusManagerOpen = true"
          />
          <!-- #210 CREATE-AFFORDANCE LAW: the create entry renders on EVERY
               view state — List and Board, empty, filtered or not — so
               deleting the last task never leaves the surface without a
               one-step create entry (the List empty-state CTA coexists).
               #300: employee-tier write — hidden below the employee tier. -->
          <UButton
            v-if="canWork"
            icon="i-lucide-plus"
            label="New task"
            size="sm"
            class="h-11 sm:h-8"
            @click="openEditor()"
          />
        </div>
        <div
          class="from-default pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l to-transparent"
          aria-hidden="true"
        />
      </div>
    </div>

    <p
      v-if="message"
      class="mt-3 text-sm"
      :class="messageOk ? 'text-success' : 'text-error'"
      :role="messageOk ? 'status' : 'alert'"
    >
      {{ message }}
    </p>

    <!-- scope filters (#339/#353, TASK SCOPE LAW + ASSIGNEE SCOPE LAW): one row —
         project scope (set from here or from a project row's "View tasks"; All
         projects clears; rendered whenever a scope is active even if the project
         list is empty, so a stale URL stays clearable) and the assignee scope
         (Anyone clears; My tasks = the session's own id; unknown ids keep an
         honest label). Stacked on mobile, side by side from sm. -->
    <div class="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
      <USelect
        v-if="projectRows.length || projectScopeId !== null"
        v-model="projectScopeValue"
        :items="projectScopeItems"
        value-key="value"
        icon="i-lucide-folder-kanban"
        size="sm"
        class="h-11 w-full sm:h-8 sm:w-64"
        aria-label="Filter by project"
        data-testid="project-scope-select"
      />
      <USelect
        v-model="assigneeScopeValue"
        :items="assigneeScopeItems"
        value-key="value"
        icon="i-lucide-user-round"
        size="sm"
        class="h-11 w-full sm:h-8 sm:w-56"
        aria-label="Filter by assignee"
        data-testid="assignee-scope-select"
      />
      <span v-if="projectScopeId !== null" class="text-muted hidden text-xs sm:inline" data-testid="project-scope-hint">
        Viewing one project — pick All projects to widen.
      </span>
    </div>

    <!-- status filter chips (server-side statusId filter) — one scrollable row on
         mobile; active = neutral fill + highlighted text (no per-chip dots — the
         active indicator is the text color alone). The right-edge fade telegraphs
         the horizontal scroll. -->
    <div v-if="statuses.length" class="relative mt-3">
      <div
        class="flex [scrollbar-width:thin] items-center gap-1.5 overflow-x-auto [mask-image:linear-gradient(to_right,black_calc(100%-1.5rem),transparent)] pr-16"
        role="group"
        aria-label="Filter by status"
      >
        <UButton
          size="sm"
          color="neutral"
          variant="soft"
          class="h-11 shrink-0 sm:h-7"
          :class="statusId === null ? 'text-highlighted' : 'text-muted'"
          :aria-pressed="statusId === null"
          @click="statusId = null"
        >
          All
        </UButton>
        <UButton
          v-for="st in statuses"
          :key="st.id"
          size="sm"
          color="neutral"
          variant="soft"
          class="h-11 shrink-0 sm:h-7"
          :class="statusId === st.id ? 'text-highlighted' : 'text-muted'"
          :aria-pressed="statusId === st.id"
          @click="toggleStatusFilter(st.id)"
        >
          {{ st.name }}
        </UButton>
      </div>
      <div
        class="from-default pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l to-transparent"
        aria-hidden="true"
      />
    </div>

    <!-- server-paged list (desktop table + mobile cards) -->
    <DataTable
      v-if="view === 'list'"
      class="mt-3"
      :data="rows"
      :loading="pagedQuery.isFetching.value || pagedQuery.isPlaceholderData.value"
      :error="pagedQuery.isError.value"
      v-model:page="page"
      :page-count="pageCount"
      :page-size="pageSize"
      :columns="tableColumns"
      show-empty-state
      :empty-noun="emptyNoun"
      :empty-text="emptyCopy"
      :empty-icon="listFiltered ? 'i-lucide-search-x' : 'i-lucide-list-todo'"
    >
      <template #empty-cta>
        <!-- #339: a scoped list's create entry stays (the editor inherits the scope), so
             an empty project is not a dead end; other filters keep #210's toolbar entry only -->
        <UButton
          v-if="canWork && (!listFiltered || (scopeOnlyFilter && projectScopeDefault !== null))"
          icon="i-lucide-plus"
          label="New task"
          data-testid="empty-new-task"
          @click="openEditor()"
        />
      </template>
      <template #error-cta>
        <UButton size="sm" variant="soft" icon="i-lucide-refresh-cw" label="Retry" @click="pagedQuery.refetch()" />
      </template>
      <template #title-cell="{ row }">
        <div class="min-w-0">
          <NuxtLink
            :to="taskDetailLocation(row.original.id, detailQuery)"
            class="text-highlighted truncate font-medium hover:underline"
            >{{ row.original.title }}</NuxtLink
          >
          <p v-if="row.original.projectName" class="text-primary flex items-center gap-1 text-xs">
            <UIcon name="i-lucide-folder-kanban" class="size-3" />{{ row.original.projectName }}
          </p>
          <p v-if="waitingForRow(row.original)" class="flex w-fit items-center gap-1 text-xs">
            <UBadge color="warning" variant="subtle" size="sm" icon="i-lucide-hourglass" class="gap-1">
              {{ waitingForRow(row.original) }}
            </UBadge>
          </p>
        </div>
      </template>
      <template #assigneeName-cell="{ row }">
        <!-- #333: for employees the cell IS the assignment verb (one pick, no
             modal). VIEWER sessions read the name as text. RUN LOCK: a live run
             disables the select with the same lock affordance as status. -->
        <USelect
          v-if="canWork"
          :model-value="rowAssigneeId(row.original) ?? NONE_ID"
          :items="assigneeOptionsFor(row.original)"
          value-key="value"
          size="sm"
          variant="none"
          :disabled="busy || rowLocked(row.original)"
          class="hover:bg-elevated max-w-48 rounded-md"
          :title="rowLocked(row.original) ? ASSIGN_LOCK_HINT : undefined"
          :aria-label="`Assignee for ${row.original.title}${rowLocked(row.original) ? ` (${ASSIGN_LOCK_HINT})` : ''}`"
          @update:model-value="(v: string) => assignTo(row.original, v)"
        >
          <template #leading>
            <UIcon
              v-if="rowLocked(row.original)"
              name="i-lucide-lock"
              class="text-dimmed size-3 shrink-0"
              aria-hidden="true"
            />
          </template>
        </USelect>
        <span
          v-else
          class="flex items-center gap-1.5 text-sm"
          :class="row.original.assigneeName ? 'text-toned' : 'text-muted'"
        >
          <UIcon v-if="row.original.assigneeKind === 'ai'" name="i-lucide-bot" class="text-primary size-3.5 shrink-0" />
          <UIcon
            v-else-if="!row.original.assigneeName"
            name="i-lucide-user-round"
            class="text-dimmed size-3.5 shrink-0"
          />
          {{ row.original.assigneeName || 'Unassigned' }}
        </span>
      </template>
      <template #status-cell="{ row }">
        <!-- borderless select: the row already reads as a table — no OS chrome,
             just a category dot + name + chevron, hover reveals an elevated bg.
             RUN LOCK (#264): a live run disables it, the detail page's affordance
             (disabled control + lock hint), never a post-facto error.
             #300: the select IS the setStatus verb — a VIEWER session gets the
             plain status dot + name instead (statuses.assign is employee-tier). -->
        <USelect
          v-if="canWork"
          :model-value="rowStatus(row.original)"
          :items="statusOptions"
          value-key="value"
          size="sm"
          variant="none"
          :disabled="busy || rowLocked(row.original)"
          class="hover:bg-elevated rounded-md"
          :title="rowLocked(row.original) ? LOCK_HINT : undefined"
          :aria-label="`Status for ${row.original.title}${rowLocked(row.original) ? ` (${LOCK_HINT})` : ''}`"
          @update:model-value="(v: string) => setStatus(row.original, v)"
        >
          <template #leading>
            <span class="inline-flex items-center gap-1">
              <UIcon
                v-if="rowLocked(row.original)"
                name="i-lucide-lock"
                class="text-dimmed size-3 shrink-0"
                aria-hidden="true"
              />
              <span
                class="inline-block size-2 shrink-0 rounded-full"
                :class="statusDot(rowStatus(row.original))"
                aria-hidden="true"
              />
            </span>
          </template>
        </USelect>
        <!-- #300 viewer fallback: the same dot + name, no select chrome -->
        <span v-else class="flex items-center gap-1.5 text-sm">
          <span
            class="inline-block size-2 shrink-0 rounded-full"
            :class="statusDot(rowStatus(row.original))"
            aria-hidden="true"
          />
          {{ statusLabel(rowStatus(row.original), statusById) }}
        </span>
      </template>
      <template #updatedAt-cell="{ row }">
        <span data-allow-mismatch class="text-muted text-xs">{{ formatWhenShort(row.original.updatedAt) }}</span>
      </template>
      <template #actions-cell="{ row }">
        <div
          class="flex justify-end gap-1 opacity-0 transition-opacity max-md:opacity-100 md:focus-within:opacity-100 md:[tr:hover_&]:opacity-100"
        >
          <UPopover v-if="canWork" mode="hover" enable-touch>
            <UButton
              icon="i-lucide-wand-sparkles"
              variant="ghost"
              color="neutral"
              size="sm"
              :aria-label="`Auto-assign ${row.original.title}`"
              :disabled="busy || rowLocked(row.original)"
              :title="rowLocked(row.original) ? LOCK_HINT : undefined"
              @click="autoAssign(row.original)"
            />
            <template #content>
              <div class="px-3 py-1.5 text-xs">Auto-assign</div>
            </template>
          </UPopover>
          <UPopover mode="hover" enable-touch>
            <UButton
              icon="i-lucide-message-circle-more"
              variant="ghost"
              color="neutral"
              size="sm"
              :aria-label="`Workflow for ${row.original.title}`"
              @click="openWorkflow(row.original)"
            />
            <template #content>
              <div class="px-3 py-1.5 text-xs">Workflow &amp; activity</div>
            </template>
          </UPopover>
          <UPopover v-if="canWork" mode="hover" enable-touch>
            <UButton
              icon="i-lucide-pencil"
              variant="ghost"
              color="neutral"
              size="sm"
              :aria-label="`Edit ${row.original.title}`"
              @click="openEditor(row.original)"
            />
            <template #content>
              <div class="px-3 py-1.5 text-xs">Edit task</div>
            </template>
          </UPopover>
          <UPopover v-if="canWork" mode="hover" enable-touch>
            <UButton
              icon="i-lucide-trash-2"
              variant="ghost"
              color="neutral"
              class="text-muted hover:text-error"
              size="sm"
              :aria-label="`Delete ${row.original.title}`"
              @click="openDelete(row.original)"
            />
            <template #content>
              <div class="px-3 py-1.5 text-xs">Delete task</div>
            </template>
          </UPopover>
        </div>
      </template>
      <template #mobile-item="{ row }">
        <UCard :ui="{ root: 'shadow-sm' }">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <NuxtLink
                :to="taskDetailLocation(row.id, detailQuery)"
                class="text-highlighted line-clamp-2 font-medium hover:underline"
                >{{ row.title }}</NuxtLink
              >
              <p v-if="row.projectName" class="text-primary mt-0.5 flex items-center gap-1 text-xs">
                <UIcon name="i-lucide-folder-kanban" class="size-3" />{{ row.projectName }}
              </p>
              <div class="text-dimmed mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                <!-- category dot + name: the status reads without a second badge -->
                <span class="inline-flex items-center gap-1">
                  <span
                    class="inline-block size-2 shrink-0 rounded-full"
                    :class="statusDot(rowStatus(row))"
                    aria-hidden="true"
                  />
                  {{ statusLabel(rowStatus(row), statusById) }}
                </span>
                <USelect
                  v-if="canWork"
                  :model-value="rowAssigneeId(row) ?? NONE_ID"
                  :items="assigneeOptionsFor(row)"
                  value-key="value"
                  size="sm"
                  variant="none"
                  class="hover:bg-elevated -my-1 h-11 max-w-44 rounded-md sm:h-8"
                  :disabled="busy || rowLocked(row)"
                  :title="rowLocked(row) ? ASSIGN_LOCK_HINT : undefined"
                  :aria-label="`Assignee for ${row.title}${rowLocked(row) ? ` (${ASSIGN_LOCK_HINT})` : ''}`"
                  @update:model-value="(v: string) => assignTo(row, v)"
                >
                  <template #leading>
                    <UIcon
                      v-if="rowLocked(row)"
                      name="i-lucide-lock"
                      class="text-dimmed size-3 shrink-0"
                      aria-hidden="true"
                    />
                  </template>
                </USelect>
                <span
                  v-else
                  class="inline-flex items-center gap-1"
                  :class="row.assigneeKind === 'ai' ? 'text-primary' : ''"
                >
                  <UIcon v-if="row.assigneeKind === 'ai'" name="i-lucide-bot" class="size-3 shrink-0" />
                  {{ aiOptionLabel(row.assigneeName || 'Unassigned', row.assigneeKind) }}
                </span>
              </div>
              <p class="text-dimmed mt-0.5 flex items-center gap-1 text-xs">
                <UIcon name="i-lucide-clock" class="size-3 shrink-0" />
                <span data-allow-mismatch>{{ formatWhenShort(row.updatedAt) }}</span>
              </p>
              <p v-if="waitingForRow(row)" class="mt-0.5 flex w-fit items-center gap-1 text-xs">
                <UBadge color="warning" variant="subtle" size="sm" icon="i-lucide-hourglass" class="gap-1">
                  {{ waitingForRow(row) }}
                </UBadge>
              </p>
            </div>
            <!-- every card action hides behind one kebab — no visible trash row
                 to mis-tap on a phone; Move to… is the touch/keyboard status path.
                 The trigger's ::after hit-area bleed keeps the small icon ≥44px
                 tappable without growing the visible glyph. -->
            <UPopover :ui="{ content: 'w-44 p-1' }">
              <UButton
                icon="i-lucide-ellipsis-vertical"
                size="sm"
                color="neutral"
                variant="ghost"
                :aria-label="`Actions for ${row.title}`"
                class="relative shrink-0 after:absolute after:-inset-2 after:content-['']"
              />
              <template #content>
                <div class="flex flex-col">
                  <!-- #300: auto-assign/move/edit/delete are employee-tier
                       writes — a VIEWER kebab carries Workflow only -->
                  <button
                    v-if="canWork"
                    type="button"
                    :class="BOARD_MENU_ITEM"
                    :disabled="busy || rowLocked(row)"
                    @click="autoAssign(row)"
                  >
                    <UIcon name="i-lucide-wand-sparkles" class="size-3.5 shrink-0" />Auto-assign
                  </button>
                  <button type="button" :class="BOARD_MENU_ITEM" @click="openWorkflow(row)">
                    <UIcon name="i-lucide-message-circle-more" class="size-3.5 shrink-0" />Workflow
                  </button>
                  <template v-if="canWork">
                    <p class="text-dimmed px-2 pt-1.5 pb-1 text-[10px] font-medium">Move to…</p>
                    <!-- RUN LOCK (#264): a live run disables the move path too — the
                         hint states why, mirroring the detail page's lock copy -->
                    <p v-if="rowLocked(row)" class="text-dimmed px-2 pb-1 text-[10px]" data-testid="move-to-locked">
                      <UIcon name="i-lucide-lock" class="mr-1 inline size-3 align-[-2px]" aria-hidden="true" />{{
                        LOCK_HINT
                      }}
                    </p>
                    <div class="max-h-40 overflow-y-auto">
                      <button
                        v-for="st in statuses"
                        :key="st.id"
                        type="button"
                        :class="BOARD_MENU_ITEM"
                        :disabled="busy || rowLocked(row) || rowStatus(row) === st.id"
                        @click="setStatus(row, st.id)"
                      >
                        <span
                          class="inline-block size-2 shrink-0 rounded-full"
                          :class="statusDot(st.id)"
                          aria-hidden="true"
                        />
                        {{ st.name }}
                      </button>
                    </div>
                  </template>
                  <template v-if="canWork">
                    <div class="border-default my-1 border-t" aria-hidden="true" />
                    <button type="button" :class="BOARD_MENU_ITEM" @click="openEditor(row)">
                      <UIcon name="i-lucide-pencil" class="size-3.5 shrink-0" />Edit
                    </button>
                    <button
                      type="button"
                      :class="[BOARD_MENU_ITEM, 'text-error hover:bg-error/10 hover:text-error']"
                      @click="openDelete(row)"
                    >
                      <UIcon name="i-lucide-trash-2" class="size-3.5 shrink-0" />Delete
                    </button>
                  </template>
                </div>
              </template>
            </UPopover>
          </div>
        </UCard>
      </template>
    </DataTable>

    <!-- kanban board view (over the same server-paged rows): one horizontally
         scrollable row of columns; the column IS the status — cards move by
         drag & drop OR the card kebab's Move-to list (touch/keyboard path),
         empty columns stay compact dashed drop zones. The row fills the
         available height; the right-edge fade telegraphs the scroll. -->
    <div v-if="view === 'board'" class="relative mt-3 min-h-0 flex-1">
      <div
        v-if="pagedQuery.isError.value"
        role="alert"
        class="border-error/40 bg-error/5 text-error mb-3 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
      >
        <span>Couldn't load tasks</span>
        <UButton
          size="sm"
          color="error"
          variant="soft"
          icon="i-lucide-refresh-cw"
          label="Retry"
          @click="pagedQuery.refetch()"
        />
      </div>
      <div
        class="flex h-[min(72dvh,44rem)] min-h-72 snap-x [scrollbar-width:thin] items-stretch gap-4 overflow-x-auto pb-2"
      >
        <section
          v-for="col in boardColumns"
          :key="col.id"
          :aria-labelledby="`board-col-${col.id}`"
          data-testid="board-column"
          class="border-default bg-muted/40 flex min-w-[260px] flex-1 snap-start flex-col rounded-lg border"
          :class="dropTarget === col.id ? 'ring-primary ring-2' : ''"
          @dragover.prevent="dropTarget = col.id"
          @dragleave="dropTarget === col.id && (dropTarget = null)"
          @drop.prevent="onDrop(col.id, $event)"
        >
          <header class="border-default flex items-center justify-between gap-2 border-b px-3 py-2">
            <h3 :id="`board-col-${col.id}`" class="text-toned flex min-w-0 items-center gap-1.5 text-sm font-medium">
              <UIcon
                :name="categoryIcon(col.category)"
                class="size-4 shrink-0"
                :class="categoryText(col.category)"
                aria-hidden="true"
              />
              <span class="truncate">{{ col.name }}</span>
            </h3>
            <UBadge
              color="neutral"
              variant="subtle"
              size="sm"
              class="shrink-0"
              :title="pageCount > 1 ? 'Counts tasks on this page only — use the pager for the rest' : undefined"
            >
              {{ tasksByStatus(col.id).length }}
              {{ pageCount > 1 ? 'on this page' : 'tasks' }}
            </UBadge>
          </header>
          <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
            <!-- pending first page: skeleton cards, never bare empty columns -->
            <div v-if="pagedQuery.isPending.value" class="space-y-2" aria-hidden="true">
              <USkeleton class="h-20 w-full rounded-lg" />
              <USkeleton class="h-20 w-4/5 rounded-lg" />
            </div>
            <template v-else>
              <article
                v-for="row in tasksByStatus(col.id)"
                :key="row.id"
                :draggable="canWork && !rowLocked(row)"
                class="border-default bg-default group/card relative rounded-lg border p-2.5 shadow-sm"
                :class="[
                  draggingId === row.id ? 'opacity-40' : '',
                  statusById.get(rowStatus(row))?.category === CATEGORY.DONE ? 'opacity-70' : '',
                  // RUN LOCK (#264): a locked card doesn't read as draggable
                  rowLocked(row) ? '' : 'cursor-grab active:cursor-grabbing',
                ]"
                @dragstart="onDragStart($event, row.id)"
                @dragend="
                  draggingId = null;
                  dropTarget = null;
                "
              >
                <div class="flex items-start justify-between gap-1">
                  <NuxtLink
                    :to="taskDetailLocation(row.id, detailQuery)"
                    draggable="false"
                    class="text-highlighted line-clamp-2 min-w-0 flex-1 text-sm font-medium hover:underline"
                    >{{ row.title }}</NuxtLink
                  >
                  <UPopover :ui="{ content: 'w-40 p-1' }">
                    <UButton
                      icon="i-lucide-ellipsis-vertical"
                      size="sm"
                      color="neutral"
                      variant="ghost"
                      :aria-label="`Actions for ${row.title}`"
                      class="relative transition-opacity after:absolute after:-inset-2 after:content-[''] max-md:opacity-100 md:opacity-0 md:group-focus-within/card:opacity-100 md:group-hover/card:opacity-100"
                    />
                    <template #content>
                      <div class="flex flex-col">
                        <!-- #300: auto-assign/move/edit/delete are employee-tier
                           writes — a VIEWER kebab carries Workflow only -->
                        <button
                          v-if="canWork"
                          type="button"
                          :class="BOARD_MENU_ITEM"
                          :disabled="busy || rowLocked(row)"
                          @click="autoAssign(row)"
                        >
                          <UIcon name="i-lucide-wand-sparkles" class="size-3.5 shrink-0" />Auto-assign
                        </button>
                        <!-- Workflow: the same drawer the desktop row button opens —
                           at phone widths the drawer's only entry is this item -->
                        <button type="button" :class="BOARD_MENU_ITEM" @click="openWorkflow(row)">
                          <UIcon name="i-lucide-message-circle-more" class="size-3.5 shrink-0" />Workflow
                        </button>
                        <template v-if="canWork">
                          <!-- Move to…: the same setStatus the drag fires — the
                             touch/keyboard path onto the drag-only board.
                             RUN LOCK (#264): disabled while a run is live. -->
                          <p class="text-dimmed px-2 pt-1.5 pb-1 text-[10px] font-medium">Move to…</p>
                          <p
                            v-if="rowLocked(row)"
                            class="text-dimmed px-2 pb-1 text-[10px]"
                            data-testid="move-to-locked"
                          >
                            <UIcon name="i-lucide-lock" class="mr-1 inline size-3 align-[-2px]" aria-hidden="true" />{{
                              LOCK_HINT
                            }}
                          </p>
                          <div class="max-h-40 overflow-y-auto">
                            <button
                              v-for="st in statuses"
                              :key="st.id"
                              type="button"
                              :class="BOARD_MENU_ITEM"
                              :disabled="busy || rowLocked(row) || rowStatus(row) === st.id"
                              @click="setStatus(row, st.id)"
                            >
                              <span
                                class="inline-block size-2 shrink-0 rounded-full"
                                :class="statusDot(st.id)"
                                aria-hidden="true"
                              />
                              {{ st.name }}
                            </button>
                          </div>
                        </template>
                        <template v-if="canWork">
                          <div class="border-default my-1 border-t" aria-hidden="true" />
                          <button type="button" :class="BOARD_MENU_ITEM" @click="openEditor(row)">
                            <UIcon name="i-lucide-pencil" class="size-3.5 shrink-0" />Edit
                          </button>
                          <button
                            type="button"
                            :class="[BOARD_MENU_ITEM, 'text-error hover:bg-error/10 hover:text-error']"
                            @click="openDelete(row)"
                          >
                            <UIcon name="i-lucide-trash-2" class="size-3.5 shrink-0" />Delete
                          </button>
                        </template>
                      </div>
                    </template>
                  </UPopover>
                </div>
                <p v-if="row.projectName" class="text-primary mt-1 flex items-center gap-1 text-xs">
                  <UIcon name="i-lucide-folder-kanban" class="size-3 shrink-0" />{{ row.projectName }}
                </p>
                <p v-if="waitingForRow(row)" class="mt-1 flex w-fit items-center gap-1 text-xs">
                  <UBadge color="warning" variant="subtle" size="sm" icon="i-lucide-hourglass" class="gap-1">
                    {{ waitingForRow(row) }}
                  </UBadge>
                </p>
                <!-- RUN LOCK (#264): the detail page's lock affordance on the card —
                     the drag is off and the copy says why -->
                <p
                  v-if="rowLocked(row)"
                  class="text-dimmed mt-1 flex items-center gap-1 text-xs"
                  data-testid="board-card-locked"
                >
                  <UIcon name="i-lucide-lock" class="size-3 shrink-0" aria-hidden="true" />
                  {{ LOCK_HINT }}
                </p>
                <!-- #333: the assignee line IS the assignment control for an
                     employee-tier session (one tap, no kebab trip); a VIEWER
                     reads the name as text. RUN LOCK disables it like status. -->
                <USelect
                  v-if="canWork"
                  :model-value="rowAssigneeId(row) ?? NONE_ID"
                  :items="assigneeOptionsFor(row)"
                  value-key="value"
                  size="sm"
                  variant="none"
                  class="hover:bg-elevated -my-1 h-11 max-w-44 rounded-md sm:h-8"
                  :disabled="busy || rowLocked(row)"
                  :title="rowLocked(row) ? ASSIGN_LOCK_HINT : undefined"
                  :aria-label="`Assignee for ${row.title}${rowLocked(row) ? ` (${ASSIGN_LOCK_HINT})` : ''}`"
                  @update:model-value="(v: string) => assignTo(row, v)"
                >
                  <template #leading>
                    <UIcon
                      v-if="rowLocked(row)"
                      name="i-lucide-lock"
                      class="text-dimmed size-3 shrink-0"
                      aria-hidden="true"
                    />
                  </template>
                </USelect>
                <p v-else class="text-dimmed mt-1 flex items-center gap-1 text-xs">
                  <UIcon v-if="row.assigneeKind === 'ai'" name="i-lucide-bot" class="text-primary size-3 shrink-0" />
                  <UIcon v-else name="i-lucide-user-round" class="size-3 shrink-0" />
                  {{ row.assigneeName || 'Unassigned' }}
                </p>
              </article>
              <!-- the drop zone is a SETTLED empty column's affordance — during a
                 load or an error it would read as a broken board -->
              <div
                v-if="!tasksByStatus(col.id).length && pagedQuery.isSuccess.value"
                class="border-default text-dimmed mx-1 mb-1 flex max-h-40 min-h-[120px] items-center justify-center rounded-md border border-dashed text-xs"
              >
                Drop tasks here
              </div>
            </template>
          </div>
        </section>
      </div>
      <div
        class="from-default pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l to-transparent"
        aria-hidden="true"
      />
    </div>

    <!-- board pager (the kanban view paginates over the same server-paged rows) -->
    <div
      v-if="view === 'board' && pageCount > 1"
      class="border-default mt-3 flex items-center justify-end gap-1 border-t pt-3"
    >
      <span class="text-muted me-auto text-xs">{{ total }} {{ total === 1 ? 'task' : 'tasks' }}</span>
      <UButton
        icon="i-lucide-chevron-left"
        color="neutral"
        variant="outline"
        :disabled="page <= 1"
        aria-label="Previous page"
        @click="page--"
      />
      <span class="text-muted px-2 text-xs" aria-live="polite">Page {{ page }} of {{ pageCount }}</span>
      <UButton
        icon="i-lucide-chevron-right"
        color="neutral"
        variant="outline"
        :disabled="page >= pageCount"
        aria-label="Next page"
        @click="page++"
      />
    </div>
    <UModal
      v-model:open="workflowOpen"
      title="Task workflow"
      :ui="{ content: 'max-h-[calc(100dvh-2rem)] sm:max-h-[calc(100dvh-4rem)]', body: 'overflow-y-auto' }"
    >
      <template #body>
        <div v-if="workflowTask" class="space-y-4">
          <div>
            <p class="font-medium">{{ workflowTask.title }}</p>
            <div class="text-dimmed mt-0.5 space-y-0.5 text-xs">
              <p>{{ statusLabel(workflowTask.status, statusById) }}</p>
              <p v-if="workflowTask.questionHolderName">Waiting on {{ workflowTask.questionHolderName }}</p>
              <p v-if="workflowTask.reviewers.length">Reviewers: {{ workflowTask.reviewerNames.join(', ') }}</p>
            </div>
          </div>
          <!-- contextual verbs only (owner rulings 2026-10-26): notes/answers ride the composer.
               Working states carry submit + cancel — each gated by the SHARED server-truth
               helpers (submit = viewer is the human assignee, working category; cancel = owner
               or assignee); Forward lives in its own block below — the server accepts it only
               from the answer holder while waiting-answer (#92). -->
          <div v-if="drawerCanSubmit || drawerCanCancel" class="flex flex-wrap gap-2">
            <UButton
              v-if="drawerCanSubmit"
              size="sm"
              color="primary"
              variant="soft"
              icon="i-lucide-send"
              :disabled="workflowBusy"
              @click="wfAction('submit', { body: workflowNote })"
              >Submit for review</UButton
            >
            <UButton
              v-if="drawerCanCancel"
              size="sm"
              color="error"
              variant="soft"
              icon="i-lucide-ban"
              :disabled="workflowBusy"
              data-testid="drawer-verb-cancel"
              @click="cancelArmed = true"
              >Cancel task</UButton
            >
          </div>
          <!-- forward: renders ONLY where it can succeed — waiting-answer + the
               viewer is the pending answer obligation's holder (SPEC, #92) -->
          <div v-if="canForward" class="flex flex-wrap gap-2">
            <UButton
              size="sm"
              color="neutral"
              variant="soft"
              icon="i-lucide-corner-up-right"
              :disabled="workflowBusy || !forwardTo || forwardTo === NONE_ID"
              @click="
                forwardTo &&
                forwardTo !== NONE_ID &&
                wfAction('forward', { toEmployeeId: forwardTo, body: workflowNote })
              "
              >Forward</UButton
            >
          </div>
          <!-- cancelling is terminal: confirm it inline instead of firing on one click -->
          <div
            v-if="cancelArmed && drawerCanCancel"
            class="border-error/40 bg-error/10 space-y-2 rounded-md border p-2.5 text-xs"
            role="alertdialog"
            aria-label="Confirm cancelling the task"
          >
            <p class="text-toned">Cancelling ends this task: it can no longer be worked on or dispatched.</p>
            <div class="flex gap-2">
              <UButton size="xs" color="error" label="Cancel task" :loading="workflowBusy" @click="confirmCancel" />
              <UButton size="xs" color="neutral" variant="ghost" label="Keep it" @click="cancelArmed = false" />
            </div>
          </div>
          <!-- forward picker rides the forward verb's own gate (waiting-answer + holder) -->
          <USelect
            v-if="canForward"
            v-model="forwardTo"
            :items="forwardItems"
            value-key="value"
            size="sm"
            class="w-full"
            aria-label="Forward to"
          />
          <TaskReviewBox
            v-if="workflowStatusCategory === CATEGORY.IN_REVIEW && drawerCanReview"
            :key="workflowTask?.id"
            :busy="workflowBusy"
            :verdict-seq="verdictSeq"
            :verdict-failed="verdictFailed"
            @verdict="
              (action: 'approve' | 'requestChanges' | 'reject', body?: string) =>
                wfAction(action, { body: body || undefined })
            "
          />
          <!-- #300: note/answer/dispatch rides the composer — employee-tier
               writes, so the whole composer hides below the employee tier -->
          <UTextarea
            v-if="canWork"
            v-model="workflowNote"
            :rows="3"
            :disabled="workflowBusy"
            :placeholder="composerPlaceholder(workflowStatusCategory === CATEGORY.WAITING_ANSWER)"
            aria-label="Task note"
            class="w-full"
          />
          <!-- COMPOSER HINT LAW (#265): the hint mirrors the server's dispatch rule
               and the send's accessible name carries the same wording -->
          <p v-if="canWork" class="text-dimmed text-xs" data-testid="drawer-composer-hint">{{ drawerComposerHint }}</p>
          <UButton
            v-if="canWork"
            size="sm"
            color="primary"
            variant="soft"
            icon="i-lucide-arrow-up"
            :disabled="workflowBusy || !drawerSendReady"
            :aria-label="drawerComposerHint"
            @click="sendDrawerNote()"
          >
            {{ workflowStatusCategory === CATEGORY.WAITING_ANSWER ? 'Send answer' : 'Send' }}
          </UButton>
          <p
            v-if="workflowMessage"
            class="text-xs"
            :class="workflowOk ? 'text-success' : 'text-error'"
            :role="workflowOk ? 'status' : 'alert'"
          >
            {{ workflowMessage }}
          </p>
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <h3 class="text-muted text-xs font-medium">Agent runs</h3>
              <div class="flex gap-2">
                <!-- stop is the live run's one-click end (#229): honest confirm in the
                     accessible name — the task itself is never touched by a stop -->
                <UButton
                  v-if="drawerCanStop"
                  size="sm"
                  color="warning"
                  variant="soft"
                  icon="i-lucide-octagon-x"
                  :disabled="workflowBusy"
                  data-testid="drawer-verb-stop"
                  aria-label="Stop run — ends the agent's current turn; the task keeps its status"
                  @click="wfAction('stop')"
                >
                  Stop run
                </UButton>
                <!-- dispatch is an agent verb gated by the SAME server truth as the
                     task page (#209: AI assignee + ready category + no live run) —
                     it hides instead of sitting enabled where the server refuses -->
                <UButton
                  v-if="drawerCanDispatch"
                  size="sm"
                  variant="soft"
                  icon="i-lucide-play"
                  :disabled="workflowBusy"
                  data-testid="drawer-verb-dispatch"
                  @click="wfAction('dispatch')"
                >
                  Dispatch now
                </UButton>
              </div>
            </div>
            <div v-for="r in runFeed" :key="r.id" class="border-default rounded-md border">
              <p class="text-toned flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium">
                <span class="inline-block size-2 rounded-full" :class="runDot(r)" />
                {{ runLabel(r) }}
              </p>
              <pre
                v-if="runText(r)"
                class="bg-inverted text-inverted max-h-72 overflow-y-auto rounded-b-md px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap"
                >{{ runText(r) }}</pre>
            </div>
            <div v-if="drawerRunsQuery.isPending.value" class="space-y-2" aria-hidden="true">
              <USkeleton class="h-10 w-full rounded-md" />
            </div>
            <p v-else-if="drawerRunsQuery.isError.value" role="alert" class="text-error text-xs">
              Couldn't load agent runs
            </p>
            <p v-else-if="!runFeed.length" class="text-dimmed text-xs">No runs yet — dispatch the agent.</p>
            <p v-if="retryInMin > 0" class="text-warning text-xs font-medium">
              Retrying in ~{{ retryInMin }} min ({{ workflowTask?.failStreak ?? 0 }} consecutive failure{{
                (workflowTask?.failStreak ?? 0) === 1 ? '' : 's'
              }})
            </p>
          </div>
          <div class="space-y-2">
            <h3 class="text-muted text-xs font-medium">Activity</h3>
            <!-- THREAD BOUNDING LAW: older activity loads on demand, above the feed -->
            <div v-if="drawerHasMore" class="text-center">
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                icon="i-lucide-chevron-up"
                label="Load earlier activity"
                :loading="drawerOlderLoading"
                class="min-h-11"
                data-testid="drawer-thread-older"
                @click="loadDrawerOlderPage"
              />
            </div>
            <p v-if="drawerOlderFailed" role="alert" class="text-error text-xs">Couldn't load earlier activity.</p>
            <div v-for="a in workflowFeed" :key="a.id" class="border-default rounded-md border px-2.5 py-2 text-xs">
              <p class="text-toned flex items-center gap-1.5 font-medium">
                <UIcon :name="activityViewById.get(a.id)?.icon ?? 'i-lucide-info'" class="size-3.5" />
                {{ activityViewById.get(a.id)?.label ?? 'Note' }}
                <span class="text-muted font-normal">{{ a.authorName ?? 'system' }}</span>
                <span class="text-dimmed ml-auto shrink-0 font-normal" data-allow-mismatch>{{
                  formatWhenShort(threadTime(a))
                }}</span>
              </p>
              <p v-if="a.body" class="text-muted mt-1">{{ a.body }}</p>
            </div>
            <div v-if="drawerThreadQuery.isPending.value" class="space-y-2" aria-hidden="true">
              <USkeleton class="h-10 w-full rounded-md" />
            </div>
            <p v-else-if="drawerThreadQuery.isError.value" role="alert" class="text-error text-xs">
              Couldn't load activity
            </p>
            <p v-else-if="!workflowFeed.length" class="text-dimmed text-xs">
              No activity yet — notes and verdicts land here.
            </p>
          </div>
        </div>
      </template>
    </UModal>

    <TaskStatusesManager v-model:open="statusManagerOpen" :editable="isAdmin" />
    <TaskEditorModal
      v-model:open="editorOpen"
      :task="editingTaskWithLock"
      :default-project-id="projectScopeDefault"
      @saved="onSaved"
    />

    <!-- delete confirm -->
    <UModal v-model:open="deleteOpen" title="Delete task" :ui="{ content: 'max-w-sm' }">
      <template #body>
        <p class="text-toned text-sm">
          Delete <span class="text-highlighted font-semibold">{{ pendingDelete?.title }}</span
          >? This cannot be undone.
        </p>
        <UAlert
          v-if="deleteError"
          role="alert"
          icon="i-lucide-circle-alert"
          color="error"
          variant="subtle"
          :title="deleteError"
          class="mt-3"
          :ui="{ title: 'text-sm' }"
        />
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton variant="ghost" color="neutral" label="Cancel" @click="pendingDelete = null" />
          <UButton icon="i-lucide-trash-2" color="error" label="Delete" :loading="busy" @click="remove" />
        </div>
      </template>
    </UModal>
  </div>
</template>
