import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { lock } from 'proper-lockfile';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { MemoryLinks } from '../studio/auth/artifact-links.ts';
import { StudioClient } from '../studio/api/client.ts';
import { StudioGateway } from '../studio/api/gateway.ts';
import { callTool } from '../cli/commands.ts';
import {
  assetGroupCreateSchema,
  assetGroupTools,
  createAssetGroup,
  renameAssetGroup,
} from '../cli/assets/groups.ts';
import { fixture } from './helpers.ts';

function catalog() {
  return {
    assets: async (kind: 'model' | 'image') => ({
      assets:
        kind === 'model'
          ? [{ project_id: 'model-1', name: 'Blue robot', create_time: '2026-11-30T00:00:00Z' }]
          : [{ asset_id: 'image-1', name: 'Robot reference', create_time: '2026-11-29T00:00:00Z' }],
      next_offset: null,
    }),
  };
}

function resultValue(value: {
  isError?: boolean;
  structuredContent: Record<string, unknown>;
}): Record<string, unknown> {
  assert.notEqual(value.isError, true, JSON.stringify(value.structuredContent));
  return value.structuredContent.result as Record<string, unknown>;
}

test('asset groups provide account-scoped local membership without Studio writes', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    const created = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_create', {
        name: '  Robot   Character ',
        assets: [{ project_id: 'model-1' }, { asset_id: 'image-1' }],
      }),
    );
    const group = created.group as Record<string, unknown>;
    assert.match(String(group.id), /^asset_group_/);
    assert.equal(group.name, 'Robot Character');
    assert.equal(group.model_count, 1);
    assert.equal(group.image_count, 1);
    assert.equal(created.assigned, 2);
    assert.equal(created.paid_request_sent, false);

    const listed = resultValue(await callTool(tools, 'ai_modeling_asset_group_list', {}));
    assert.equal(listed.total, 1);
    assert.deepEqual((listed.groups as Record<string, unknown>[])[0], {
      id: group.id,
      name: 'Robot Character',
      model_count: 1,
      image_count: 1,
      total: 2,
    });

    const members = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_assets', { group_id: group.id }),
    );
    assert.equal(members.total, 2);
    assert.deepEqual(
      (members.assets as Record<string, unknown>[]).map((asset) => asset.project_id ?? asset.asset_id).sort(),
      ['image-1', 'model-1'],
    );

    const renamed = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_rename', { group_id: group.id, name: 'Robot v2' }),
    );
    assert.deepEqual(renamed.group, { id: group.id, name: 'Robot v2' });

    const removed = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_set', {
        group_id: null,
        assets: [{ project_id: 'model-1' }],
      }),
    );
    assert.equal(removed.group, null);
    const loose = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_assets', { group_id: 'ungrouped', type: 'model' }),
    );
    assert.deepEqual(
      (loose.assets as Record<string, unknown>[]).map((asset) => asset.project_id),
      ['model-1'],
    );
  } finally {
    f.jobs.close();
  }
});

test('empty groups survive both CLI preprocessing and structured tool validation', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    for (const assets of [undefined, []]) {
      const created = resultValue(
        await callTool(tools, 'ai_modeling_asset_group_create', { name: 'Empty', assets }),
      );
      assert.equal((created.group as Record<string, unknown>).total, 0);
      assert.equal(created.assigned, 0);
    }
    const parsed = assetGroupCreateSchema.parse({ name: 'CLI empty', assets: [] });
    const created = await createAssetGroup(f.service, catalog(), parsed);
    assert.equal((created.group as Record<string, unknown>).total, 0);
    const emptySet = await callTool(tools, 'ai_modeling_asset_group_set', { group_id: null, assets: [] });
    assert.equal(emptySet.isError, true);
  } finally {
    f.jobs.close();
  }
});

test('asset group reads leave an unused data directory untouched', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    resultValue(await callTool(tools, 'ai_modeling_asset_group_list', {}));
    resultValue(await callTool(tools, 'ai_modeling_asset_group_assets', { group_id: 'ungrouped' }));
    await assert.rejects(stat(path.join(f.dir, 'asset-groups')), { code: 'ENOENT' });
  } finally {
    f.jobs.close();
  }
});

test('concurrent first group writes preserve every group and reuse one normalized identity', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        callTool(tools, 'ai_modeling_asset_group_create', {
          name: `Group ${index}`,
          assets: [{ project_id: 'model-1' }],
        }),
      ),
    );
    created.forEach(resultValue);
    const reused = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        callTool(tools, 'ai_modeling_asset_group_create', {
          name: index % 2 ? 'Shared' : '  SHARED  ',
          assets: [{ asset_id: 'image-1' }],
        }),
      ),
    );
    assert.equal(
      new Set(reused.map((value) => (resultValue(value).group as Record<string, unknown>).id)).size,
      1,
    );
    const listed = resultValue(await callTool(tools, 'ai_modeling_asset_group_list', {}));
    assert.equal(listed.total, 13);
    assert.deepEqual(await readdir(path.join(f.dir, 'asset-groups')), ['state.json']);
  } finally {
    f.jobs.close();
  }
});

test('reusing a normalized group returns its complete membership and preserves its saved display name', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    const first = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_create', {
        name: 'Robot',
        assets: [{ project_id: 'model-1' }],
      }),
    );
    const reused = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_create', {
        name: ' ROBOT ',
        assets: [{ asset_id: 'image-1' }, { asset_id: 'image-1' }],
      }),
    );
    assert.equal(reused.reused, true);
    assert.equal(reused.assigned, 1);
    assert.deepEqual(reused.group, { ...(first.group as Record<string, unknown>), image_count: 1, total: 2 });
    const listed = resultValue(await callTool(tools, 'ai_modeling_asset_group_list', {}));
    assert.deepEqual((listed.groups as unknown[])[0], reused.group);
  } finally {
    f.jobs.close();
  }
});

test('switching accounts between catalog pages rejects reads and membership writes without changing state', async () => {
  const f = await fixture();
  try {
    const session = f.service.credentials.load()!;
    const originalTools = assetGroupTools(f.service, catalog());
    const created = resultValue(
      await callTool(originalTools, 'ai_modeling_asset_group_create', {
        name: 'Original',
        assets: [{ project_id: 'model-1' }],
      }),
    );
    const groupId = (created.group as Record<string, unknown>).id;
    const file = path.join(f.dir, 'asset-groups', 'state.json');
    const before = await readFile(file, 'utf8');
    for (const [tool, input] of [
      ['ai_modeling_asset_group_list', {}],
      ['ai_modeling_asset_group_assets', { group_id: 'ungrouped' }],
      ['ai_modeling_asset_group_create', { name: 'Foreign', assets: [{ asset_id: 'image-1' }] }],
      ['ai_modeling_asset_group_set', { group_id: groupId, assets: [{ asset_id: 'image-1' }] }],
    ] as const) {
      f.service.credentials.save(session);
      const reader = {
        assets: async (kind: 'model' | 'image') => {
          if (kind === 'image') f.service.credentials.save({ ...session, accountRef: 'other-account' });
          return await catalog().assets(kind);
        },
      };
      const result = await callTool(assetGroupTools(f.service, reader), tool, input);
      assert.equal(result.isError, true, tool);
      assert.equal(
        (result.structuredContent.error as Record<string, unknown>).code,
        'ACCOUNT_MISMATCH',
        tool,
      );
      assert.equal(await readFile(file, 'utf8'), before);
    }
    f.service.credentials.save({ ...session, accountRef: 'other-account' });
    const foreign = resultValue(await callTool(originalTools, 'ai_modeling_asset_group_list', {}));
    assert.equal(foreign.total, 0);
  } finally {
    f.jobs.close();
  }
});

test('an account switch while waiting for the group lock prevents a rename from being committed', async () => {
  const f = await fixture();
  let release: (() => Promise<void>) | undefined;
  try {
    const tools = assetGroupTools(f.service, catalog());
    const created = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_create', {
        name: 'Keep original',
        assets: [{ project_id: 'model-1' }],
      }),
    );
    const directory = path.join(f.dir, 'asset-groups');
    const before = await readFile(path.join(directory, 'state.json'), 'utf8');
    release = await lock(directory);
    const pending = renameAssetGroup(f.service, {
      group_id: (created.group as Record<string, unknown>).id,
      name: 'Wrong account',
    });
    const rejected = assert.rejects(pending, { code: 'ACCOUNT_MISMATCH' });
    const session = f.service.credentials.load()!;
    f.service.credentials.save({ ...session, accountRef: 'other-account' });
    await release();
    release = undefined;
    await rejected;
    assert.equal(await readFile(path.join(directory, 'state.json'), 'utf8'), before);
    assert.deepEqual(await readdir(directory), ['state.json']);
  } finally {
    if (release) await release();
    f.jobs.close();
  }
});

test('real inventory clients pin the initial group account across A-to-B-to-A page switches', async () => {
  for (const switchedPage of ['none', 'model', 'image'] as const) {
    const f = await fixture();
    try {
      const original = { ...f.service.credentials.load()!, cookie: 'synthetic-account-a' };
      const foreign = { ...original, accountRef: 'other-account', cookie: 'synthetic-account-b' };
      const credentials = new MemoryCredentials(original);
      f.service.credentials = credentials;
      const fetchedAccounts: string[] = [];
      const client = new StudioClient(credentials, async (url, init) => {
        const route = new URL(String(url));
        const account =
          new Headers(init.headers).get('cookie') === 'ory_kratos_session=synthetic-account-a' ? 'a' : 'b';
        fetchedAccounts.push(account);
        if (route.pathname === '/v2/studio/assets/v2') {
          const offset = Number(route.searchParams.get('offset'));
          return Response.json({
            code: 0,
            data: { projects: [{ id: `${account}-model-${offset}` }], total: 2 },
          });
        }
        assert.equal(route.pathname, '/v2/studio/image/image_assets');
        return Response.json({ code: 0, data: { assets: [{ asset_id: `${account}-image` }] } });
      });
      const gateway = new StudioGateway(client, [], new MemoryLinks());
      const reader = {
        assets: async (kind: 'model' | 'image', offset: number, limit: number, expected?: string) => {
          // Simulate a concurrent credential update between the caller's account
          // guard and the real gateway's session load, then restore A before return.
          const switched =
            (switchedPage === 'model' && kind === 'model' && offset === 1) ||
            (switchedPage === 'image' && kind === 'image');
          if (switched) credentials.save(foreign);
          try {
            return await gateway.assets(kind, offset, limit, expected);
          } finally {
            if (switched) credentials.save(original);
          }
        },
      };
      const selected =
        switchedPage === 'model'
          ? [{ project_id: 'b-model-1' }]
          : switchedPage === 'image'
            ? [{ asset_id: 'b-image' }]
            : [{ project_id: 'a-model-0' }, { project_id: 'a-model-1' }, { asset_id: 'a-image' }];
      const result = await callTool(assetGroupTools(f.service, reader), 'ai_modeling_asset_group_create', {
        name: 'Initial account only',
        assets: selected,
      });
      assert.equal(credentials.load()!.accountRef, original.accountRef);
      if (switchedPage === 'none') {
        assert.equal((resultValue(result).group as Record<string, unknown>).total, 3);
      } else {
        assert.equal(result.isError, true, switchedPage);
        assert.equal(
          (result.structuredContent.error as Record<string, unknown>).code,
          'ACCOUNT_MISMATCH',
          switchedPage,
        );
        await assert.rejects(stat(path.join(f.dir, 'asset-groups')), { code: 'ENOENT' });
      }
      assert.ok(fetchedAccounts.length > 0);
      assert.ok(
        fetchedAccounts.every((account) => account === 'a'),
        'No request may be sent under account B.',
      );
    } finally {
      f.jobs.close();
    }
  }
});

test('invalid saved group structures are rejected without silently replacing previous data', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    const directory = path.join(f.dir, 'asset-groups');
    await mkdir(directory);
    const file = path.join(directory, 'state.json');
    for (const accounts of [
      [],
      { 'test-account': {} },
      { 'test-account': { groups: [], assignments: {} } },
      { 'test-account': { groups: {}, assignments: { 'asset_id:image-1': 'asset_group_missing' } } },
    ]) {
      const before = JSON.stringify({ version: 1, accounts });
      await writeFile(file, before);
      const result = await callTool(tools, 'ai_modeling_asset_group_create', {
        name: 'Do not repair',
        assets: [{ project_id: 'model-1' }],
      });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent.error as Record<string, unknown>).code, 'LOCAL_STATE_INVALID');
      assert.equal(await readFile(file, 'utf8'), before);
    }
  } finally {
    f.jobs.close();
  }
});

test('asset catalog bounds and continuations never report a partial traversal as complete', async () => {
  const f = await fixture();
  try {
    for (const [mode, expectedCode] of [
      ['overflow', 'ASSET_LIST_TOO_LARGE'],
      ['unterminated', 'ASSET_LIST_INCOMPLETE'],
      ['empty-next', 'CONTRACT_CHANGED'],
      ['skipped-offset', 'CONTRACT_CHANGED'],
      ['missing-next', 'CONTRACT_CHANGED'],
      ['total-mismatch', 'CONTRACT_CHANGED'],
      ['changed-total', 'ASSET_LIST_CHANGED'],
      ['duplicate-page', 'ASSET_LIST_CHANGED'],
    ] as const) {
      const reader = {
        assets: async (kind: 'model' | 'image', offset: number) => {
          if (kind === 'image') return { assets: [], next_offset: null };
          if (mode === 'empty-next') return { assets: [], next_offset: 1 };
          const count = mode === 'overflow' ? Math.min(100, 5001 - offset) : 1;
          const assets = Array.from({ length: count }, (_, index) => ({
            project_id: `model-${mode === 'duplicate-page' ? index : offset + index}`,
          }));
          if (mode === 'missing-next') return { assets };
          if (mode === 'total-mismatch') return { assets, next_offset: null, total: 2 };
          if (mode === 'changed-total') return { assets, next_offset: offset + count, total: 3 + offset };
          return { assets, next_offset: offset + count + (mode === 'skipped-offset' ? 1 : 0) };
        },
      };
      const result = await callTool(assetGroupTools(f.service, reader), 'ai_modeling_asset_group_assets', {
        group_id: 'ungrouped',
        limit: 1,
      });
      assert.equal(result.isError, true, mode);
      assert.equal((result.structuredContent.error as Record<string, unknown>).code, expectedCode, mode);
    }
    const reader = {
      assets: async (kind: 'model' | 'image', offset: number) => ({
        assets:
          kind === 'image'
            ? []
            : Array.from({ length: Math.min(100, 5000 - offset) }, (_, index) => ({
                project_id: `model-${offset + index}`,
              })),
        next_offset: kind === 'image' || offset === 5000 ? null : offset + 100,
      }),
    };
    const complete = resultValue(
      await callTool(assetGroupTools(f.service, reader), 'ai_modeling_asset_group_assets', {
        group_id: 'ungrouped',
        limit: 1,
      }),
    );
    assert.equal(complete.total, 5000);
    assert.equal(complete.next_offset, 1);
  } finally {
    f.jobs.close();
  }
});

test('asset pagination sorts numeric dates chronologically and breaks timestamp ties by stable identity', async () => {
  const f = await fixture();
  try {
    let reversed = false;
    const reader = {
      assets: async (kind: 'model' | 'image') => {
        const rows = [
          { project_id: 'a', create_time: 10 },
          { project_id: 'b', create_time: 10 },
          { project_id: 'older', create_time: 9 },
        ];
        return { assets: kind === 'image' ? [] : reversed ? rows.reverse() : rows, next_offset: null };
      },
    };
    const tools = assetGroupTools(f.service, reader);
    const first = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_assets', { group_id: 'ungrouped', limit: 1 }),
    );
    reversed = true;
    const second = resultValue(
      await callTool(tools, 'ai_modeling_asset_group_assets', {
        group_id: 'ungrouped',
        offset: first.next_offset,
        limit: 1,
      }),
    );
    assert.deepEqual(
      (first.assets as Record<string, unknown>[]).map((row) => row.project_id),
      ['a'],
    );
    assert.deepEqual(
      (second.assets as Record<string, unknown>[]).map((row) => row.project_id),
      ['b'],
    );
  } finally {
    f.jobs.close();
  }
});

test('asset group writes reject stale identities before changing local state', async () => {
  const f = await fixture();
  try {
    const tools = assetGroupTools(f.service, catalog());
    const created = resultValue(await callTool(tools, 'ai_modeling_asset_group_create', { name: 'Keep me' }));
    const groupId = String((created.group as Record<string, unknown>).id);
    const file = path.join(f.dir, 'asset-groups', 'state.json');
    const before = await readFile(file, 'utf8');
    const rejected = await callTool(tools, 'ai_modeling_asset_group_set', {
      group_id: groupId,
      assets: [{ project_id: 'model-1' }, { project_id: 'missing-model' }],
    });
    assert.equal(rejected.isError, true);
    assert.equal((rejected.structuredContent.error as Record<string, unknown>).code, 'ASSET_NOT_FOUND');
    assert.equal(await readFile(file, 'utf8'), before);
    const listed = resultValue(await callTool(tools, 'ai_modeling_asset_group_list', {}));
    assert.equal((listed.groups as Record<string, unknown>[])[0]!.total, 0);
  } finally {
    f.jobs.close();
  }
});
