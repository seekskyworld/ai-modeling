/** 原始逐面标签入口须在上传/报价前拒绝无效分区，合法标签顺序和跨网格合并保持原样。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { decode } from '@msgpack/msgpack';
import { ZodError } from 'zod';
import { normalize } from '../studio/contracts/schemas.ts';
import { modificationBytes } from '../studio/api/advanced-operations.ts';
import { fixture } from './helpers.ts';

const invalid = [
  { name: 'empty source', part_indices: {}, part_indices_name: {} },
  { name: 'empty mesh', part_indices: { mesh: [] }, part_indices_name: { 0: 'body' } },
  {
    name: 'empty mesh alongside valid mesh',
    part_indices: { body: [0], empty: [] },
    part_indices_name: { 0: 'body' },
  },
  { name: 'unnamed label', part_indices: { mesh: [42] }, part_indices_name: { 0: 'body' } },
  {
    name: 'unnamed label in second mesh',
    part_indices: { body: [0], head: [255] },
    part_indices_name: { 0: 'body' },
  },
  {
    name: 'duplicate output names',
    part_indices: { mesh: [0, 1] },
    part_indices_name: { 0: 'body', 1: 'body' },
  },
];

test('invalid inline segmentation stops before upstream preparation, pricing, account checks or submission', async () => {
  const f = await fixture();
  const reached: string[] = [];
  f.service.gateway.prepareInput = async (_operation, input) => {
    reached.push('prepare');
    return input;
  };
  const quote = f.service.pricing.quote.bind(f.service.pricing);
  f.service.pricing.quote = async (...args) => {
    reached.push('quote');
    return await quote(...args);
  };
  const account = f.gateway.account.bind(f.gateway);
  f.gateway.account = async () => {
    reached.push('account');
    return await account();
  };
  try {
    for (const [index, { name, ...labels }] of invalid.entries()) {
      const input = { project_id: 'project', ...labels };
      await assert.rejects(f.service.quote('modification', input), ZodError, name);
      const requestId = `invalid-inline-${index}`;
      await assert.rejects(f.service.submit('modification', requestId, input, 10), ZodError, name);
      assert.equal(f.jobs.find('test-account', requestId), undefined, name);
    }
    assert.deepEqual(reached, []);
    assert.equal(f.gateway.posts, 0);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('inline segmentation preserves sparse boundary labels, ordered faces and a part shared by meshes', () => {
  const labels = { first_mesh: [255, 0, 255, 42], second_mesh: [42, 0, 0] };
  const names = { 0: 'body', 42: 'Arm', 255: 'arm', 7: 'unused' };
  const input = normalize('modification', {
    project_id: 'project',
    expected_operator_id: 'original',
    part_indices: labels,
    part_indices_name: names,
  });
  const encoded = decode(modificationBytes(input)) as {
    part_indices: Record<string, Uint8Array>;
    part_indices_name: Record<string, string>;
  };
  for (const [mesh, values] of Object.entries(labels)) {
    assert.ok(encoded.part_indices[mesh] instanceof Uint8Array);
    assert.deepEqual([...encoded.part_indices[mesh]!], values);
  }
  assert.deepEqual(encoded.part_indices_name, names);
});

test('state-file segmentation keeps its separate validation and excludes inline inputs', () => {
  const input = { project_id: 'project', indices_path: '/example/segmentation.json' };
  assert.deepEqual(normalize('modification', input), input);
  assert.throws(
    () =>
      normalize('modification', { ...input, part_indices: { mesh: [0] }, part_indices_name: { 0: 'body' } }),
    ZodError,
  );
});
