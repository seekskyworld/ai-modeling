/** Studio REST H3.5 references have a separate formula and review lifetime from Canvas. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import { PricingService, priceSchema } from '../studio/api/pricing.ts';
import { reviewedPrices } from '../studio/api/reviewed-prices.ts';
import { canvasNodeQuote } from '../studio/api/canvas-pricing.ts';
import { pricingSnapshotStatus } from '../studio/api/pricing-maintenance.ts';
import type { Gateway } from '../studio/api/gateway.ts';
import { fixture } from './helpers.ts';

const now = Date.parse('2035-01-10T12:00:00Z');
const version = 'v3.5-20261108';
const evidence = {
  url:
    'https://raw.githubusercontent.com/Tripo-Developer/Tripo-Studio-MCP/' +
    'a'.repeat(40) +
    '/skills/tripo-studio-mcp/references/credit-rules.md',
  sha256: 'a'.repeat(64),
};
const scope = () => ({
  reviewed_at: new Date(now - 3600000).toISOString(),
  expires_at: new Date(now + 86400000).toISOString(),
  source: 'Synthetic pinned official reference plus Studio screenshot corroboration; not live billing',
  credits: {
    StudioH35BaseOriginal: 100,
    StudioH35BasePayable: 30,
    StudioH35TextureBase: 10,
    StudioH35GeometryDetailed: 15,
    StudioH35Texture4K: 10,
    StudioH35Texture8K: 20,
    StudioH35PBR: 5,
    StudioH35Parts: 30,
  },
  evidence: [evidence],
});
const snapshot = (legacyCurrent = false) =>
  priceSchema.parse({
    ...reviewedPrices,
    reviewed_at: new Date(now - 7 * 86400000).toISOString(),
    expires_at: new Date(now + (legacyCurrent ? 1 : -1) * 86400000).toISOString(),
    scoped_reviews: { studio_h35: scope() },
  });
const parameters = {
  model_version: version,
  mode: 'image',
  texture: true,
  texture_quality: 'ultra',
  geometry_quality: 'detailed',
  pbr: true,
  delight: true,
  face_limit: 5000000,
};

test('current Studio H3.5 scope quotes 150 while the expired global table remains unavailable', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const current = snapshot(),
    pricing = new PricingService('/missing-native-h35.json', current);
  const before = structuredClone(parameters);
  const quote = await pricing.quote('model', parameters);
  assert.equal(quote.known, true);
  assert.equal(quote.credits, 150);
  assert.equal(quote.hard_limit, false);
  assert.equal(quote.source, scope().source);
  assert.match(quote.explanation, /reference.*estimate/i);
  assert.match(quote.explanation, /membership|discounts/);
  assert.deepEqual(parameters, before);
  const status = pricingSnapshotStatus(current, now);
  assert.equal(status.state, 'expired');
  assert.equal(status.usable, false);
  assert.equal(status.overall_state, 'partial');
  assert.equal(status.scopes.studio_h35?.usable, true);
  assert.equal(status.refresh_required, true);
  assert.equal((await pricing.quote('model', { texture: false })).known, false);
  const unquoted = await pricing.quote('modification', { accept_variable_cost: true });
  assert.equal(unquoted.known, false);
  assert.equal(unquoted.variable, undefined);
});

test('REST and Canvas select their own formulas internally and ignore caller-supplied routing hints', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const current = snapshot(true),
    pricing = new PricingService('/missing-native-h35.json', current);
  const hints = { _pricing_scope: 'canvas', pricing_scope: 'canvas', surface: 'canvas' };
  assert.equal((await pricing.quote('model', { ...parameters, ...hints })).credits, 150);
  const row = canvasNodeQuote(
    {
      id: 'h35',
      type: 'NODE_TYPE_GENERATE_HD_MODEL',
      params: {
        ...parameters,
        texture_quality: 'extreme',
        _pricing_scope: 'studio_h35',
      },
    },
    {},
  );
  assert.equal((await pricing.quote('canvas_run', { _canvas_quotes: [row] })).credits, 140);
  current.expires_at = new Date(now - 1).toISOString();
  const staleCanvas = new PricingService('/missing-native-h35.json', current);
  const quote = await staleCanvas.quote('canvas_run', { _canvas_quotes: [row], scope: 'studio_h35' });
  assert.equal(quote.known, false);
  assert.equal(quote.credits, undefined);
  assert.match(quote.explanation, /expired/);
});

test('native H3.5 texture base, geometry and PBR follow explicit controls without Canvas defaults', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const pricing = new PricingService('/missing-native-h35.json', snapshot());
  const cases: [Record<string, unknown>, number][] = [
    [{ texture: false }, 100],
    [{ texture: false, geometry_quality: 'detailed' }, 115],
    [{ texture: false, generate_parts: true }, 130],
    [{ texture: true }, 110],
    [{ texture: true, texture_quality: 'detailed' }, 120],
    [{ texture: true, texture_quality: 'ultra' }, 130],
    [{ texture: true, texture_quality: 'standard', pbr: true }, 115],
    [{ texture: true, geometry_quality: 'original' }, 110],
    [{ ...parameters, delight: false }, 150],
  ];
  for (const [input, expected] of cases) {
    const original = structuredClone(input);
    const quote = await pricing.quote('model', { model_version: version, ...input });
    assert.equal(quote.credits, expected);
    assert.deepEqual(input, original);
  }
  assert.equal(
    (
      await pricing.quote('model', {
        ...parameters,
        mode: 'batch',
        image_paths: ['reference-a.png', 'reference-b.png'],
      })
    ).credits,
    300,
  );
});

test('a native H3.5 scope cannot borrow old keys, payable prices, missing fees or unsupported controls', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const current = snapshot(true);
  const missingScope = structuredClone(current);
  delete missingScope.scoped_reviews;
  const missingBase = structuredClone(current);
  delete missingBase.scoped_reviews!.studio_h35!.credits.StudioH35BaseOriginal;
  const missingTexture = structuredClone(current);
  delete missingTexture.scoped_reviews!.studio_h35!.credits.StudioH35TextureBase;
  for (const incomplete of [missingScope, missingBase, missingTexture]) {
    const quote = await new PricingService('/missing-native-h35.json', incomplete).quote('model', parameters);
    assert.equal(quote.known, false);
    assert.equal(quote.credits, undefined);
  }
  const pricing = new PricingService('/missing-native-h35.json', current);
  for (const unsupported of [
    { quad: true },
    { smart_poly: true },
    { generate_parts: true },
    { enable_image_autofix: true },
    { texture_quality: 'fast' },
    { geometry_quality: 'unexpected' },
  ])
    assert.equal((await pricing.quote('model', { ...parameters, ...unsupported })).known, false);
});

test('expired, future or evidence-free H3.5 reviews cannot use a still-current global price table', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const change of [
    { expires_at: new Date(now).toISOString() },
    { reviewed_at: new Date(now + 1).toISOString() },
    { evidence: [] },
  ]) {
    const current = snapshot(true);
    Object.assign(current.scoped_reviews!.studio_h35!, change);
    const quote = await new PricingService('/missing-native-h35.json', current).quote('model', parameters);
    assert.equal(quote.known, false);
    assert.equal(quote.credits, undefined);
  }
  for (const change of [
    { reviewed_at: new Date(now + 1).toISOString() },
    { expires_at: new Date(now - 8 * 86400000).toISOString() },
    { evidence: [] },
  ]) {
    const current = { ...snapshot(true), ...change };
    const quote = await new PricingService('/missing-native-h35.json', current).quote('model', parameters);
    assert.equal(quote.known, false);
    assert.equal(quote.credits, undefined);
  }
});

test('a scoped H3.5 quote expiring during gateway preparation stops the final task write', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const current = snapshot(true);
  current.scoped_reviews!.studio_h35!.expires_at = new Date(now + 1000).toISOString();
  const f = await fixture();
  try {
    f.service.pricing = new PricingService('/missing-native-h35.json', current);
    f.gateway.account = async () => ({ authenticated: true, balance: 1000, account_ref: 'test-account' });
    let preparations = 0;
    (f.gateway as Gateway).submit = async (job, beforeSend) => {
      preparations++;
      assert.equal(job.quote.credits, 150);
      assert.equal(job.quote.expires_at, current.scoped_reviews!.studio_h35!.expires_at);
      // Simulate preparation completing after the independent review's deadline.
      t.mock.timers.tick(1001);
      beforeSend?.();
      f.gateway.posts++;
      return { remote_ids: { project_id: 'synthetic-project' } };
    };
    const result = await f.service.submit(
      'model',
      'h35-scope-expiry',
      {
        ...parameters,
        mode: 'text',
        prompt: 'A simple toy robot',
      },
      150,
    );
    assert.equal(preparations, 1);
    assert.equal(result.state, 'failed');
    assert.equal((result.error as { code: string }).code, 'PRICE_UNKNOWN');
    assert.equal(f.gateway.posts, 0);
    assert.equal(
      f.jobs.get(String(result.job_id)).quote.expires_at,
      current.scoped_reviews!.studio_h35!.expires_at,
    );
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
