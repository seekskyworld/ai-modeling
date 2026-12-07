/** Synthetic reads prove route construction and account/identity guards, not live guest access. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { StudioClient } from '../studio/api/client.ts';
import { callCanvas, canvasResources } from '../studio/api/canvas.ts';
import { canvasShareLinkSchema, inspectCanvasShareLink } from '../studio/api/canvas-share.ts';
import { buildProgram } from '../cli/compat/program.ts';
import { resourceInput } from '../cli/compat/resource-options.ts';
import { object } from '../studio/contracts/errors.ts';

type RecordValue = Record<string, unknown>;
type Edit = (method: string, value: RecordValue, count: number, credentials: MemoryCredentials) => void;
const spec = canvasResources.find((entry) => entry.name === 'share_link')!;
const project = () => ({
  projectId: 'project:fixture',
  canvasId: 'canvas-fixture',
  visibility: 'VISIBILITY_PRIVATE',
  name: 'Unrelated private name',
  inviteCode: 'unrelated-referral',
  signedUrl: 'https://example.invalid/private?signature=synthetic',
});

function fixture(edit?: Edit) {
  const credentials = new MemoryCredentials({
    accountRef: 'fixture',
    deviceId: 'fixture',
    importedAt: '',
    bearer:
      'eyJhbGciOiJIUzI1NiJ9.' +
      Buffer.from(
        JSON.stringify({
          sub: 'fixture',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      ).toString('base64url') +
      '.fixture',
  });
  const calls: { method: string; body: unknown }[] = [];
  const client = new StudioClient(credentials, async (url, init) => {
    assert.equal(url, 'https://msapi.tripo3d.ai/ms/web/api');
    const method = new Headers(init.headers).get('x-micro-method')!.split('/').at(-1)!;
    assert.ok(
      ['GetProject', 'PreviewProjectShare'].includes(method),
      'Only the exact read chain is allowed.',
    );
    calls.push({ method, body: JSON.parse(String(init.body)) });
    const value = method === 'GetProject' ? { project: project() } : { privateAssetCount: 0 };
    edit?.(method, value, calls.filter((entry) => entry.method === method).length, credentials);
    return Response.json({ error: { code: 0 }, ...value });
  });
  return {
    client,
    calls,
    credentials,
    read: (input: unknown = { projectId: 'project:fixture' }) => callCanvas(client, spec, input),
  };
}

test('share-link reads exact project snapshots and returns a canonical local URL for a private project', async () => {
  for (const locale of [undefined, 'en', 'zh']) {
    const f = fixture();
    const result = object(await f.read({ projectId: 'project:fixture', locale }));
    assert.deepEqual(result, {
      project_id: 'project:fixture',
      canvas_id: 'canvas-fixture',
      visibility: 'VISIBILITY_PRIVATE',
      locale: locale ?? 'en',
      url: `https://studio.tripo3d.ai/${locale ?? 'en'}/canvas/share/project%3Afixture`,
      url_source: 'local_webpage_route',
      access_state: 'blocked_private',
      private_asset_count: 0,
      guest_access_verified: false,
      visibility_changed: false,
      read_only: true,
    });
    assert.deepEqual(
      f.calls,
      ['GetProject', 'PreviewProjectShare', 'GetProject'].map((method) => ({
        method,
        body: { projectId: 'project:fixture' },
      })),
    );
    assert.doesNotMatch(JSON.stringify(result), /invite|utm_|signature|private name|unrelated-referral/);
  }
});

test('public and shareable visibility report configuration only while preserving private-asset restrictions', async () => {
  for (const visibility of ['VISIBILITY_PUBLIC', 'VISIBILITY_SHAREABLE']) {
    for (const count of [0, 3, '4', undefined, null]) {
      const f = fixture((method, value) => {
        if (method === 'GetProject') object(value.project).visibility = visibility;
        else value.privateAssetCount = count;
      });
      const result = object(await f.read());
      assert.equal(result.access_state, 'configured_for_link_access');
      assert.equal(result.private_asset_count, count == null ? null : Number(count));
      assert.equal(result.guest_access_verified, false);
      assert.equal(result.visibility_changed, false);
      assert.equal(f.calls.length, 3);
    }
  }
});

test('unsupported locale, unsafe route segments and write-like parameters fail before reading credentials', async () => {
  const client = new StudioClient({
    load: () => assert.fail('Invalid input must fail before opening credentials.'),
    save: () => assert.fail(),
    clear: () => assert.fail(),
  });
  for (const input of [
    { projectId: 'project', locale: 'ja' },
    { projectId: 'project', locale: '../zh' },
    { projectId: '.' },
    { projectId: '..' },
    { projectId: 'project/other' },
    { projectId: 'project?invite_code=x' },
    { projectId: 'project', visibility: 'VISIBILITY_SHAREABLE' },
    { projectId: 'project', inviteCode: 'referral' },
    { projectId: 'project', origin: 'https://example.invalid' },
  ])
    await assert.rejects(inspectCanvasShareLink(client, input));
});

test('missing or foreign project identities and unknown visibility are never inferred as shareable', async () => {
  for (const count of [1, 2]) {
    for (const changes of [
      { projectId: undefined },
      { projectId: 'foreign-project' },
      { canvasId: undefined },
      { canvasId: '' },
      { visibility: undefined },
      { visibility: null },
      { visibility: 'VISIBILITY_UNSPECIFIED' },
      { visibility: 'VISIBILITY_FUTURE' },
      { visibility: 2 },
    ]) {
      const f = fixture((method, value, read) => {
        if (method === 'GetProject' && read === count) Object.assign(object(value.project), changes);
      });
      await assert.rejects(f.read(), { code: 'CONTRACT_CHANGED' });
      assert.equal(f.calls.length, count === 1 ? 1 : 3);
    }
  }
});

test('a different Canvas or visibility between snapshots rejects the composed link', async () => {
  for (const changes of [{ canvasId: 'other-canvas' }, { visibility: 'VISIBILITY_SHAREABLE' }]) {
    const f = fixture((method, value, count) => {
      if (method === 'GetProject' && count === 2) Object.assign(object(value.project), changes);
    });
    await assert.rejects(f.read(), { code: 'CANVAS_CHANGED' });
  }
});

test('invalid preview counts and service errors stop the read without a permissive fallback', async () => {
  for (const count of [-1, 1.5, true, '', 'bad', '1.5', '999999999999999999999']) {
    const f = fixture((method, value) => {
      if (method === 'PreviewProjectShare') value.privateAssetCount = count;
    });
    await assert.rejects(f.read(), { code: 'CONTRACT_CHANGED' });
    assert.equal(f.calls.length, 2);
  }
  for (const stage of [1, 2, 3]) {
    let read = 0;
    const f = fixture((_method, value) => {
      if (++read === stage) value.error = { code: 5401 };
    });
    await assert.rejects(f.read(), { code: 'STUDIO_REJECTED' });
    assert.equal(f.calls.length, stage);
  }
});

test('account changes or logout at every response boundary reject the previous account snapshot', async () => {
  for (const stage of [1, 2, 3]) {
    for (const logout of [false, true]) {
      let read = 0;
      const f = fixture((_method, _value, _count, credentials) => {
        if (++read !== stage) return;
        if (logout) credentials.clear();
        else credentials.save({ ...credentials.load()!, accountRef: 'other-account' });
      });
      await assert.rejects(f.read(), { code: 'ACCOUNT_MISMATCH' });
      assert.equal(f.calls.length, stage);
    }
  }
});

test('the registered read-only share-link command accepts its natural flags and schema defaults twice', async () => {
  assert.equal(spec.readOnly, true);
  assert.equal(spec.method, '/tripo.canvas.api.agent.ProjectService/GetProject');
  assert.deepEqual(canvasShareLinkSchema.parse(canvasShareLinkSchema.parse({ projectId: 'project' })), {
    projectId: 'project',
    locale: 'en',
  });
  const program = buildProgram();
  const command = program.commands
    .find((entry) => entry.name() === 'canvas')!
    .commands.find((entry) => entry.name() === 'share-link')!;
  let parsed: unknown;
  command.action((flags: RecordValue) => {
    parsed = canvasShareLinkSchema.parse(resourceInput(flags, spec.schema));
  });
  await program.parseAsync(['canvas', 'share-link', '--project-id', 'project', '--locale', 'zh'], {
    from: 'user',
  });
  assert.deepEqual(parsed, { projectId: 'project', locale: 'zh' });
});
