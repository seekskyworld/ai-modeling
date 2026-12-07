import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadAccountArtifacts } from '../cli/artifacts/library-download.ts';
import type { TaskService } from '../cli/core/service.ts';
import { StudioClient } from '../studio/api/client.ts';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { array, object } from '../studio/contracts/errors.ts';

test('batch preflights equivalent relative and absolute destinations before account or network access', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asset-batch-path-'));
  try {
    const service = {
      config: { outputDir: dir },
      accountRef: () => assert.fail('No account access before destination validation'),
    } as unknown as TaskService;
    await assert.rejects(
      downloadAccountArtifacts(undefined as never, service, {
        items: [
          { kind: 'image', id: 'first', destination_path: './same.png' },
          { kind: 'image', id: 'second', destination_path: path.join(dir, 'same.png') },
        ],
      }),
      { code: 'INVALID_INPUT' },
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batch rejects aliases of caller-selected destination parents before requesting assets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asset-batch-alias-'));
  try {
    const alias = path.join(dir, 'alias');
    await symlink(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const service = {
      config: { outputDir: '' },
      accountRef: () => assert.fail('No account access before destination validation'),
    } as unknown as TaskService;
    await assert.rejects(
      downloadAccountArtifacts(undefined as never, service, {
        items: [
          { kind: 'image', id: 'first', destination_path: path.join(dir, 'same.png') },
          { kind: 'image', id: 'second', destination_path: path.join(alias, 'same.png') },
        ],
      }),
      { code: 'INVALID_INPUT' },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batch validates every destination before the first asset request', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asset-batch-invalid-'));
  try {
    const service = {
      config: { outputDir: dir },
      accountRef: () => assert.fail('No account access before destination validation'),
    } as unknown as TaskService;
    await assert.rejects(
      downloadAccountArtifacts(undefined as never, service, {
        items: [
          { kind: 'image', id: 'first', destination_path: 'safe.png' },
          { kind: 'image', id: 'second', destination_path: '../outside.png' },
        ],
      }),
      { code: 'OUTPUT_PATH_DENIED' },
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batch rejects case-only destination differences consistently across platforms', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asset-batch-case-'));
  try {
    const service = {
      config: { outputDir: dir },
      accountRef: () => assert.fail('No account access before destination validation'),
    } as unknown as TaskService;
    await assert.rejects(
      downloadAccountArtifacts(undefined as never, service, {
        items: [
          { kind: 'image', id: 'first', destination_path: 'same.png' },
          { kind: 'image', id: 'second', destination_path: 'SAME.png' },
        ],
      }),
      { code: 'INVALID_INPUT' },
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('batch freezes the starting account across independent items', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asset-batch-account-'));
  const credentials = new MemoryCredentials({
    accountRef: 'first-account',
    cookie: 'fixture=first',
    deviceId: 'fixture-device',
    importedAt: new Date().toISOString(),
  });
  let reads = 0;
  const client = new StudioClient(credentials, async (_url, init) => {
    reads++;
    assert.equal(object(JSON.parse(String(init.body))).asset_id, 'first');
    credentials.save({ ...credentials.load()!, accountRef: 'second-account' });
    return Response.json({ code: 0, data: { asset_id: 'first', status: 'processing' } });
  });
  try {
    const service = {
      config: { outputDir: dir },
      accountRef: () => credentials.load()!.accountRef,
    } as unknown as TaskService;
    const result = await downloadAccountArtifacts(client, service, {
      concurrency: 1,
      items: [
        { kind: 'image', id: 'first', destination_path: 'first.png' },
        { kind: 'image', id: 'second', destination_path: 'second.png' },
      ],
    });
    assert.equal(reads, 1, 'The second asset must not be requested using the new account');
    assert.equal(result.failed, 2);
    const second = object(array(result.items)[1]);
    assert.equal(object(second.error).code, 'ACCOUNT_MISMATCH');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
