/** H3.5 uses the verified Canvas registry contract, independently of Studio REST and old HD pricing. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasNodeQuote } from '../studio/api/canvas-pricing.ts';
import { prepareCanvasRun } from '../studio/api/canvas-run.ts';
import { PricingService } from '../studio/api/pricing.ts';
import { reviewedPrices } from '../studio/api/reviewed-prices.ts';
import { StudioClient } from '../studio/api/client.ts';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { array, object } from '../studio/contracts/errors.ts';
import { normalize } from '../studio/contracts/schemas.ts';

const version = 'v3.5-20261108';
const olderPrices = {
  ...reviewedPrices,
  credits: Object.fromEntries(
    Object.entries(reviewedPrices.credits).filter(([key]) => !key.startsWith('GenerateBaseH35')),
  ),
};
const node = (params: Record<string, unknown>) => ({
  id: 'hd-model',
  type: 'NODE_TYPE_GENERATE_HD_MODEL',
  params: { model_version: version, texture: false, ...params },
});

test('Canvas H3.5 accepts its exact model identity and range without changing saved parameters', () => {
  for (const params of [
    {},
    { geometry_quality: 'original', face_limit: 20000, quad: false },
    { geometry_quality: 'original', face_limit: 2000000 },
    { geometry_quality: 'detailed', face_limit: 5000000 },
    { geometry_quality: 'detailed', face_limit: 20000, texture: true, texture_quality: 'extreme', pbr: true },
  ]) {
    const saved = node(params);
    const original = structuredClone(saved);
    const planned = canvasNodeQuote(saved, {});
    const expected = { ...saved.params, ...(saved.params.texture ? { texture_quality: 'ultra' } : {}) };
    assert.equal(planned.operation, 'model');
    assert.deepEqual(planned.parameters, expected);
    assert.deepEqual(saved, original);
  }
});

test('Canvas H3.5 rejects out-of-range, unsupported quality and disabled quad values before execution', () => {
  for (const params of [
    { face_limit: 19999 },
    { face_limit: 5000001 },
    { face_limit: 20000.5 },
    { face_limit: '20000' },
    { geometry_quality: 'original', face_limit: 2000001 },
    { geometry_quality: 'original' },
    { geometry_quality: 'standard' },
    { quad: true },
    { quad: 'false' },
    { generate_parts: 'true' },
    { segmentation_granularity: 'fine' },
    { texture_alignment: 'screen' },
  ])
    assert.throws(() => canvasNodeQuote(node(params), {}), { code: 'INVALID_INPUT' });
  assert.throws(() => canvasNodeQuote(node({ model_version: 'v3.5-20260815' }), {}), {
    code: 'PRICE_UNKNOWN',
  });
  assert.equal(
    normalize('model', { mode: 'text', prompt: 'fox', model_version: version }).model_version,
    version,
  );
});

test('H3.5 cannot borrow a reviewed older HD price and makes a mixed Canvas total unknown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewedPrices.reviewed_at) });
  const pricing = new PricingService('/missing-canvas-h35-prices.json', olderPrices);
  for (const texture of [false, true]) {
    const params = {
      model_version: version,
      texture,
      texture_quality: 'ultra',
      geometry_quality: 'detailed',
    };
    const quote = await pricing.quote('model', params);
    assert.equal(quote.known, false);
    assert.equal(quote.credits, undefined);
    assert.match(quote.explanation, /H3\.5.*reviewed.*price/i);
  }
  const legacy = canvasNodeQuote(node({ model_version: 'v3.1-20260211' }), {});
  legacy.node_id = 'legacy-hd';
  assert.equal((await pricing.quote('model', object(legacy.parameters))).credits, 15);
  const latest = canvasNodeQuote(node({ face_limit: 20000, geometry_quality: 'detailed' }), {});
  const mixed = await pricing.quote('canvas_run', { _canvas_quotes: [legacy, latest] });
  assert.equal(mixed.known, false);
  assert.equal(mixed.credits, undefined);
  assert.match(mixed.explanation, /"node_id":"hd-model"/);
  assert.match(mixed.explanation, /"operation":"model"/);
  assert.match(mixed.explanation, /H3\.5.*reviewed.*price/);
  assert.equal(mixed.explanation.includes('legacy-hd'), false);
  const known = await pricing.quote('canvas_run', {
    _canvas_quotes: [legacy, { ...legacy, node_id: 'second-legacy' }],
  });
  assert.equal(known.known, true);
  assert.equal(known.credits, 30);
  assert.equal(known.hard_limit, false);
  assert.match(known.explanation, /^Sum of reviewed listed prices/);
});

test('unknown Canvas price diagnostics are bounded, deterministic and omit parameter and source paths', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewedPrices.reviewed_at) });
  const pricing = new PricingService('/missing-canvas-h35-prices.json', {
    ...olderPrices,
    source: '/private/fixture-review.json',
  });
  const rows = Array.from({ length: 12 }, (_, index) => ({
    node_id: index === 0 ? '/private/fixture-input.png' : `unknown-${index}`,
    operation: 'model',
    parameters: {
      model_version: version,
      texture: false,
      prompt: 'private-fixture-prompt',
      image_path: '/private/fixture-input.png',
      token: 'private-fixture-token',
    },
  }));
  const first = await pricing.quote('canvas_run', { _canvas_quotes: rows });
  const repeated = await pricing.quote('canvas_run', { _canvas_quotes: rows });
  assert.deepEqual(repeated, first);
  assert.equal(first.known, false);
  assert.equal(first.credits, undefined);
  assert.match(first.explanation, /"row":1,"node_id":"unavailable","operation":"model"/);
  assert.match(first.explanation, /"node_id":"unknown-4"/);
  assert.equal(first.explanation.includes('unknown-5'), false);
  assert.match(first.explanation, /7 additional unknown nodes omitted/);
  assert.ok(first.explanation.length < 4096);
  assert.equal(JSON.stringify(first).includes('private-fixture'), false);
  assert.equal(JSON.stringify(first).includes('/private/'), false);
});

test('unknown Canvas price diagnostics do not echo provider paths, payloads or oversized reasons', async () => {
  const pricing = new PricingService('/missing-canvas-h35-prices.json', reviewedPrices);
  // Inject provider diagnostics at the internal context-preserving quote boundary.
  const quote = pricing['quoteInContext'].bind(pricing);
  let reason = '/private/fixture.json contains {"token":"private-fixture-token"}';
  pricing['quoteInContext'] = async (operation, input, context) =>
    operation === 'canvas_run'
      ? await quote(operation, input, context)
      : {
          known: false,
          hard_limit: false,
          source: '/private/fixture.json',
          observed_at: '2026-11-28T00:00:00Z',
          expires_at: '2026-11-28T00:00:00Z',
          explanation: reason,
        };
  const input = { _canvas_quotes: [{ node_id: 'unknown-node', operation: 'model', parameters: {} }] };
  const withheld = await pricing.quote('canvas_run', input);
  assert.match(withheld.explanation, /Price reason unavailable; inspect pricing status/);
  assert.equal(JSON.stringify(withheld).includes('/private/'), false);
  assert.equal(JSON.stringify(withheld).includes('private-fixture-token'), false);
  reason = 'unreviewed '.repeat(1000);
  const bounded = await pricing.quote('canvas_run', input);
  assert.ok(bounded.explanation.length < 600);
  assert.match(bounded.explanation, /unreviewed /);
  assert.match(bounded.explanation, /\.\.\./);
  const empty = await pricing.quote('canvas_run', { _canvas_quotes: [] });
  assert.equal(empty.known, false);
  assert.equal(empty.credits, undefined);
  assert.equal(empty.explanation, 'No Canvas nodes are available for pricing.');
});

test('Canvas H3.5 preparation preserves the exact saved graph and revision without a generation request', async () => {
  const target = node({ face_limit: 20000, geometry_quality: 'original', quad: false });
  const snapshot = {
    canvas: { canvasId: 'canvas', projectId: 'project', revision: '4' },
    nodes: [
      {
        id: 'upload',
        type: 'NODE_TYPE_UPLOAD_CARD',
        params: { assetType: 'image' },
        inputMount: [{ assetId: 'image', kind: 'ASSET_KIND_IMAGE', url: 'https://example.test/image.png' }],
      },
      target,
    ],
    edges: [
      {
        id: 'input-edge',
        source: { nodeId: 'upload', port: 'image' },
        target: { nodeId: 'hd-model', port: 'image' },
      },
    ],
  };
  const original = structuredClone(snapshot);
  const calls: string[] = [];
  const client = new StudioClient(
    new MemoryCredentials({
      accountRef: 'fixture-account',
      bearer:
        'eyJhbGciOiJIUzI1NiJ9.' +
        Buffer.from(
          JSON.stringify({ sub: 'fixture-account', exp: Math.floor(Date.now() / 1000) + 3600 }),
        ).toString('base64url') +
        '.fixture',
      deviceId: 'device',
      importedAt: new Date().toISOString(),
    }),
    async (_url, init) => {
      const method = String(object(init.headers)['x-micro-method']);
      calls.push(method);
      assert.equal(method, '/tripo.canvas.api.agent.CanvasService/GetCanvas');
      assert.deepEqual(JSON.parse(String(init.body)), { canvasId: 'canvas' });
      return Response.json({ error: { code: 0, message: '' }, ...snapshot });
    },
  );
  const input = normalize('canvas_run', { canvas_id: 'canvas', revision: '4', node_ids: ['hd-model'] });
  const prepared = await prepareCanvasRun(client, input);
  assert.deepEqual(object(array(prepared._canvas_quotes)[0]).parameters, target.params);
  assert.deepEqual(snapshot, original);
  assert.deepEqual(calls, ['/tripo.canvas.api.agent.CanvasService/GetCanvas']);
  await assert.rejects(prepareCanvasRun(client, { ...input, revision: '3' }), { code: 'CANVAS_CHANGED' });
});
