/** Asset mutations must preserve the exact preflight identities; fixtures never access Studio. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { StudioClient } from '../studio/api/client.ts';
import { callResource, resources } from '../studio/api/resources.ts';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { object } from '../studio/contracts/errors.ts';

const session = {
  accountRef: 'controlled-account',
  cookie: 'controlled-cookie',
  deviceId: 'controlled-device',
  importedAt: '2026-11-28T00:00:00Z',
};
const spec = (name: string) => resources.find((item) => item.name === name)!;
function fixture(respond: (route: string, body: Record<string, unknown>, method: string) => unknown) {
  const store = new MemoryCredentials(session);
  const requests: { route: string; body: Record<string, unknown>; method: string }[] = [];
  const client = new StudioClient(store, async (url, init) => {
    const route = new URL(url).pathname;
    const body = object(init.body ? JSON.parse(String(init.body)) : undefined);
    const method = String(init.method);
    requests.push({ route, body, method });
    return Response.json({ code: 0, data: respond(route, body, method) });
  });
  return { client, store, requests };
}
const image = (asset_id: string, keys: string[]) => ({
  asset_id,
  status: 'success',
  output: { data: keys.map((key) => ({ key })) },
});

test('project deletion rejects a mismatched identity even when the returned project is owned', async () => {
  const f = fixture(() => ({ id: 'different-project', is_owner: true }));
  await assert.rejects(
    callResource(f.client, spec('project_delete'), { project_ids: ['selected-project'] }),
    {
      code: 'CONTRACT_CHANGED',
      certainty: 'not_submitted',
    },
  );
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]?.method, 'GET');
});

test('all selected projects are preflighted before a batch delete can write', async () => {
  const f = fixture((route) => ({
    id: route.endsWith('/second') ? 'second' : 'first',
    is_owner: true,
    ...(route.endsWith('/second') ? { running_operator: { operator_id: 'active' } } : {}),
  }));
  await assert.rejects(callResource(f.client, spec('project_delete'), { project_ids: ['first', 'second'] }), {
    code: 'PROJECT_BUSY',
  });
  assert.deepEqual(
    f.requests.map((row) => row.method),
    ['GET', 'GET'],
  );
});

test('duplicate asset mutation targets fail before any account access', async () => {
  for (const [name, input] of [
    ['project_delete', { project_ids: ['same', 'same'] }],
    [
      'image_delete',
      {
        items: [
          { asset_id: 'same', keys: ['one'] },
          { asset_id: 'same', keys: ['two'] },
        ],
      },
    ],
    ['image_delete', { items: [{ asset_id: 'same', keys: ['one', 'one'] }] }],
  ] as const) {
    const client = new StudioClient({
      load: () => assert.fail('Duplicate targets must fail before account access.'),
      save: () => assert.fail(),
      clear: () => assert.fail(),
    });
    await assert.rejects(callResource(client, spec(name), input), { name: 'ZodError' });
  }
});

test('image deletion reads every exact asset and preserves selected original keys and order', async () => {
  const input = {
    items: [
      { asset_id: 'first', keys: ['back', 'front'] },
      { asset_id: 'second', keys: ['only'] },
    ],
  };
  const f = fixture((route, body) =>
    route.endsWith('/get_image_asset')
      ? image(String(body.asset_id), body.asset_id === 'first' ? ['front', 'back', 'unselected'] : ['only'])
      : { accepted: true },
  );
  assert.deepEqual(await callResource(f.client, spec('image_delete'), input), { accepted: true });
  assert.deepEqual(
    f.requests.map((row) => row.route),
    ['/v2/studio/image/get_image_asset', '/v2/studio/image/get_image_asset', '/v2/studio/image/batch_delete'],
  );
  assert.deepEqual(f.requests.at(-1)?.body, input);
});

test('image deletion never substitutes a different asset, missing key, or empty selection for current outputs', async () => {
  for (const [detail, keys, code] of [
    [image('other', ['selected']), ['selected'], 'CONTRACT_CHANGED'],
    [image('selected-asset', ['other']), ['selected'], 'ASSET_CHANGED'],
    [image('selected-asset', ['selected']), [], 'ASSET_CHANGED'],
    [image('selected-asset', ['selected', 'selected']), ['selected'], 'CONTRACT_CHANGED'],
    [{ asset_id: 'selected-asset', status: 'success', output: { data: {} } }, [], 'CONTRACT_CHANGED'],
  ] as const) {
    const f = fixture(() => detail);
    await assert.rejects(
      callResource(f.client, spec('image_delete'), {
        items: [{ asset_id: 'selected-asset', keys }],
      }),
      { code, certainty: 'not_submitted' },
    );
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]?.route, '/v2/studio/image/get_image_asset');
  }
});

test('a stale later image blocks the entire delete batch before its single write', async () => {
  const f = fixture((_route, body) =>
    image(String(body.asset_id), body.asset_id === 'first' ? ['first-key'] : ['new-key']),
  );
  await assert.rejects(
    callResource(f.client, spec('image_delete'), {
      items: [
        { asset_id: 'first', keys: ['first-key'] },
        { asset_id: 'second', keys: ['stale-key'] },
      ],
    }),
    { code: 'ASSET_CHANGED' },
  );
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every((row) => row.route.endsWith('/get_image_asset')));
});

test('an explicitly empty image output list retains the website empty-output deletion shape', async () => {
  const input = { items: [{ asset_id: 'empty', keys: [] }] };
  const f = fixture((route) => (route.endsWith('/get_image_asset') ? image('empty', []) : {}));
  await callResource(f.client, spec('image_delete'), input);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests.at(-1)?.body, input);
});

test('image preflight cannot continue after switching to another account', async () => {
  const f = fixture((_route, body) => {
    f.store.save({ ...session, accountRef: 'other-account' });
    return image(String(body.asset_id), ['key']);
  });
  await assert.rejects(
    callResource(f.client, spec('image_delete'), {
      items: [{ asset_id: 'selected', keys: ['key'] }],
    }),
    { code: 'ACCOUNT_MISMATCH' },
  );
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]?.route, '/v2/studio/image/get_image_asset');
});

test('an unknown image delete receipt is never automatically resent or reported as verified', async () => {
  let writes = 0;
  const f = fixture((route, body) => {
    if (route.endsWith('/get_image_asset')) return image(String(body.asset_id), ['key']);
    writes++;
    throw new Error('Controlled lost write response');
  });
  await assert.rejects(
    callResource(f.client, spec('image_delete'), {
      items: [{ asset_id: 'selected', keys: ['key'] }],
    }),
    { code: 'NETWORK_ERROR', certainty: 'unknown' },
  );
  assert.equal(writes, 1);
});

test('collection actions preserve the exact gallery identifier and require a separate state read', async () => {
  const f = fixture(() => ({ accepted: true }));
  for (const name of ['gallery_collect', 'gallery_uncollect']) {
    const result = await callResource(f.client, spec(name), { id: 'selected-gallery-model' });
    assert.deepEqual(result, { accepted: true });
  }
  assert.deepEqual(f.requests, [
    { route: '/v2/studio/gallery/collect', method: 'POST', body: { id: 'selected-gallery-model' } },
    { route: '/v2/studio/gallery/collect', method: 'DELETE', body: { id: 'selected-gallery-model' } },
  ]);
});
