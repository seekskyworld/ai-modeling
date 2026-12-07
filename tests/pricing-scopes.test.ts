/** Independent review deadlines, pinned evidence and atomic installation without a Studio account. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { priceSchema } from '../studio/api/pricing.ts';
import { TripoError } from '../studio/contracts/errors.ts';
import {
  installPricingSnapshot,
  pricingSnapshotStatus,
  pricingStatus,
  verifyPricingBytes,
} from '../studio/api/pricing-maintenance.ts';

const now = Date.parse('2035-01-10T12:00:00Z');
const js = Buffer.from('export const oldListedBase = 100;');
const reference = Buffer.from('# Synthetic official H3.5 reference\nTexture base: 10\n');
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const jsUrl = 'https://tripo-webapp-assets.tripo3d.ai/studio-prod/_nuxt/scoped-test.js';
const referenceUrl =
  'https://raw.githubusercontent.com/Tripo-Developer/Tripo-Studio-MCP/' +
  'a'.repeat(40) +
  '/skills/tripo-studio-mcp/references/credit-rules.md';
function partial() {
  return priceSchema.parse({
    reviewed_at: new Date(now - 7 * 86400000).toISOString(),
    expires_at: new Date(now - 86400000).toISOString(),
    source: 'Synthetic expired legacy review',
    credits: { GenerateBase: 15 },
    evidence: [{ url: jsUrl, sha256: digest(js) }],
    scoped_reviews: {
      studio_h35: {
        reviewed_at: new Date(now - 3600000).toISOString(),
        expires_at: new Date(now + 86400000).toISOString(),
        source: 'Synthetic reviewed H3.5 reference',
        credits: { StudioH35BaseOriginal: 100, StudioH35TextureBase: 10 },
        evidence: [{ url: referenceUrl, sha256: digest(reference) }],
      },
    },
  });
}
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
async function directory(t: test.TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ai-modeling-price-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('partial review verification checks both source digests without renewing legacy prices', async () => {
  const original = partial(),
    encoded = bytes(original),
    requests: string[] = [];
  const result = await verifyPricingBytes(encoded, {
    sha256: digest(encoded),
    nowMs: now,
    network: true,
    fetcher: async (url, init) => {
      requests.push(String(url));
      assert.equal(init?.redirect, 'error');
      const headers = new Headers(init?.headers);
      assert.equal(headers.has('authorization'), false);
      assert.equal(headers.has('cookie'), false);
      return new Response(String(url) === jsUrl ? js : reference);
    },
  });
  assert.deepEqual(requests, [jsUrl, referenceUrl]);
  assert.deepEqual(result.snapshot, original);
  assert.equal(result.result.state, 'expired');
  assert.equal(result.result.global_usable, false);
  assert.equal(result.result.usable, false);
  assert.equal(result.result.overall_state, 'partial');
  assert.equal(result.result.scopes.studio_h35?.state, 'expiring');
  assert.equal(result.result.evidence_verified_online, true);
  assert.equal(result.result.expires_at, original.expires_at);
});

test('only the exact official references at a fixed commit are permitted inside the H3.5 scope', async () => {
  const invalid = [
    referenceUrl.replace('a'.repeat(40), 'main'),
    referenceUrl.replace('a'.repeat(40), 'v0.1.4'),
    referenceUrl.replace('Tripo-Developer', 'another-maintainer'),
    referenceUrl.replace('credit-rules.md', 'README.md'),
    referenceUrl.replace('https://', 'http://'),
    referenceUrl + '?raw=true',
    referenceUrl + '#credits',
  ];
  for (const url of invalid) {
    const input = partial();
    input.scoped_reviews!.studio_h35!.evidence[0]!.url = url;
    await assert.rejects(
      verifyPricingBytes(bytes(input), { nowMs: now }),
      (error) => error instanceof TripoError && ['INVALID_INPUT', 'INVALID_PRICING'].includes(error.code),
    );
  }
  const globalReference = partial();
  globalReference.evidence = [{ url: referenceUrl, sha256: digest(reference) }];
  await assert.rejects(verifyPricingBytes(bytes(globalReference), { nowMs: now }), {
    code: 'INVALID_PRICING',
  });
  const generationReference = partial();
  generationReference.scoped_reviews!.studio_h35!.evidence[0]!.url = referenceUrl.replace(
    'credit-rules.md',
    'generation.md',
  );
  await verifyPricingBytes(bytes(generationReference), { nowMs: now });
});

test('unknown review scopes and cross-scope price keys are rejected while legacy files remain readable', () => {
  const input = partial();
  assert.equal(
    priceSchema.safeParse({ ...input, scoped_reviews: { canvas: input.scoped_reviews!.studio_h35 } }).success,
    false,
  );
  const crossScope = structuredClone(input);
  crossScope.scoped_reviews!.studio_h35!.credits.GenerateBase = 15;
  assert.equal(priceSchema.safeParse(crossScope).success, false);
  delete input.scoped_reviews;
  input.expires_at = new Date(now + 86400000).toISOString();
  const result = pricingSnapshotStatus(priceSchema.parse(input), now);
  assert.equal(result.usable, true);
  assert.equal(result.overall_state, 'current');
  assert.deepEqual(result.scopes, {});
});

test('a current legacy table and stale supplemental scope cannot pass complete pricing readiness', () => {
  const input = partial();
  input.expires_at = new Date(now + 86400000).toISOString();
  input.scoped_reviews!.studio_h35!.expires_at = new Date(now - 1).toISOString();
  const status = pricingSnapshotStatus(input, now);
  assert.equal(status.state, 'expiring');
  assert.equal(status.global_usable, true);
  assert.equal(status.usable, false);
  assert.equal(status.overall_state, 'partial');
  assert.equal(status.scopes.studio_h35?.usable, false);
});

test('expired, future and evidence-free scoped reviews do not make an expired snapshot installable', async () => {
  for (const change of [
    { expires_at: new Date(now).toISOString() },
    { reviewed_at: new Date(now + 1).toISOString() },
    { evidence: [] },
  ]) {
    const input = partial();
    Object.assign(input.scoped_reviews!.studio_h35!, change);
    await assert.rejects(verifyPricingBytes(bytes(input), { nowMs: now }), { code: 'PRICE_UNKNOWN' });
  }
});

test('a current scope cannot authorize a future, malformed or evidence-free global review envelope', async () => {
  for (const change of [
    { reviewed_at: new Date(now + 1).toISOString(), expires_at: new Date(now + 86400000).toISOString() },
    { reviewed_at: new Date(now - 1000).toISOString(), expires_at: new Date(now - 2000).toISOString() },
    { evidence: [] },
  ]) {
    const input = { ...partial(), ...change };
    assert.equal(pricingSnapshotStatus(input, now).overall_state, 'invalid');
    await assert.rejects(verifyPricingBytes(bytes(input), { nowMs: now }), { code: 'PRICE_UNKNOWN' });
  }
});

test('scoped updates install atomically and reject independent review rollback or removal', async (t) => {
  const dir = await directory(t),
    initial = partial();
  const installed = await installPricingSnapshot(dir, bytes(initial), { nowMs: now });
  assert.equal(installed.pricing_imported, true);
  assert.equal(installed.usable, false);
  const original = await readFile(path.join(dir, 'pricing.json'));
  const older = structuredClone(initial);
  older.scoped_reviews!.studio_h35!.reviewed_at = new Date(now - 7200000).toISOString();
  await assert.rejects(installPricingSnapshot(dir, bytes(older), { nowMs: now }), {
    code: 'PRICING_ROLLBACK',
  });
  const removed = structuredClone(initial);
  delete removed.scoped_reviews;
  removed.reviewed_at = new Date(now).toISOString();
  removed.expires_at = new Date(now + 86400000).toISOString();
  await assert.rejects(installPricingSnapshot(dir, bytes(removed), { nowMs: now }), {
    code: 'PRICING_ROLLBACK',
  });
  assert.deepEqual(await readFile(path.join(dir, 'pricing.json')), original);
  const newer = structuredClone(initial);
  newer.scoped_reviews!.studio_h35!.reviewed_at = new Date(now - 1000).toISOString();
  await installPricingSnapshot(dir, bytes(newer), { nowMs: now });
  const status = await pricingStatus(dir, now);
  assert.equal(status.scopes.studio_h35?.reviewed_at, newer.scoped_reviews!.studio_h35!.reviewed_at);
  assert.equal(status.expires_at, initial.expires_at);
  assert.equal(status.overall_state, 'partial');
});

test('a changed scoped reference cannot replace installed bytes', async (t) => {
  const dir = await directory(t),
    initial = partial();
  await installPricingSnapshot(dir, bytes(initial), { nowMs: now });
  const original = await readFile(path.join(dir, 'pricing.json'));
  await assert.rejects(
    installPricingSnapshot(dir, bytes(initial), {
      nowMs: now,
      network: true,
      fetcher: async (url) => new Response(String(url) === jsUrl ? js : Buffer.from('changed reference')),
    }),
    { code: 'PRICING_EVIDENCE_CHANGED' },
  );
  assert.deepEqual(await readFile(path.join(dir, 'pricing.json')), original);
});
