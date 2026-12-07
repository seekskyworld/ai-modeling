/**
 * Local asset-library groups.
 *
 * This local extension takes organizational ideas from the third-party
 * tripo-studio-plugin workbench. It is not a native Studio folder API and does
 * not synchronize with that plugin or the website. Catalog reads are bound to
 * one account; group writes stay in the data directory and never mutate Studio.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TaskService } from '../core/service.ts';
import type { StudioReads, ToolSpec } from '../commands.ts';
import { resolveDependency, type Dependency } from '../tool-dependencies.ts';
import { id } from '../../studio/contracts/primitives.ts';
import { object, TripoError } from '../../studio/contracts/errors.ts';
import { GroupState, groupAccountGuard } from '../storage/group-state.ts';

const MAX_CATALOG_ASSETS = 5000;
const MAX_CATALOG_PAGES = 100;
const MAX_PAGE = 200;
const groupId = z.string().regex(/^asset_group_[A-Za-z0-9-]{1,100}$/);
const assetRef = z.union([z.object({ project_id: id }).strict(), z.object({ asset_id: id }).strict()]);
const assets = z
  .array(assetRef)
  .max(500)
  .describe('Selected existing model project_id or image asset_id references.');
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // eslint-disable-next-line no-control-regex -- reject control characters in persisted display names
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), 'Group names cannot contain control characters.');
const page = {
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(MAX_PAGE).default(100),
};
const search = z.string().trim().max(1000).default('');

export const assetGroupListSchema = z
  .object({
    ...page,
    search,
    include_empty: z.boolean().default(true),
    refresh: z.boolean().default(false),
  })
  .strict();

export const assetGroupAssetsSchema = z
  .object({
    group_id: z.union([groupId, z.literal('ungrouped')]),
    type: z.enum(['all', 'model', 'image']).default('all'),
    ...page,
    search,
    refresh: z.boolean().default(false),
  })
  .strict();

export const assetGroupCreateSchema = z.object({ name, assets: assets.optional().default([]) }).strict();

export const assetGroupSetSchema = z
  .object({ group_id: z.union([groupId, z.null()]), assets: assets.min(1) })
  .strict()
  .refine((value) => value.group_id !== 'ungrouped', 'Use null to remove membership.');

export const assetGroupRenameSchema = z.object({ group_id: groupId, name }).strict();

type AssetRef = z.infer<typeof assetRef>;
type AssetRow = Record<string, unknown> & { kind: 'model' | 'image'; key: string };
type Group = {
  id: string;
  name: string;
  normalized_name: string;
  created_at: string;
  updated_at: string;
};
type AccountState = { groups: Record<string, Group>; assignments: Record<string, string | null> };
type State = { version: 1; accounts: Record<string, AccountState> };
type CatalogReader = Pick<StudioReads, 'assets'>;

const emptyAccount = (): AccountState => ({ groups: {}, assignments: {} });

function normalizeName(value: string): { display: string; key: string } {
  const display = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  return { display, key: display.toLocaleLowerCase('en-US') };
}

function referenceKey(value: AssetRef): string {
  return 'project_id' in value ? `project_id:${value.project_id}` : `asset_id:${value.asset_id}`;
}

function readReference(value: unknown): AssetRef | undefined {
  const parsed = assetRef.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseState(value: unknown): State {
  const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new TripoError('LOCAL_STATE_INVALID', 'The asset-group state contains an invalid object.');
    return value as Record<string, unknown>;
  };
  const root = record(value);
  if (root.version !== 1)
    throw new TripoError(
      'LOCAL_STATE_INVALID',
      'The asset-group state is unreadable; preserve it before repair.',
    );
  const accounts: State['accounts'] = Object.create(null);
  for (const [account, raw] of Object.entries(record(root.accounts))) {
    const row = record(raw);
    const groups: AccountState['groups'] = {};
    const rawGroups = record(row.groups);
    for (const [idValue, groupRaw] of Object.entries(rawGroups)) {
      const parsedId = groupId.safeParse(idValue);
      const group = record(groupRaw);
      const parsedName = name.safeParse(group.name);
      if (
        !parsedId.success ||
        !parsedName.success ||
        group.id !== idValue ||
        typeof group.created_at !== 'string' ||
        !Number.isFinite(Date.parse(group.created_at)) ||
        typeof group.updated_at !== 'string' ||
        !Number.isFinite(Date.parse(group.updated_at))
      )
        throw new TripoError('LOCAL_STATE_INVALID', 'The asset-group state contains an invalid group.');
      const normalized = normalizeName(parsedName.data);
      if (normalized.key !== group.normalized_name)
        throw new TripoError('LOCAL_STATE_INVALID', 'The asset-group name identity is inconsistent.');
      groups[idValue] = {
        id: idValue,
        name: normalized.display,
        normalized_name: normalized.key,
        created_at: group.created_at,
        updated_at: group.updated_at,
      };
    }
    const assignments: AccountState['assignments'] = Object.create(null);
    for (const [asset, group] of Object.entries(record(row.assignments))) {
      const separator = asset.indexOf(':');
      const namespace = asset.slice(0, separator);
      const reference = readReference({ [namespace]: asset.slice(separator + 1) });
      if (
        !reference ||
        (group !== null &&
          (typeof group !== 'string' || !groupId.safeParse(group).success || !Object.hasOwn(groups, group)))
      )
        throw new TripoError('LOCAL_STATE_INVALID', 'The asset-group state contains an invalid assignment.');
      assignments[asset] = group;
    }
    accounts[account] = { groups, assignments };
  }
  return { version: 1, accounts };
}

function groupStore(dataDir: string): GroupState<State> {
  return new GroupState(dataDir, 'asset-groups', parseState);
}

function catalogContinuation(
  kind: AssetRow['kind'],
  response: Record<string, unknown>,
  offset: number,
  count: number,
  total: number | undefined,
): { next: number | null; total: number | undefined } {
  const served = offset + count;
  if (response.total !== undefined) {
    if (
      typeof response.total !== 'number' ||
      !Number.isSafeInteger(response.total) ||
      response.total < served
    )
      throw new TripoError('CONTRACT_CHANGED', `Studio returned an invalid ${kind} asset total.`);
    if (total !== undefined && total !== response.total)
      throw new TripoError('ASSET_LIST_CHANGED', 'Studio asset totals changed during traversal.');
    total = response.total;
  }
  if (total !== undefined && served > total)
    throw new TripoError('CONTRACT_CHANGED', `Studio returned more ${kind} assets than its stated total.`);
  const next = response.next_offset;
  if (next === null) {
    if (total !== undefined && total !== served)
      throw new TripoError('CONTRACT_CHANGED', `Studio ended its ${kind} catalog before its stated total.`);
    return { next: null, total };
  }
  if (!count || !Number.isSafeInteger(next) || next !== served)
    throw new TripoError('CONTRACT_CHANGED', `Studio returned an invalid ${kind} asset continuation.`);
  return { next: served, total };
}

async function catalog(
  reader: CatalogReader,
  refresh: boolean,
  guard: () => void,
  accountRef: string,
): Promise<AssetRow[]> {
  // The reader currently has no cache. Keep refresh in the public contract so
  // the CLI/MCP shape matches the workbench and can adopt one later safely.
  void refresh;
  const result: AssetRow[] = [];
  const seen = new Set<string>();
  for (const kind of ['model', 'image'] as const) {
    let offset = 0;
    let total: number | undefined;
    let complete = false;
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      guard();
      const response = object(await reader.assets(kind, offset, 100, accountRef));
      guard();
      const rows = response.assets;
      if (!Array.isArray(rows) || rows.length > 100)
        throw new TripoError('CONTRACT_CHANGED', `Studio returned an invalid ${kind} asset page.`);
      for (const raw of rows) {
        const row = object(raw);
        const ref = kind === 'model' ? { project_id: row.project_id } : { asset_id: row.asset_id };
        const parsed = readReference(ref);
        if (!parsed)
          throw new TripoError('CONTRACT_CHANGED', `Studio returned an invalid ${kind} asset identity.`);
        const key = referenceKey(parsed);
        if (seen.has(key))
          throw new TripoError('ASSET_LIST_CHANGED', 'Studio returned duplicate asset identities.');
        seen.add(key);
        result.push({ ...row, kind, key });
        if (result.length > MAX_CATALOG_ASSETS)
          throw new TripoError(
            'ASSET_LIST_TOO_LARGE',
            `Asset grouping is limited to ${MAX_CATALOG_ASSETS} current assets.`,
          );
      }
      const continuation = catalogContinuation(kind, response, offset, rows.length, total);
      total = continuation.total;
      if (continuation.next === null) {
        complete = true;
        break;
      }
      offset = continuation.next;
    }
    if (!complete)
      throw new TripoError(
        'ASSET_LIST_INCOMPLETE',
        `Studio ${kind} catalog did not end within ${MAX_CATALOG_PAGES} pages; no complete group count is available.`,
      );
  }
  guard();
  return result;
}

function currentAccount(state: State, account: string): AccountState {
  return Object.hasOwn(state.accounts, account) ? state.accounts[account]! : emptyAccount();
}

function assertGroup(account: AccountState, value: string): Group {
  const group = account.groups[value];
  if (!group)
    throw new TripoError('GROUP_NOT_FOUND', 'The selected asset group does not exist in this account.');
  return group;
}

function matchSearch(asset: AssetRow, query: string): boolean {
  if (!query) return true;
  const searchable = [asset.name, object(asset.input).prompt, object(asset.input).prompt_text, asset.key]
    .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
    .join(' ')
    .toLocaleLowerCase('en-US');
  return searchable.includes(query.toLocaleLowerCase('en-US'));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function createdTime(value: unknown): number {
  // Inventory summaries can carry ISO dates or Unix seconds/milliseconds.
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)
        ? Number(value)
        : NaN;
  if (Number.isFinite(numeric)) return Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric;
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function groupView(group: Group, members: AssetRow[]): Record<string, unknown> {
  const modelCount = members.filter((asset) => asset.kind === 'model').length;
  const imageCount = members.filter((asset) => asset.kind === 'image').length;
  return {
    id: group.id,
    name: group.name,
    model_count: modelCount,
    image_count: imageCount,
    total: members.length,
  };
}

function uniqueReferences(values: AssetRef[]): AssetRef[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = referenceKey(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function selectedAssets(catalogRows: AssetRow[], refs: AssetRef[]): AssetRow[] {
  const available = new Map(catalogRows.map((asset) => [asset.key, asset]));
  const selected: AssetRow[] = [];
  for (const ref of uniqueReferences(refs)) {
    const row = available.get(referenceKey(ref));
    if (!row)
      throw new TripoError(
        'ASSET_NOT_FOUND',
        `The selected asset is not present in the current Studio account: ${referenceKey(ref)}.`,
      );
    selected.push(row);
  }
  return selected;
}

export async function listAssetGroups(
  service: TaskService,
  reader: CatalogReader,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = assetGroupListSchema.parse(input);
  const accountRef = service.accountRef();
  const guard = groupAccountGuard(service, accountRef);
  const [state, rows] = await Promise.all([
    groupStore(service.config.dataDir).read(),
    catalog(reader, x.refresh, guard, accountRef),
  ]);
  guard();
  const account = currentAccount(state, accountRef);
  const groups = Object.values(account.groups)
    .map((group) =>
      groupView(
        group,
        rows.filter((asset) => account.assignments[asset.key] === group.id),
      ),
    )
    .filter((group) => x.include_empty || Number(group.total) > 0)
    .filter(
      (group) =>
        !x.search ||
        String(group.name).toLocaleLowerCase('en-US').includes(x.search.toLocaleLowerCase('en-US')),
    )
    .sort(
      (a, b) =>
        compareText(normalizeName(String(a.name)).key, normalizeName(String(b.name)).key) ||
        compareText(String(a.id), String(b.id)),
    );
  const pageRows = groups.slice(x.offset, x.offset + x.limit);
  guard();
  return {
    groups: pageRows,
    total: groups.length,
    offset: x.offset,
    next_offset: x.offset + pageRows.length < groups.length ? x.offset + pageRows.length : null,
    account_scoped: true,
    local_only: true,
  };
}

export async function listAssetGroupAssets(
  service: TaskService,
  reader: CatalogReader,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = assetGroupAssetsSchema.parse(input);
  const accountRef = service.accountRef();
  const guard = groupAccountGuard(service, accountRef);
  const [state, rows] = await Promise.all([
    groupStore(service.config.dataDir).read(),
    catalog(reader, x.refresh, guard, accountRef),
  ]);
  guard();
  const account = currentAccount(state, accountRef);
  const group = x.group_id === 'ungrouped' ? undefined : assertGroup(account, x.group_id);
  const filtered = rows
    .filter((asset) => (x.type === 'all' || asset.kind === x.type) && matchSearch(asset, x.search))
    .filter((asset) =>
      group ? account.assignments[asset.key] === group.id : !account.assignments[asset.key],
    )
    .sort((a, b) => createdTime(b.create_time) - createdTime(a.create_time) || compareText(a.key, b.key));
  const pageRows = filtered.slice(x.offset, x.offset + x.limit).map((asset) => {
    const summary = Object.fromEntries(Object.entries(asset).filter(([key]) => key !== 'key'));
    return { ...summary, group: group ? { id: group.id, name: group.name } : null };
  });
  guard();
  return {
    group: group ? { id: group.id, name: group.name } : { id: 'ungrouped', name: 'Ungrouped' },
    assets: pageRows,
    total: filtered.length,
    offset: x.offset,
    next_offset: x.offset + pageRows.length < filtered.length ? x.offset + pageRows.length : null,
    account_scoped: true,
    local_only: true,
  };
}

export async function createAssetGroup(
  service: TaskService,
  reader: CatalogReader,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = assetGroupCreateSchema.parse(input);
  const accountRef = service.accountRef();
  const guard = groupAccountGuard(service, accountRef);
  const rows = await catalog(reader, false, guard, accountRef);
  const selected = selectedAssets(rows, x.assets);
  const normalized = normalizeName(x.name);
  return await groupStore(service.config.dataDir).update(guard, (state) => {
    const account = currentAccount(state, accountRef);
    const existing = Object.values(account.groups).find((group) => group.normalized_name === normalized.key);
    const now = new Date().toISOString();
    const group = existing ?? {
      id: `asset_group_${randomUUID()}`,
      name: normalized.display,
      normalized_name: normalized.key,
      created_at: now,
      updated_at: now,
    };
    const updated = { ...group, updated_at: now };
    const nextAccount: AccountState = {
      groups: { ...account.groups, [group.id]: updated },
      assignments: { ...account.assignments },
    };
    for (const asset of selected) nextAccount.assignments[asset.key] = group.id;
    const next = { ...state, accounts: { ...state.accounts, [accountRef]: nextAccount } };
    return {
      state: next,
      result: {
        group: groupView(
          updated,
          rows.filter((asset) => nextAccount.assignments[asset.key] === group.id),
        ),
        assigned: selected.length,
        reused: Boolean(existing),
        account_scoped: true,
        local_only: true,
        paid_request_sent: false,
      },
    };
  });
}

export async function setAssetGroup(
  service: TaskService,
  reader: CatalogReader,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = assetGroupSetSchema.parse(input);
  const accountRef = service.accountRef();
  const guard = groupAccountGuard(service, accountRef);
  const rows = await catalog(reader, false, guard, accountRef);
  const selected = selectedAssets(rows, x.assets);
  return await groupStore(service.config.dataDir).update(guard, (state) => {
    const account = currentAccount(state, accountRef);
    const group = x.group_id === null ? undefined : assertGroup(account, x.group_id);
    const nextAccount: AccountState = {
      groups: { ...account.groups },
      assignments: { ...account.assignments },
    };
    for (const asset of selected) nextAccount.assignments[asset.key] = group?.id ?? null;
    return {
      state: { ...state, accounts: { ...state.accounts, [accountRef]: nextAccount } },
      result: {
        group: group ? { id: group.id, name: group.name } : null,
        assigned: selected.length,
        account_scoped: true,
        local_only: true,
        paid_request_sent: false,
      },
    };
  });
}

export async function renameAssetGroup(
  service: TaskService,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = assetGroupRenameSchema.parse(input);
  const accountRef = service.accountRef();
  const guard = groupAccountGuard(service, accountRef);
  const normalized = normalizeName(x.name);
  return await groupStore(service.config.dataDir).update(guard, (state) => {
    const account = currentAccount(state, accountRef);
    const group = assertGroup(account, x.group_id);
    if (
      Object.values(account.groups).some(
        (other) => other.id !== group.id && other.normalized_name === normalized.key,
      )
    )
      throw new TripoError('GROUP_NAME_CONFLICT', 'Another asset group already uses this name.');
    const now = new Date().toISOString();
    const updated = { ...group, name: normalized.display, normalized_name: normalized.key, updated_at: now };
    const nextAccount = {
      groups: { ...account.groups, [group.id]: updated },
      assignments: { ...account.assignments },
    };
    return {
      state: { ...state, accounts: { ...state.accounts, [accountRef]: nextAccount } },
      result: {
        group: { id: updated.id, name: updated.name },
        account_scoped: true,
        local_only: true,
        paid_request_sent: false,
      },
    };
  });
}

export function assetGroupTools(
  service: Dependency<TaskService>,
  reader: Dependency<CatalogReader>,
): ToolSpec[] {
  return [
    {
      name: 'ai_modeling_asset_group_list',
      description:
        'List local asset-library groups for the authenticated Studio account, including model/image counts and empty groups. This CLI extension is inspired by a third-party plugin workbench; it does not synchronize with Studio folders or that plugin. State is scoped to the data directory and account; no Studio writes or credits.',
      schema: assetGroupListSchema,
      readOnly: true,
      run: async (input: Record<string, unknown>) =>
        await listAssetGroups(resolveDependency(service), resolveDependency(reader), input),
    },
    {
      name: 'ai_modeling_asset_group_assets',
      description:
        'List current Studio model/image assets assigned to one local asset group or ungrouped assets. Results are account-bound, paginated and read-only; use project_id or asset_id from this result for later downloads or edits.',
      schema: assetGroupAssetsSchema,
      readOnly: true,
      run: async (input: Record<string, unknown>) =>
        await listAssetGroupAssets(resolveDependency(service), resolveDependency(reader), input),
    },
    {
      name: 'ai_modeling_asset_group_create',
      description:
        'Create or reuse a local asset-library group and optionally assign existing model/image assets. Membership is saved atomically in the local data directory, never sends a Studio write and never consumes credits.',
      schema: assetGroupCreateSchema,
      readOnly: false,
      run: async (input: Record<string, unknown>) =>
        await createAssetGroup(resolveDependency(service), resolveDependency(reader), input),
    },
    {
      name: 'ai_modeling_asset_group_set',
      description:
        'Move selected existing model/image assets into a local asset group, or pass group_id:null to remove membership. Every asset is validated against the current account catalog before one atomic local update; no Studio write or credits.',
      schema: assetGroupSetSchema,
      readOnly: false,
      run: async (input: Record<string, unknown>) =>
        await setAssetGroup(resolveDependency(service), resolveDependency(reader), input),
    },
    {
      name: 'ai_modeling_asset_group_rename',
      description:
        'Rename a local asset-library group while retaining its ID and members. Names are normalized and must be unique within the authenticated account; no Studio asset or task metadata is changed.',
      schema: assetGroupRenameSchema,
      readOnly: false,
      run: async (input: Record<string, unknown>) =>
        await renameAssetGroup(resolveDependency(service), input),
    },
  ];
}
