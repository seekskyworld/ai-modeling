/** Optional local history labels; never included in Studio requests or paid input hashes. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { TaskService } from './service.ts';
import type { ToolSpec } from '../commands.ts';
import { resolveDependency, type Dependency } from '../tool-dependencies.ts';
import { GroupState, groupAccountGuard } from '../storage/group-state.ts';
import { id } from '../../studio/contracts/primitives.ts';
import { TripoError } from '../../studio/contracts/errors.ts';

const MAX_HISTORY = 5000;
const states = z.enum([
  'prepared',
  'submitting',
  'submitted',
  'running',
  'waiting_input',
  'succeeded',
  'failed',
  'requires_login',
  'outcome_unknown',
  'needs_attention',
]);
const active = new Set(['submitting', 'submitted', 'running', 'waiting_input']);
const normalizeName = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const nameKey = (value: string) => normalizeName(value).toLocaleLowerCase('en-US');
export const characterName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // eslint-disable-next-line no-control-regex -- display names must be a single readable line
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), 'Character name must be a readable single line.');
const groupId = z.string().regex(/^char_[a-f0-9]{24}$/);
export const taskGroupListSchema = z
  .object({
    statuses: z.array(states).min(1).max(10).optional(),
    offset: z.number().int().min(0).max(1_000_000).default(0),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();
export const taskListSchema = z
  .object({
    character_group_id: z.union([groupId, z.literal('ungrouped')]).optional(),
    kind: z.string().trim().min(1).max(80).optional(),
    status: states.optional(),
    statuses: z.array(states).min(1).max(10).optional(),
    offset: z.number().int().min(0).max(1_000_000).default(0),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .strict()
  .refine((value) => !value.status || !value.statuses, 'Choose status or statuses, not both.');
export const taskCharacterSetSchema = z
  .object({ task_id: id, character_name: characterName.nullable() })
  .strict();

const storedGroup = z
  .object({
    id: groupId,
    name: characterName,
    normalized_name: z.string(),
    assigned_by: z.literal('manual'),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .strict();
const storedAccount = z
  .object({
    groups: z.record(groupId, storedGroup),
    assignments: z.record(id, groupId.nullable()),
  })
  .strict();
const storedState = z
  .object({ version: z.literal(1), accounts: z.record(z.string().min(1), storedAccount) })
  .strict();
type Group = z.infer<typeof storedGroup>;
type AccountState = z.infer<typeof storedAccount>;
type Reader = Pick<TaskService, 'accountRef' | 'summary' | 'config' | 'jobs' | 'list'>;
const emptyAccount = (): AccountState => ({ groups: {}, assignments: {} });
const stableId = (account: string, key: string) =>
  `char_${createHash('sha256')
    .update(JSON.stringify([account, key]))
    .digest('hex')
    .slice(0, 24)}`;
function store(reader: Reader) {
  return new GroupState(reader.config.dataDir, 'task-groups', (raw) => {
    const state = storedState.parse(raw);
    for (const [accountId, account] of Object.entries(state.accounts)) {
      for (const [key, group] of Object.entries(account.groups))
        if (
          group.id !== key ||
          group.normalized_name !== nameKey(group.name) ||
          key !== stableId(accountId, group.normalized_name)
        )
          throw new Error('Invalid group identity.');
      for (const target of Object.values(account.assignments))
        if (target !== null && !Object.hasOwn(account.groups, target)) throw new Error('Missing group.');
    }
    return state;
  });
}
function groupFor(state: AccountState, jobId: string): Group | undefined {
  const target = Object.hasOwn(state.assignments, jobId) ? state.assignments[jobId] : null;
  return target && Object.hasOwn(state.groups, target) ? state.groups[target] : undefined;
}
function groupView(group: Group | undefined) {
  return group ? { id: group.id, name: group.name, assigned_by: group.assigned_by } : null;
}
function history(reader: Reader, account: string): Record<string, unknown>[] {
  reader.jobs.recoverExpired();
  // One SELECT keeps this local inventory stable while another process inserts tasks.
  const jobs = reader.jobs.list(account, MAX_HISTORY + 1, 0);
  if (jobs.length > MAX_HISTORY)
    throw new TripoError(
      'TASK_HISTORY_TOO_LARGE',
      `Grouped history supports up to ${MAX_HISTORY} tasks. Use ordinary paginated task history for larger libraries.`,
    );
  return jobs.map((job) => reader.summary(job));
}

export async function listTaskGroups(reader: Reader, input: unknown): Promise<Record<string, unknown>> {
  const x = taskGroupListSchema.parse(input);
  const account = reader.accountRef(),
    guard = groupAccountGuard(reader, account);
  const state = (await store(reader).read()).accounts[account] ?? emptyAccount();
  guard();
  const jobs = history(reader, account);
  const groups = new Map<
    string,
    {
      id: string;
      name: string;
      total: number;
      active: number;
      statuses: Record<string, number>;
      latest_at: string;
    }
  >();
  let matched = 0;
  for (const job of jobs) {
    const status = String(job.state);
    if (x.statuses && !x.statuses.includes(status as z.infer<typeof states>)) continue;
    matched++;
    const group = groupFor(state, String(job.job_id)),
      key = group?.id ?? 'ungrouped';
    const summary = groups.get(key) ?? {
      id: key,
      name: group?.name ?? 'Ungrouped',
      total: 0,
      active: 0,
      statuses: {},
      latest_at: String(job.created_at),
    };
    summary.total++;
    if (active.has(status)) summary.active++;
    summary.statuses[status] = (summary.statuses[status] ?? 0) + 1;
    if (String(job.created_at) > summary.latest_at) summary.latest_at = String(job.created_at);
    groups.set(key, summary);
  }
  const all = [...groups.values()].sort(
    (a, b) => b.latest_at.localeCompare(a.latest_at) || a.id.localeCompare(b.id),
  );
  const rows = all.slice(x.offset, x.offset + x.limit);
  guard();
  return {
    groups: rows,
    total: all.length,
    matched_tasks: matched,
    scanned_tasks: jobs.length,
    offset: x.offset,
    next_offset: x.offset + rows.length < all.length ? x.offset + rows.length : null,
    account_scoped: true,
    local_only: true,
    paid_request_sent: false,
  };
}

export async function listTaskJobs(reader: Reader, input: unknown): Promise<Record<string, unknown>> {
  const x = taskListSchema.parse(input);
  const account = reader.accountRef(),
    guard = groupAccountGuard(reader, account);
  const state = (await store(reader).read()).accounts[account] ?? emptyAccount();
  guard();
  const filtered =
    x.character_group_id !== undefined ||
    x.kind !== undefined ||
    x.status !== undefined ||
    x.statuses !== undefined;
  let result: Record<string, unknown>;
  if (!filtered) {
    // Preserve existing pagination, expired-lease recovery and summary semantics.
    result = reader.list(x.limit, x.offset);
  } else {
    const selectedStatuses = x.statuses ?? (x.status ? [x.status] : undefined);
    const jobs = history(reader, account).filter((job) => {
      if (selectedStatuses && !selectedStatuses.includes(job.state as z.infer<typeof states>)) return false;
      if (x.kind && job.operation !== x.kind && job.task_type !== x.kind) return false;
      const group = groupFor(state, String(job.job_id));
      return !x.character_group_id || (group?.id ?? 'ungrouped') === x.character_group_id;
    });
    const rows = jobs.slice(x.offset, x.offset + x.limit);
    result = {
      jobs: rows,
      total: jobs.length,
      next_offset: x.offset + rows.length < jobs.length ? x.offset + rows.length : null,
    };
  }
  guard();
  return {
    ...result,
    jobs: (result.jobs as Record<string, unknown>[]).map((job) => ({
      ...job,
      character_group: groupView(groupFor(state, String(job.job_id))),
    })),
    offset: x.offset,
    account_scoped: true,
    local_only: true,
  };
}

export async function setTaskCharacter(reader: Reader, input: unknown): Promise<Record<string, unknown>> {
  const x = taskCharacterSetSchema.parse(input);
  const account = reader.accountRef(),
    guard = groupAccountGuard(reader, account);
  const job = reader.jobs.get(x.task_id);
  if (job.account_ref !== account)
    throw new TripoError('ACCOUNT_MISMATCH', 'Task belongs to another Studio account.');
  return await store(reader).update(guard, (state) => {
    const current = state.accounts[account] ?? emptyAccount();
    const groups = { ...current.groups },
      assignments = { ...current.assignments };
    let group: Group | undefined;
    if (x.character_name !== null) {
      const display = characterName.parse(normalizeName(x.character_name));
      const key = nameKey(display),
        groupKey = stableId(account, key);
      const now = new Date().toISOString();
      group = groups[groupKey] ?? {
        id: groupKey,
        name: display,
        normalized_name: key,
        assigned_by: 'manual',
        created_at: now,
        updated_at: now,
      };
      groups[groupKey] = group;
      assignments[job.job_id] = groupKey;
    } else assignments[job.job_id] = null;
    return {
      state: { ...state, accounts: { ...state.accounts, [account]: { groups, assignments } } },
      result: {
        task_id: job.job_id,
        character_group: groupView(group),
        account_scoped: true,
        local_only: true,
        paid_request_sent: false,
        input_hash_unchanged: reader.jobs.get(job.job_id).input_hash === job.input_hash,
      },
    };
  });
}

export function taskGroupTools(service: Dependency<TaskService>): ToolSpec[] {
  return [
    {
      name: 'ai_modeling_task_group_list',
      description:
        'List local character groups and task status counts for the authenticated account. Up to 5000 retained tasks; this optional CLI organization is not synchronized to Studio. No remote requests or credits.',
      schema: taskGroupListSchema,
      readOnly: true,
      run: async (input) => await listTaskGroups(resolveDependency(service), input),
    },
    {
      name: 'ai_modeling_task_character_set',
      description:
        'Assign one exact local task to a character group, or remove it with character_name:null. Changes only local labels; frozen Studio input, task identity, descendants and billing remain unchanged. No automatic inheritance or remote request.',
      schema: taskCharacterSetSchema,
      readOnly: false,
      run: async (input) => await setTaskCharacter(resolveDependency(service), input),
    },
  ];
}
