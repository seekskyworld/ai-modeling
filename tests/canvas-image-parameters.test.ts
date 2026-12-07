/** Canvas image execution uses its own registry limits; saved graphs and old receipts remain readable. */
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';
import { canvasSaveSchema } from '../studio/api/canvas.ts';
import { canvasNodeQuote } from '../studio/api/canvas-pricing.ts';
import { StudioClient } from '../studio/api/client.ts';
import { StudioGateway } from '../studio/api/gateway.ts';
import { MemoryLinks } from '../studio/auth/artifact-links.ts';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { array, object } from '../studio/contracts/errors.ts';
import { normalize } from '../studio/contracts/schemas.ts';
import { fixture, quote } from './helpers.ts';

const models = [
  'gemini_2.5_flash_image_preview',
  'gemini_3_pro_image_preview',
  'gemini_3.1_flash_image_preview',
  'midjourney',
  'gpt_image_2',
  'gpt_image_2.5_sunburst',
];
const scales = ['1:1', '3:4', '4:3', '16:9', '9:16'];
const input = { canvas_id: 'canvas', revision: '4', node_ids: ['image'] };
const base = { model_version: 'gpt_image_2', prompt: 'A mint green toy fox.' };
const imageNode = (params: Record<string, unknown>) => ({
  id: 'image',
  type: 'NODE_TYPE_GENERATE_IMAGE',
  params: { ...base, ...params },
});

async function canvasFixture(params: Record<string, unknown> = {}) {
  const store = await fixture();
  const snapshot = {
    canvas: { canvasId: 'canvas', projectId: 'project', revision: '4' },
    nodes: [imageNode(params)],
    edges: [],
  };
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const client = new StudioClient(
    new MemoryCredentials({
      accountRef: 'test-account',
      deviceId: 'fixture-device',
      importedAt: new Date().toISOString(),
      bearer:
        'eyJhbGciOiJIUzI1NiJ9.' +
        Buffer.from(
          JSON.stringify({ sub: 'test-account', exp: Math.floor(Date.now() / 1000) + 3600 }),
        ).toString('base64url') +
        '.fixture',
    }),
    async (_url, init) => {
      const method = new Headers(init.headers).get('x-micro-method')?.split('/').at(-1) ?? '';
      const body = object(JSON.parse(String(init.body)));
      calls.push({ method, body });
      if (method === 'GetCanvas') {
        assert.deepEqual(body, { canvasId: 'canvas' });
        return Response.json({ error: { code: 0 }, ...snapshot });
      }
      assert.equal(method, 'CreateRun', 'No unrelated RPC should be called.');
      return Response.json({ error: { code: 0 }, runId: 'run' });
    },
  );
  const gateway = new StudioGateway(client, [], new MemoryLinks());
  gateway.account = async () => ({ authenticated: true, account_ref: 'test-account', balance: 100 });
  store.service.gateway = gateway;
  return { ...store, gateway, snapshot, calls };
}

test('Canvas image keeps all six models, four amounts and five scales without rewriting the graph', () => {
  for (const model_version of models) {
    for (const amount of [1, 2, 3, 4]) {
      for (const scale of scales) {
        const saved = imageNode({ model_version, amount, scale });
        const original = structuredClone(saved);
        const planned = canvasNodeQuote(saved, {});
        assert.equal(planned.operation, 'image');
        assert.deepEqual(planned.parameters, saved.params);
        assert.deepEqual(saved, original);
      }
    }
  }
});

test('invalid Canvas image execution parameters cause no CreateRun or persisted job', async () => {
  const f = await canvasFixture();
  const invalid = [
    ...[0, -1, 5, 1.5, '2', null, true].map((amount) => ({ amount })),
    ...['100:1', '', null, 1, 'square', ' 1:1 '].map((scale) => ({ scale })),
  ];
  f.gateway.account = async () => assert.fail('Invalid parameters must fail before account/budget checks.');
  f.service.pricing.quote = async () => assert.fail('Invalid parameters must fail before pricing.');
  try {
    for (const [index, params] of invalid.entries()) {
      f.snapshot.nodes[0] = imageNode(params);
      const original = structuredClone(f.snapshot);
      const saved = canvasSaveSchema.parse({
        canvasId: 'canvas',
        clientId: 'fixture',
        revision: '4',
        nodes: f.snapshot.nodes,
        edges: [],
      });
      assert.deepEqual(saved.nodes[0]!.params, f.snapshot.nodes[0].params);
      await assert.rejects(f.service.submit('canvas_run', `invalid-${index}`, input, 10), {
        code: 'INVALID_INPUT',
        certainty: 'not_submitted',
      });
      assert.equal(f.jobs.find('test-account', `invalid-${index}`), undefined);
      assert.deepEqual(f.snapshot, original);
    }
    assert.equal(f.calls.length, invalid.length);
    assert.ok(f.calls.every(({ method }) => method === 'GetCanvas'));
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('the final Canvas reread rejects changed image parameters before CreateRun', async () => {
  for (const invalid of [{ amount: 5 }, { scale: '100:1' }]) {
    const f = await canvasFixture({ amount: 1, scale: '1:1' });
    f.gateway.account = async () => {
      f.snapshot.nodes[0] = imageNode({ amount: 1, scale: '1:1', ...invalid });
      return { authenticated: true, account_ref: 'test-account', balance: 100 };
    };
    try {
      const result = await f.service.submit('canvas_run', 'changed-before-send', input, 10);
      assert.equal(result.state, 'failed');
      assert.equal(object(result.error).code, 'INVALID_INPUT');
      assert.equal(object(result.error).certainty, 'not_submitted');
      assert.deepEqual(
        f.calls.map(({ method }) => method),
        ['GetCanvas', 'GetCanvas'],
      );
      const task = f.jobs.find('test-account', 'changed-before-send')!;
      assert.deepEqual(object(array(task.input._canvas_quotes)[0]).parameters, {
        ...base,
        amount: 1,
        scale: '1:1',
      });
      assert.deepEqual(task.remote_ids, {});
    } finally {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  }
});

test('new Canvas image runs preserve omitted controls and the selected model through the real gateway', async () => {
  for (const model_version of models) {
    const f = await canvasFixture({ model_version });
    const original = structuredClone(f.snapshot);
    try {
      const result = await f.service.submit('canvas_run', 'defaults', input, 10);
      assert.equal(result.state, 'submitted');
      assert.deepEqual(result.remote_ids, { task_id: 'run' });
      const task = f.jobs.find('test-account', 'defaults')!;
      assert.deepEqual(object(array(task.input._canvas_quotes)[0]).parameters, {
        ...base,
        model_version,
        // Existing pricing fallback only; omitted controls stay absent from the saved graph and RPC.
        amount: 1,
      });
      assert.deepEqual(f.snapshot, original);
      assert.equal(Object.hasOwn(f.snapshot.nodes[0]!.params, 'amount'), false);
      assert.equal(Object.hasOwn(f.snapshot.nodes[0]!.params, 'scale'), false);
      assert.deepEqual(f.calls, [
        { method: 'GetCanvas', body: { canvasId: 'canvas' } },
        { method: 'GetCanvas', body: { canvasId: 'canvas' } },
        {
          method: 'CreateRun',
          body: {
            canvasId: 'canvas',
            nodeIds: ['image'],
            idempotencyKey: task.job_id,
            includeCompleted: true,
            mode: 'MODE_CONTROL',
            origin: 'RUN_ORIGIN_CANVAS',
          },
        },
      ]);
    } finally {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  }
});

test('image node limits do not restrict semantic extraction to four parts', () => {
  const params = { ...base, amount: 12, scale: '1:1' };
  for (const parts of [undefined, Array.from({ length: 12 }, (_, index) => `part-${index}`)]) {
    const planned = canvasNodeQuote({ id: 'split', type: 'NODE_TYPE_SEMANTIC_SPLIT', params }, { parts });
    assert.equal(planned.operation, 'image');
    assert.deepEqual(planned.parameters, params);
  }
  const result = canvasNodeQuote({ id: 'part', type: 'NODE_TYPE_SPLIT_RESULT', params }, {});
  assert.deepEqual(result.parameters, { ...params, amount: 1 });
  assert.deepEqual(
    canvasNodeQuote({ id: 'split', type: 'NODE_TYPE_SEMANTIC_SPLIT', params }, { action: 'detect' })
      .parameters,
    { action: 'split' },
  );
});

test('submitted and unknown Canvas receipts resume without revalidating old image parameters', async () => {
  const f = await canvasFixture({ amount: 5, scale: '100:1' });
  f.gateway.prepareInput = async () => assert.fail('A saved receipt must not recheck the current graph.');
  f.gateway.submit = async () => assert.fail('A saved receipt must not execute again.');
  f.gateway.account = async () => assert.fail('A saved receipt must not recheck the budget.');
  f.service.pricing.quote = async () => assert.fail('A saved receipt must not get a new quote.');
  try {
    for (const state of ['submitted', 'outcome_unknown'] as const) {
      const prepared = f.jobs.prepare(
        'test-account',
        `legacy-${state}`,
        'canvas_run',
        {
          ...normalize('canvas_run', input),
          _canvas_quotes: [
            {
              node_id: 'image',
              node_type: 'GENERATE_IMAGE',
              operation: 'image',
              parameters: { ...base, amount: 5, scale: '100:1' },
            },
          ],
        },
        quote,
      );
      const saved = f.jobs.update(prepared.job_id, state, { remote_ids: { task_id: 'legacy-run' } });
      const resumed = await f.service.submit('canvas_run', `legacy-${state}`, input, 10);
      assert.equal(resumed.state, state);
      assert.equal(resumed.job_id, prepared.job_id);
      assert.deepEqual(resumed.remote_ids, { task_id: 'legacy-run' });
      assert.deepEqual(f.jobs.get(prepared.job_id).input, saved.input);
    }
    assert.deepEqual(f.calls, []);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
