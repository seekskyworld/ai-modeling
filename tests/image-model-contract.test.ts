/** Cross-layer checks for the Studio image selectors exposed through full MCP. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { toolMetadata } from '../cli/commands.ts';
import { fullToolPlan } from '../cli/compat/full-tools.ts';
import { generationPlan } from '../cli/compat/planning.ts';
import { redoPlan } from '../cli/compat/redo.ts';
import { normalize } from '../studio/contracts/schemas.ts';
import { Operations } from '../studio/api/operations.ts';
import { PricingService } from '../studio/api/pricing.ts';
import { reviewedPrices } from '../studio/api/reviewed-prices.ts';
import type { StudioClient } from '../studio/api/client.ts';
import type { Job } from '../studio/contracts/types.ts';
import { object } from '../studio/contracts/errors.ts';

const imageTool = toolMetadata('full').find((tool) => tool.name === 'ai_modeling_generate_image')!;
const imageToolSchema = z.fromJSONSchema(imageTool.inputSchema);

test('full MCP exposes the six mapped Studio image choices through requests, pricing and redo', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(reviewedPrices.reviewed_at) });
  const pricing = new PricingService('/missing-image-model-contract-prices.json', reviewedPrices);
  const requests = new Operations({} as StudioClient, []);
  for (const [model, native, credits] of [
    ['chat_image_2', 'gpt_image_2', 20],
    ['chat_image_2.5_sunburst', 'gpt_image_2.5_sunburst', 20],
    ['banana_pro', 'gemini_3_pro_image_preview', 20],
    ['banana2', 'gemini_3.1_flash_image_preview', 10],
    ['banana', 'gemini_2.5_flash_image_preview', 10],
    ['midjourney', 'midjourney', 10],
  ] as const) {
    const args = object(imageToolSchema.parse({ prompt: 'a wooden fox', model }));
    const step = fullToolPlan(imageTool.name, args).steps[0]!;
    assert.equal(step.operation, 'image');
    assert.equal(step.parameters.model_version, native);
    const job = {
      operation: 'image',
      state: 'succeeded',
      input: step.parameters,
      remote_ids: {},
    } as Job;
    const request = await requests.build(job);
    assert.equal(request.route, '/v2/studio/image/gen_image_v2');
    assert.equal(request.body.model_version, native);
    assert.equal(request.body.prompt, 'a wooden fox');
    assert.equal(request.body.amount, 1);
    assert.equal(request.body.resolution, '1K');
    assert.equal(request.body.scale, '1:1');
    const quote = await pricing.quote('image', step.parameters);
    assert.equal(quote.known, true);
    assert.equal(quote.credits, credits);
    assert.deepEqual(redoPlan(job).steps[0]!.parameters, step.parameters);
    assert.throws(() => redoPlan(job, 0), { code: 'STUDIO_CAPABILITY_UNAVAILABLE' });
  }
});

test('full MCP Midjourney rejects reference-image requests while existing editing models retain their source', () => {
  for (const references of [{ input: '@source' }, { inputs: ['source.png', 'reference.png'] }]) {
    const args = object(
      imageToolSchema.parse({ prompt: 'a wooden fox', model: 'midjourney', ...references }),
    );
    assert.throws(() => fullToolPlan(imageTool.name, args), /text-to-image only/);
  }
  for (const model of ['chat_image_2', 'chat_image_2.5_sunburst', 'banana_pro', 'banana2', 'banana']) {
    const args = object(imageToolSchema.parse({ prompt: 'a wooden fox', model, input: '@source' }));
    const step = fullToolPlan(imageTool.name, args).steps[0]!;
    assert.equal(step.source, '@source');
    assert.deepEqual(step.parameters.image_asset, { asset_id: 'upstream', output_index: 0 });
  }
});

test('unmapped official image controls and REST model versions do not select another model', () => {
  for (const options of [
    { image_seed: 0 },
    { negative_prompt: 'blurred' },
    { quality: 'high' },
    { model: 'chat_image_2.5_flare' },
    { model: 'seedream_v5' },
  ]) {
    const args = object(imageToolSchema.parse({ prompt: 'a wooden fox', ...options }));
    assert.throws(() => fullToolPlan(imageTool.name, args));
  }
  assert.throws(() => generationPlan('text-to-image', ['a wooden fox'], { model: 'midjourney-v8.2' }));
  for (const model of ['v3.5-20260815', 'H3.6', 'v3.5-unknown'])
    assert.throws(() => generationPlan('text-to-model', ['a wooden fox'], { model }));
});

test('generation defaults and legacy model redo preserve their existing Studio identities', () => {
  assert.equal(normalize('image', { prompt: 'fox' }).model_version, 'gpt_image_2.5_sunburst');
  assert.equal(
    fullToolPlan(imageTool.name, { prompt: 'fox', input: '@source' }).steps[0]!.parameters.model_version,
    'gpt_image_2.5_sunburst',
  );
  assert.equal(normalize('model', { mode: 'text', prompt: 'fox' }).model_version, 'v3.1-20260211');
  assert.equal(
    generationPlan('text-to-model', ['fox'], {}).steps[0]!.parameters.model_version,
    'Nexus-v2.0-20260801',
  );
  for (const version of ['v3.1-20260211', 'v3.0-20250812', 'v2.5-20250123']) {
    const input = normalize('model', { mode: 'text', prompt: 'fox', model_version: version, model_seed: 7 });
    const job = { operation: 'model', state: 'succeeded', input, remote_ids: {} } as Job;
    assert.deepEqual(redoPlan(job, 0).steps[0]!.parameters, { ...input, model_seed: 0 });
    assert.equal(input.model_seed, 7);
  }
});
