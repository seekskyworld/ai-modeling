/** Public full usage results are validated against their published output schema, using synthetic ledgers. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { callTool, toolMetadata } from '../cli/commands.ts';
import { fullTools } from '../cli/compat/full-tools.ts';
import { fullContract } from '../cli/compat/full-contract.ts';
import { taskResult } from '../cli/compat/runtime.ts';
import { StudioClient } from '../studio/api/client.ts';
import { object, TripoError } from '../studio/contracts/errors.ts';
import { fixture, quote } from './helpers.ts';

const schema = z.fromJSONSchema(
  fullContract.find((tool) => tool.name === 'ai_modeling_usage')!.outputSchema!,
);
const charge = (id: string, amount: unknown = 1) => ({
  operator_id: id,
  amount,
  txn_type: 'charge',
  direction: 'sub',
  status: 'fulfilled',
});
async function setup(rows: Record<string, unknown>[] = []) {
  const f = await fixture();
  const pages: number[] = [];
  const client = new StudioClient(f.service.credentials, async (url) => {
    const page = Number(new URL(url).searchParams.get('page_num'));
    pages.push(page);
    return Response.json({
      code: 0,
      data: {
        records: rows.slice((page - 1) * 100, page * 100),
        total: rows.length,
        have_more: page * 100 < rows.length,
      },
    });
  });
  const tools = fullTools(f.service, { assets: async () => ({ assets: [] }), client });
  return {
    ...f,
    pages,
    async call(input: Record<string, unknown>) {
      const result = await callTool(tools, 'ai_modeling_usage', input);
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      schema.parse(result.structuredContent.result);
      return object(result.structuredContent.result);
    },
    async close() {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    },
  };
}
test('usage preserves successful entries, missing IDs, errors and unknown costs without double counting', async () => {
  const f = await setup();
  try {
    const known = f.jobs.prepare('test-account', 'known', 'model', {}, quote);
    const unknown = f.jobs.prepare('test-account', 'unknown', 'model', {}, quote);
    const failed = f.jobs.prepare('test-account', 'failed-read', 'model', {}, quote);
    f.service.get = async (id) => {
      if (id === failed.job_id) throw new TripoError('RATE_LIMITED', 'Try the read later.');
      return {
        ...f.jobs.get(id),
        ...(id === known.job_id ? { observed_cost: { status: 'fulfilled', credits: 0 } } : {}),
      };
    };
    const result = await f.call({
      task_ids: [known.job_id, known.job_id, unknown.job_id, failed.job_id, 'missing'],
    });
    assert.equal(result.total_entries, 4);
    assert.equal(result.returned_entries, 2);
    assert.equal(result.total_credits, null);
    assert.equal(result.complete, false);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.missed, ['missing']);
    assert.deepEqual(result.unknown, [unknown.job_id]);
    assert.equal(object((result.errors as unknown[])[0]).task_id, failed.job_id);
    assert.equal((await f.call({ task_ids: [known.job_id, known.job_id] })).total_credits, 0);
    assert.equal(f.pages.length, 0);
  } finally {
    await f.close();
  }
});
test('ledger usage reads all verified pages, honors limits above 100 and reports truncation', async () => {
  const rows = Array.from({ length: 325 }, (_, index) => charge(`operator-${index}`));
  rows.push({ ...charge('refund', 50), direction: 'add' });
  const f = await setup(rows);
  try {
    const all = await f.call({ limit: 500 });
    assert.equal(all.total_entries, 325);
    assert.equal(all.returned_entries, 325);
    assert.equal(all.total_credits, 325);
    assert.equal(all.complete, true);
    assert.equal(all.task_id_namespace, 'studio_operator');
    assert.deepEqual(f.pages, [1, 2, 3, 4, 1]);
    const limited = await f.call({ limit: 101 });
    assert.equal(limited.returned_entries, 101);
    assert.equal(limited.total_credits, 101);
    assert.equal(limited.truncated, true);
    assert.equal(limited.complete, false);
    assert.ok(toolMetadata('full').find((tool) => tool.name === 'ai_modeling_usage')?.outputSchema);
  } finally {
    await f.close();
  }
});
test('pending or malformed charge amounts remain unknown and grouped fulfilled charges are summed', async () => {
  const f = await setup([
    charge('same', 2),
    charge('same', 3),
    charge('invalid', '5'),
    { ...charge('pending'), status: 'pending' },
  ]);
  try {
    const result = await f.call({});
    assert.equal(result.total_entries, 3);
    assert.equal(result.total_credits, null);
    assert.equal(object((result.usage as unknown[])[0]).credits_consumed, 5);
    assert.deepEqual(result.unknown, ['invalid', 'pending']);
  } finally {
    await f.close();
  }
});

test('usage preserves Studio sub_type labels while retaining earlier type fields and exact billing identity', async () => {
  const f = await setup([
    {
      ...charge('studio-texture', 12),
      sub_type: 'texture_generation',
      product_type: 'studio',
      create_time: '2026-11-28T00:00:00Z',
      detail: {
        items: [{ key: 'texture.basic', unit_price: 12, quantity: 1, total_price: 12 }],
        total_amount: 12,
      },
    },
    { ...charge('studio-holy', 2), sub_type: 'holy_molly', detail: null },
    { ...charge('studio-image', 1), sub_type: 'image_upscale', detail: null },
    { ...charge('operator-label'), operator_type: 'native_operator', task_type: 'task', sub_type: 'sub' },
    { ...charge('task-label'), operator_type: '', task_type: 'native_task', sub_type: 'sub' },
    { ...charge('empty-earlier'), operator_type: null, task_type: '', sub_type: 'uv_edit' },
    { ...charge('empty-sub'), sub_type: '' },
    { ...charge('null-sub'), sub_type: null },
    { ...charge('invalid-sub'), sub_type: 123 },
  ]);
  try {
    const result = await f.call({});
    assert.deepEqual(
      (result.usage as Record<string, unknown>[]).map(({ task_id, type }) => ({ task_id, type })),
      [
        { task_id: 'studio-texture', type: 'texture_generation' },
        { task_id: 'studio-holy', type: 'holy_molly' },
        { task_id: 'studio-image', type: 'image_upscale' },
        { task_id: 'operator-label', type: 'native_operator' },
        { task_id: 'task-label', type: 'native_task' },
        { task_id: 'empty-earlier', type: 'uv_edit' },
        { task_id: 'empty-sub', type: 'studio_transaction' },
        { task_id: 'null-sub', type: 'studio_transaction' },
        { task_id: 'invalid-sub', type: 'studio_transaction' },
      ],
    );
    assert.equal(result.task_id_namespace, 'studio_operator');
    assert.equal(result.total_credits, 21);
    assert.equal(result.complete, true);
    assert.equal(object((result.usage as unknown[])[0]).created_at, '2026-11-28T00:00:00Z');
  } finally {
    await f.close();
  }
});

test('zero UUID charges remain unattributed instead of merging unrelated HolyMolly and Lab executions', async () => {
  const f = await setup([
    { ...charge('00000000-0000-0000-0000-000000000000', 32), sub_type: 'holy_molly' },
    { ...charge('00000000-0000-0000-0000-000000000000', 9), sub_type: 'ai_3d_lab' },
    { ...charge('real-model-operator', 3), sub_type: 'text_to_model' },
    { ...charge('real-model-operator', 4), sub_type: 'text_to_model' },
    { ...charge('missing-id', 5), operator_id: null },
  ]);
  try {
    const result = await f.call({});
    assert.deepEqual(result.usage, [
      {
        task_id: 'real-model-operator',
        type: 'text_to_model',
        credits_consumed: 7,
        created_at: null,
      },
    ]);
    assert.equal(result.total_entries, 1);
    assert.equal(result.returned_entries, 1);
    assert.equal(result.total_credits, null);
    assert.equal(result.complete, false);
    assert.equal(result.truncated, false);
    const errors = result.errors as { task_id: string; error: { code: string } }[];
    assert.equal(errors.length, 3);
    assert.ok(errors.every((entry) => entry.task_id === '' && entry.error.code === 'BILLING_ID_MISSING'));
  } finally {
    await f.close();
  }
});

test('a completed task exposes a failed billing read through task status and selected usage without resubmission', async () => {
  const f = await setup();
  let failLookup = true;
  Object.assign(f.gateway, {
    cost: async () => {
      if (failLookup) throw new TripoError('BILLING_HISTORY_CHANGED', 'The read snapshot changed.', 'read');
      return {
        credits: 4,
        source: 'studio_transaction',
        status: 'fulfilled',
        observed_at: new Date().toISOString(),
      };
    },
  });
  try {
    const job = f.jobs.prepare('test-account', 'completed-image-billing', 'image', {}, quote);
    f.jobs.update(job.job_id, 'submitted', { remote_ids: { asset_id: 'exact-image' } });
    f.jobs.update(job.job_id, 'succeeded', { progress: 100 });
    const current = await f.service.get(job.job_id);
    assert.equal(current.state, 'succeeded');
    assert.equal(object(current.cost_lookup_error).code, 'BILLING_HISTORY_CHANGED');
    assert.deepEqual(taskResult(current).cost_lookup_error, current.cost_lookup_error);

    const result = await f.call({ task_ids: [job.job_id] });
    assert.equal(result.total_credits, null);
    assert.equal(result.complete, false);
    assert.deepEqual(result.unknown, [job.job_id]);
    assert.deepEqual(result.errors, [{ task_id: job.job_id, error: current.cost_lookup_error }]);
    assert.equal(f.gateway.posts, 0);

    failLookup = false;
    const recovered = await f.call({ task_ids: [job.job_id] });
    assert.equal(recovered.total_credits, 4);
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.errors, []);
    assert.deepEqual(recovered.unknown, []);
    assert.equal(f.gateway.posts, 0);
  } finally {
    await f.close();
  }
});
