/** Malformed or changing inventory responses cannot silently become a complete empty asset library. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { StudioClient } from '../studio/api/client.ts';
import { StudioGateway } from '../studio/api/gateway.ts';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { MemoryLinks } from '../studio/auth/artifact-links.ts';

const session = {
  accountRef: 'controlled-account',
  cookie: 'controlled-cookie',
  deviceId: 'controlled-device',
  importedAt: '2026-11-28T00:00:00Z',
};
function fixture(respond: () => unknown) {
  const store = new MemoryCredentials(session);
  let reads = 0;
  const client = new StudioClient(store, async () => {
    reads++;
    return Response.json({ code: 0, data: respond() });
  });
  return { store, studio: new StudioGateway(client, [], new MemoryLinks()), reads: () => reads };
}

test('asset lists reject missing, malformed, oversized and duplicate response collections', async () => {
  for (const kind of ['model', 'image'] as const) {
    const field = kind === 'model' ? 'projects' : 'assets';
    const row = kind === 'model' ? { id: 'selected' } : { asset_id: 'selected' };
    for (const value of [
      undefined,
      null,
      {},
      'not-an-array',
      [row, row],
      [row, { ...row, id: 'second', asset_id: 'second' }, { ...row, id: 'third', asset_id: 'third' }],
    ]) {
      const f = fixture(() => ({ [field]: value }));
      await assert.rejects(f.studio.assets(kind, 0, 2), { code: 'CONTRACT_CHANGED' });
      assert.equal(f.reads(), 1);
    }
  }
});

test('model continuation advances by served records and does not declare an unknown total complete', async () => {
  for (const total of [undefined, 20]) {
    const f = fixture(() => ({
      projects: [{ id: 'one' }, { id: 'two' }],
      ...(total === undefined ? {} : { total }),
    }));
    const result = await f.studio.assets('model', 4, 10);
    assert.equal(result.next_offset, 6);
    assert.equal(result.total, total);
  }
  const empty = fixture(() => ({ projects: [] }));
  assert.equal((await empty.studio.assets('model', 6, 10)).next_offset, null);
});

test('invalid and contradictory model totals fail instead of hiding unreturned records', async () => {
  for (const total of ['20', -1, 1.5, 0, Number.MAX_SAFE_INTEGER + 1]) {
    const f = fixture(() => ({ projects: [{ id: 'one' }], total }));
    await assert.rejects(f.studio.assets('model', 0, 10), { code: 'CONTRACT_CHANGED' });
  }
  const f = fixture(() => ({ projects: [], total: 20 }));
  await assert.rejects(f.studio.assets('model', 0, 10), { code: 'CONTRACT_CHANGED' });
});

test('model inventory does not return the old account response after the account changed', async () => {
  const f = fixture(() => {
    f.store.save({ ...session, accountRef: 'different-account' });
    return { projects: [{ id: 'one' }], total: 1 };
  });
  await assert.rejects(f.studio.assets('model', 0, 10), { code: 'ACCOUNT_MISMATCH' });
});

test('overlapping image pages are rejected instead of returning duplicate selection identities', async () => {
  let page = 0;
  const f = fixture(() => ({
    assets: (++page === 1 ? ['one', 'two'] : ['two', 'three']).map((asset_id) => ({ asset_id })),
  }));
  await assert.rejects(f.studio.assets('image', 1, 2), { code: 'ASSET_LIST_CHANGED' });
  assert.equal(f.reads(), 2);
});

test('model and image inventory validate pagination before opening account state', async () => {
  const client = new StudioClient({
    load: () => assert.fail('Invalid pagination must not open account state.'),
    save: () => assert.fail(),
    clear: () => assert.fail(),
  });
  const studio = new StudioGateway(client, [], new MemoryLinks());
  for (const kind of ['model', 'image'] as const)
    for (const [offset, limit] of [
      [-1, 20],
      [1000001, 20],
      [1.5, 20],
      [0, 0],
      [0, 101],
    ])
      await assert.rejects(studio.assets(kind, offset!, limit!), { code: 'INVALID_INPUT' });
});

test('missing sessions can be restored before model or image inventory freezes its account', async () => {
  for (const kind of ['model', 'image'] as const) {
    const store = new MemoryCredentials();
    let logins = 0;
    let reads = 0;
    const client = new StudioClient(
      store,
      async () => {
        reads++;
        return Response.json({
          code: 0,
          data: kind === 'model' ? { projects: [], total: 0 } : { assets: [] },
        });
      },
      undefined,
      async () => {
        logins++;
        store.save(session);
      },
    );
    const result = await new StudioGateway(client, [], new MemoryLinks()).assets(kind, 0, 20);
    assert.deepEqual(result.assets, []);
    assert.equal(logins, 1);
    assert.equal(reads, 1);
  }
});
