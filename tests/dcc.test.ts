/** DCC 分块有回执不代表已导入；失败、关联错位与未知结果不得引发重复发送。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dccOperations } from '../cli/local/dcc.ts';
import { DccConnection, transferDcc, type DccMessage } from '../studio/api/dcc-bridge.ts';
import { createZip } from '../scripts/distribution-zip.ts';
function peer(messages: DccMessage[]) {
  const sent: { header: unknown; bytes?: Buffer }[] = [];
  return {
    sent,
    send: (header: unknown, bytes?: Buffer) => {
      sent.push({ header, bytes });
    },
    next: async (check: (m: DccMessage) => boolean) => {
      const index = messages.findIndex(check);
      if (index < 0) throw new Error('No matching acknowledgement');
      return messages.splice(index, 1)[0]!;
    },
  };
}
const message = (type: string, payload: Record<string, unknown>) => ({ type, payload });
const config = { dataDir: '', outputDir: '', inputRoots: [], credentialProfile: 'synthetic' };
const fileId = '00000000-0000-4000-8000-000000000001';
function operation(name: string) {
  const result = dccOperations.find((entry) => entry.name === name);
  assert.ok(result);
  return result;
}
function mockPlugin(t: test.TestContext, messages: DccMessage[]) {
  const connection = { ...peer(messages), close: t.mock.fn() };
  const details = {
    clientName: 'Synthetic Substance Bridge',
    protocolVersion: '1.1.0',
    pluginVersion: '1.1.0',
  };
  const open = t.mock.method(DccConnection, 'open', async () => ({
    connection: connection as unknown as DccConnection,
    peer: details,
  }));
  return { connection, open, details };
}
async function sourceFile(t: test.TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-dcc-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = createZip([
    { path: 'model.fbx', bytes: Buffer.from('; FBX 7.4.0\n; Synthetic transport fixture only\n') },
  ]);
  const file = path.join(directory, 'synthetic-model.zip');
  await writeFile(file, bytes);
  return { bytes, file, config: { ...config, inputRoots: [directory] } };
}

test('DCC discovery and both command schemas expose the website Substance key and export preset', async () => {
  const listed = (await operation('dcc_targets').run(config, {})) as {
    targets: { name: string }[];
    web_targets?: unknown;
  };
  assert.equal(listed.targets.length, 12);
  assert.equal('web_targets' in listed, false);
  assert.deepEqual(
    listed.targets.find((entry) => entry.name === 'substance_painter'),
    {
      name: 'substance_painter',
      port: 60720,
      export: {
        format: 'fbx',
        fbx_preset: 'blender',
        texture_packaging: 'zip',
        export_orientation: '-y',
        export_vertex_colors: false,
      },
    },
  );
  for (const name of ['dcc_status', 'dcc_send']) {
    const input = {
      target: 'substance_painter',
      ...(name === 'dcc_send' ? { file_path: '/synthetic/model.zip' } : {}),
    };
    assert.equal(operation(name).schema.safeParse(input).success, true);
    assert.equal(
      operation(name).schema.safeParse({ ...input, target: 'substance_3d_painter' }).success,
      false,
    );
    assert.equal(operation(name).schema.safeParse({ ...input, port: 65536 }).success, false);
  }
});

test('Substance status uses its default port, accepts an explicit port, and only closes the handshake', async (t) => {
  const remote = mockPlugin(t, []);
  const status = operation('dcc_status');
  assert.equal(status.readOnly, true);
  const result = await status.run(config, status.schema.parse({ target: 'substance_painter' }));
  assert.deepEqual(remote.open.mock.calls[0]!.arguments, [60720, 60000]);
  assert.deepEqual(result, {
    connected: true,
    target: 'substance_painter',
    port: 60720,
    peer: remote.details,
  });
  await status.run(
    config,
    status.schema.parse({ target: 'substance_painter', port: 61234, timeout_seconds: 2 }),
  );
  assert.deepEqual(remote.open.mock.calls[1]!.arguments, [61234, 2000]);
  assert.equal(remote.connection.sent.length, 0);
  assert.equal(remote.connection.close.mock.callCount(), 2);
});

test('Substance send reads the actual ZIP, preserves identity and waits for its matching import receipt', async (t) => {
  const source = await sourceFile(t);
  const remote = mockPlugin(t, [
    message('file_loaded', { fileId: 'unrelated-file', success: true }),
    message('file_loaded', { fileId, success: true }),
    message('file_transfer_ack', { fileId, fileIndex: 0, success: true }),
  ]);
  const send = operation('dcc_send');
  const result = await send.run(
    source.config,
    send.schema.parse({
      target: 'substance_painter',
      file_path: source.file,
      file_id: fileId,
      name: 'Agent sculpt',
    }),
  );
  assert.deepEqual(remote.open.mock.calls[0]!.arguments, [60720, 60000]);
  assert.equal(remote.open.mock.callCount(), 1);
  assert.deepEqual(result, {
    transferred: true,
    imported: true,
    chunks: 1,
    file_id: fileId,
    sha256: createHash('sha256').update(source.bytes).digest('hex'),
    bytes: source.bytes.length,
    target: 'substance_painter',
    port: 60720,
    peer: remote.details,
  });
  assert.deepEqual(remote.connection.sent, [
    {
      header: {
        type: 'file_transfer',
        payload: {
          chunkIndex: 0,
          chunkSize: source.bytes.length,
          chunkTotal: 1,
          fileId,
          fileName: 'Agent sculpt',
          fileType: 'zip',
        },
      },
      bytes: source.bytes,
    },
  ]);
  assert.equal(remote.connection.close.mock.callCount(), 1);
});

for (const scenario of ['chunk-rejected', 'import-failed', 'wrong-file-receipt'] as const) {
  test(`Substance send closes without reconnecting or replaying after ${scenario}`, async (t) => {
    const source = await sourceFile(t);
    const messages =
      scenario === 'chunk-rejected'
        ? [message('file_transfer_ack', { fileId, fileIndex: 0, success: false })]
        : [
            message('file_transfer_ack', { fileId, fileIndex: 0, success: true }),
            message('file_loaded', {
              fileId: scenario === 'wrong-file-receipt' ? 'unrelated-file' : fileId,
              success: scenario === 'wrong-file-receipt',
            }),
          ];
    const remote = mockPlugin(t, messages);
    const send = operation('dcc_send');
    await assert.rejects(
      send.run(
        source.config,
        send.schema.parse({
          target: 'substance_painter',
          file_path: source.file,
          file_id: fileId,
        }),
      ),
      scenario === 'wrong-file-receipt'
        ? /No matching acknowledgement/
        : { code: scenario === 'chunk-rejected' ? 'DCC_TRANSFER' : 'DCC_IMPORT', certainty: 'unknown' },
    );
    assert.equal(remote.open.mock.callCount(), 1);
    assert.equal(remote.connection.sent.length, 1);
    assert.equal(remote.connection.close.mock.callCount(), 1);
  });
}

test('Substance transfer-only mode does not claim the plugin imported the ZIP', async (t) => {
  const source = await sourceFile(t);
  const remote = mockPlugin(t, [message('file_transfer_ack', { fileId, fileIndex: 0, success: true })]);
  const send = operation('dcc_send');
  const result = (await send.run(
    source.config,
    send.schema.parse({
      target: 'substance_painter',
      file_path: source.file,
      file_id: fileId,
      wait_import: false,
    }),
  )) as { transferred: boolean; imported: boolean | null };
  assert.equal(result.transferred, true);
  assert.equal(result.imported, null);
  assert.equal(remote.connection.close.mock.callCount(), 1);
});
test('DCC waits for the matching import terminal receipt after all binary chunks', async () => {
  const file = { bytes: Buffer.alloc(5 * 1024 * 1024 + 13, 42), id: 'asset', name: 'model', type: 'glb' };
  const remote = peer([
    message('file_loaded', { fileId: 'other', success: true }),
    message('file_loaded', { fileId: 'asset', success: true }),
    ...[0, 1].map((fileIndex) => message('file_transfer_ack', { fileId: 'asset', fileIndex, success: true })),
  ]);
  const result = await transferDcc(remote, file, 1000, true);
  assert.equal(result.imported, true);
  assert.equal(remote.sent.length, 2);
  assert.deepEqual(Buffer.concat(remote.sent.map((x) => x.bytes!)), file.bytes);
  const final = remote.sent[1]!.header as { payload: Record<string, unknown> };
  assert.equal(final.payload.chunkSize, 13);
  assert.equal(final.payload.chunkTotal, 2);
});
test('DCC preserves import failure and does not retry a rejected transfer', async () => {
  const file = { bytes: Buffer.from('data'), id: 'asset', name: 'model', type: 'glb' };
  const failed = peer([
    message('file_transfer_ack', { fileId: 'asset', fileIndex: 0, success: true }),
    message('import_complete', { fileId: 'asset', success: false, message: 'invalid model' }),
  ]);
  await assert.rejects(transferDcc(failed, file, 1000, true), { code: 'DCC_IMPORT', certainty: 'unknown' });
  assert.equal(failed.sent.length, 1);
  const rejected = peer([message('file_transfer_ack', { fileId: 'asset', fileIndex: 0, success: false })]);
  await assert.rejects(transferDcc(rejected, file, 1000, true), { code: 'DCC_TRANSFER' });
  assert.equal(rejected.sent.length, 1);
  const transferOnly = peer([message('file_transfer_ack', { fileId: 'asset', fileIndex: 0, success: true })]);
  assert.equal((await transferDcc(transferOnly, file, 1000, false)).imported, null);
});
