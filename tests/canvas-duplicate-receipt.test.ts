/** The exact DuplicateProject receipt is authoritative; do not infer success from HTTP or list matching. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { StudioClient } from '../studio/api/client.ts';
import { callCanvas, canvasResources } from '../studio/api/canvas.ts';
import { object } from '../studio/contracts/errors.ts';

function fixture(receipt: unknown, lost = false) {
  const calls: Record<string, unknown>[] = [];
  const client = new StudioClient(
    new MemoryCredentials({
      accountRef: 'fixture',
      deviceId: 'fixture',
      importedAt: '',
      bearer:
        'eyJhbGciOiJIUzI1NiJ9.' +
        Buffer.from(JSON.stringify({ sub: 'fixture', exp: Math.floor(Date.now() / 1000) + 3600 })).toString(
          'base64url',
        ) +
        '.fixture',
    }),
    async (_url, init) => {
      assert.equal(
        new Headers(init.headers).get('x-micro-method'),
        '/tripo.canvas.api.agent.ProjectService/DuplicateProject',
      );
      calls.push(object(JSON.parse(String(init.body))));
      if (lost) throw new Error('Synthetic response loss after the write.');
      return Response.json({ error: { code: 0 }, ...object(receipt) });
    },
  );
  const spec = canvasResources.find((entry) => entry.name === 'duplicate')!;
  return {
    calls,
    duplicate: () => callCanvas(client, spec, { projectId: 'copy', name: 'Copy', ops: [] }),
  };
}

test('duplicate accepts the evidenced minimal receipt and checks any returned Canvas project association', async () => {
  for (const canvas of [{ canvasId: 'copied-canvas' }, { canvasId: 'copied-canvas', projectId: 'copy' }]) {
    const receipt = { project: { projectId: 'copy' }, canvas };
    const f = fixture(receipt);
    assert.deepEqual(await f.duplicate(), receipt);
    assert.deepEqual(f.calls, [{ projectId: 'copy', name: 'Copy', opsJson: '[]' }]);
  }
});

test('malformed, unexpected or contradictory duplicate identities remain unknown after a single write', async () => {
  for (const receipt of [
    {},
    { project: { projectId: 'copy' } },
    { canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: 'original' }, canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: ' ' }, canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: 'bad/id' }, canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: 'copy' }, canvas: { canvasId: 'bad id' } },
    { project: { projectId: 'copy' }, canvas: { canvasId: 'x'.repeat(257) } },
    { project: { projectId: 42 }, canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: 'copy', canvasId: 'other-canvas' }, canvas: { canvasId: 'copied-canvas' } },
    { project: { projectId: 'copy' }, canvas: { canvasId: 'copied-canvas', projectId: 'original' } },
  ]) {
    const f = fixture(receipt);
    await assert.rejects(f.duplicate(), { code: 'CONTRACT_CHANGED', certainty: 'unknown' });
    assert.equal(f.calls.length, 1);
  }
});

test('copyError remains unknown even with returned identities, retaining the exact destination for reconciliation', async () => {
  for (const receipt of [
    { copyError: 'Synthetic material copy failure.' },
    {
      copyError: 'Synthetic material copy failure.',
      project: { projectId: 'copy' },
      canvas: { canvasId: 'copied-canvas' },
    },
  ]) {
    const f = fixture(receipt);
    await assert.rejects(f.duplicate(), (error: unknown) => {
      const failure = error as { code: string; certainty: string; details: Record<string, unknown> };
      assert.equal(failure.code, 'CANVAS_COPY_FAILED');
      assert.equal(failure.certainty, 'unknown');
      assert.equal(failure.details.destination_project_id, 'copy');
      return true;
    });
    assert.equal(f.calls.length, 1);
  }
});

test('returned copied assets retain their new identities rather than inheriting source attachment IDs', async () => {
  const receipt = {
    project: { projectId: 'copy' },
    canvas: { canvasId: 'copied-canvas', projectId: 'copy' },
    nodes: [
      {
        id: 'new-node',
        nodeAssets: [{ assetId: 'new-product', nodeId: 'new-node' }],
        inputMount: [{ assetId: 'new-input' }],
      },
    ],
  };
  const f = fixture(receipt);
  assert.deepEqual(await f.duplicate(), receipt);
  assert.equal(f.calls.length, 1);
});

test('a service rejection stays distinct from a lost duplicate response and neither is replayed', async () => {
  const rejected = fixture({ error: { code: 5415 } });
  await assert.rejects(rejected.duplicate(), { code: 'STUDIO_REJECTED', certainty: 'not_submitted' });
  assert.equal(rejected.calls.length, 1);
  const lost = fixture({}, true);
  await assert.rejects(lost.duplicate(), { code: 'NETWORK_ERROR', certainty: 'unknown' });
  assert.equal(lost.calls.length, 1);
});
