/** Native H3.5 input and request contracts; these fixtures do not claim live geometry/texture effects. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalize } from '../studio/contracts/schemas.ts';
import { H35_MODEL } from '../studio/contracts/model-policy.ts';
import { Operations } from '../studio/api/operations.ts';
import type { StudioClient } from '../studio/api/client.ts';
import type { Job } from '../studio/contracts/types.ts';

const input = (overrides: Record<string, unknown> = {}) =>
  normalize('model', {
    mode: 'text',
    prompt: 'a mint-green toy cube',
    model_version: H35_MODEL,
    ...overrides,
  });
const job = (parameters: Record<string, unknown>) => ({ operation: 'model', input: parameters }) as Job;

test('H3.5 face defaults depend on geometry quality and preserve explicit normalized requests', () => {
  for (const geometry of ['standard', 'original', 'detailed']) {
    const normalized = input({ geometry_quality: geometry });
    assert.equal(normalized.face_limit, geometry === 'detailed' ? 5000000 : 2000000);
    assert.deepEqual(normalize('model', normalized), normalized);
    assert.equal(input({ geometry_quality: geometry, face_limit: 20000 }).face_limit, 20000);
  }
  const explicit = input({ geometry_quality: 'detailed', face_limit: 23456 });
  assert.deepEqual(normalize('model', explicit), explicit);
  for (const version of ['v3.1-20260211', 'v3.0-20250812', 'v2.5-20250123', 'Nexus-v2.0-20260801']) {
    const legacy = normalize('model', { mode: 'text', prompt: 'cube', model_version: version });
    assert.equal(legacy.face_limit, 8000);
    assert.equal(legacy.geometry_quality, 'standard');
    assert.deepEqual(normalize('model', legacy), legacy);
    assert.throws(() => normalize('model', { ...legacy, face_limit: 5000000 }));
  }
});

test('H3.5 rejects invalid ranges, topology and texture combinations before constructing requests', () => {
  for (const invalid of [
    { face_limit: 19999 },
    { face_limit: 2000001 },
    { geometry_quality: 'original', face_limit: 2000001 },
    { geometry_quality: 'detailed', face_limit: 5000001 },
    { face_limit: 20000.5 },
    { face_limit: '20000' },
    { face_limit: 20000, quad: true },
    { texture: true, texture_quality: 'fast' },
    { texture: true, generate_parts: true },
    { enable_image_autofix: true },
    { model_version: 'v3.5-20260815' },
    { model_version: 'v3.1-20260211', geometry_quality: 'original' },
  ])
    assert.throws(() => input(invalid));
  assert.equal(input({ generate_parts: true, texture: false }).generate_parts, true);
});

test('H3.5 standard maps to native original while existing H3.1 standard is unchanged', async () => {
  const operations = new Operations({} as StudioClient, []);
  for (const geometry_quality of ['standard', 'original', 'detailed']) {
    const parameters = input({ geometry_quality });
    const request = await operations.build(job(parameters));
    assert.equal(request.route, '/v2/studio/operation/text_to_model');
    assert.equal(
      request.body.geometry_quality,
      geometry_quality === 'standard' ? 'original' : geometry_quality,
    );
    assert.equal(request.body.model_version, H35_MODEL);
    assert.equal(request.body.face_limit, parameters.face_limit);
    assert.equal(parameters.geometry_quality, geometry_quality);
  }
  const legacy = await operations.build(job(input({ model_version: 'v3.1-20260211' })));
  assert.equal(legacy.body.geometry_quality, 'standard');
  assert.equal(legacy.body.face_limit, 8000);
});

test('screenshot controls map to the native image request without losing audit, privacy or quality', async () => {
  const calls: string[] = [];
  const operations = new Operations(
    {
      request: async (method: string, route: string, body: Record<string, unknown>) => {
        calls.push(`${method} ${route}`);
        assert.equal(route, '/v2/studio/image/get_image_asset');
        return {
          asset_id: body.asset_id,
          status: 'success',
          output: {
            data: [{ bucket: 'fixture-bucket', key: `${body.asset_id}.png`, image_audit_result: 'pass' }],
          },
        };
      },
    } as unknown as StudioClient,
    [],
  );
  for (const [mode, source, route] of [
    ['image', { image_asset: { asset_id: 'reference' } }, 'image_to_model'],
    ['batch', { image_assets: [{ asset_id: 'front' }, { asset_id: 'back' }] }, 'batch_image_to_model'],
    [
      'multiview',
      { image_assets: [{ asset_id: 'front' }, null, { asset_id: 'back' }, null] },
      'multiview_to_model',
    ],
  ] as const) {
    const parameters = normalize('model', {
      mode,
      ...source,
      model_version: H35_MODEL,
      geometry_quality: 'detailed',
      face_limit: 5000000,
      texture: true,
      texture_quality: 'ultra',
      pbr: true,
      delight: true,
      generate_parts: false,
      enable_image_autofix: false,
      visibility: 'shareable',
    });
    const request = await operations.build(job(parameters));
    assert.equal(request.route, `/v2/studio/operation/${route}`);
    for (const key of [
      'model_version',
      'geometry_quality',
      'face_limit',
      'texture',
      'pbr',
      'delight',
      'generate_parts',
      'visibility',
    ])
      assert.equal(request.body[key], parameters[key]);
    assert.equal(request.body.texture_quality, 'extreme');
    assert.equal(request.body.quad, false);
    assert.equal(request.body.texture_alignment, 'original_image');
    assert.equal(request.body.enable_image_autofix, mode === 'multiview' ? undefined : false);
    if (mode === 'multiview') assert.equal((request.body.image as unknown[])[1], null);
  }
  assert.equal(calls.length, 5);
});
