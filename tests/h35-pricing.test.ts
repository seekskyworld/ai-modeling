/** Listed-price regressions from the H3.5 web calculator and the Canvas parameter registry. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasNodeQuote } from '../studio/api/canvas-pricing.ts';
import { PricingService, type PriceSnapshot } from '../studio/api/pricing.ts';
import { reviewedPrices } from '../studio/api/reviewed-prices.ts';

const version = 'v3.5-20261108';
const snapshot: PriceSnapshot = {
  ...reviewedPrices,
  credits: { ...reviewedPrices.credits, GenerateBaseH35: 30, GenerateBaseH35Original: 100 },
};
const row = (params: Record<string, unknown>) =>
  canvasNodeQuote(
    {
      id: 'h35-model',
      type: 'NODE_TYPE_GENERATE_HD_MODEL',
      params: { model_version: version, texture: false, ...params },
    },
    {},
  );

test('H3.5 quotes the displayed listed 2K, 4K and 8K prices without promising the promotional charge', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.reviewed_at) });
  const pricing = new PricingService('/missing-h35-prices.json', snapshot);
  for (const [quality, listed] of [
    ['standard', 120],
    ['detailed', 130],
    ['extreme', 140],
  ] as const) {
    const input = {
      _canvas_quotes: [
        row({ texture: true, texture_quality: quality, geometry_quality: 'detailed', pbr: true }),
      ],
    };
    const before = structuredClone(input);
    const quote = await pricing.quote('canvas_run', input);
    assert.equal(quote.known, true);
    assert.equal(quote.credits, listed);
    assert.equal(quote.hard_limit, false);
    assert.equal(quote.variable, undefined);
    assert.match(quote.explanation, /listed prices/);
    assert.deepEqual(input, before);
  }
});

test('Canvas H3.5 geometry original is independent of listed versus payable price and texture does not replace its base', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.reviewed_at) });
  const pricing = new PricingService('/missing-h35-prices.json', snapshot);
  const cases: [Record<string, unknown>, number][] = [
    [{ texture: false, geometry_quality: 'original' }, 100],
    [{ texture: false, geometry_quality: 'detailed' }, 115],
    [{ texture: false, geometry_quality: 'original', pbr: true, texture_quality: 'ultra' }, 100],
    [{ texture: true, geometry_quality: 'original', pbr: false, texture_quality: 'standard' }, 100],
    [{ texture: true, geometry_quality: 'original', pbr: true, texture_quality: 'ultra' }, 125],
    [{ texture: false, geometry_quality: 'detailed', generate_parts: true, smart_poly: true }, 165],
  ];
  for (const [parameters, expected] of cases) {
    const quote = await pricing.quote('canvas_run', {
      _canvas_quotes: [
        {
          node_id: 'canvas-h35',
          operation: 'model',
          parameters: { model_version: version, ...parameters },
        },
      ],
    });
    assert.equal(quote.known, true);
    assert.equal(quote.credits, expected);
    assert.match(quote.explanation, /listed prices/i);
  }
});

test('H3.5 omitted charge controls use verified Canvas defaults only for estimation without altering input', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.reviewed_at) });
  const pricing = new PricingService('/missing-h35-prices.json', snapshot);
  for (const [parameters, expected] of [
    [{ texture: false }, 115],
    [{ texture: true, texture_quality: 'standard' }, 120],
    [{ texture: true, texture_quality: 'standard', pbr: false }, 115],
  ] as [Record<string, unknown>, number][]) {
    const planned = row(parameters);
    const original = structuredClone(planned);
    const quote = await pricing.quote('canvas_run', { _canvas_quotes: [planned] });
    assert.equal(quote.credits, expected);
    assert.deepEqual(planned, original);
    assert.equal(Object.hasOwn(planned.parameters as object, 'geometry_quality'), false);
  }
});

test('H3.5 rejects missing listed prices even when the cheaper payable key or old HD keys exist', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.reviewed_at) });
  const older = structuredClone(snapshot);
  delete older.credits.GenerateBaseH35Original;
  const pricing = new PricingService('/missing-h35-prices.json', older);
  const quote = await pricing.quote('canvas_run', { _canvas_quotes: [row({})] });
  assert.equal(quote.known, false);
  assert.equal(quote.credits, undefined);
  assert.match(quote.explanation, /H3\.5|GenerateBaseH35Original/);
});

test('H3.5 does not change older HD pricing and aggregates the exact selected Canvas rows', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.reviewed_at) });
  const pricing = new PricingService('/missing-h35-prices.json', snapshot);
  const legacy = row({
    model_version: 'v3.1-20260211',
    texture: true,
    texture_quality: 'extreme',
    geometry_quality: 'detailed',
    pbr: true,
  });
  legacy.node_id = 'legacy-hd';
  const quote = await pricing.quote('canvas_run', { _canvas_quotes: [legacy, row({ texture: false })] });
  assert.equal(quote.known, true);
  assert.equal(quote.credits, 180);
});

test('H3.5 prices remain unavailable after review expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(snapshot.expires_at) + 1 });
  const pricing = new PricingService('/missing-h35-prices.json', snapshot);
  const quote = await pricing.quote('canvas_run', { _canvas_quotes: [row({})] });
  assert.equal(quote.known, false);
  assert.equal(quote.credits, undefined);
  assert.match(quote.explanation, /expired/);
});
