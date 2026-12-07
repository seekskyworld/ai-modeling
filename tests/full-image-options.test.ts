/** Full image tools retain Studio controls and reference roles across the MCP → CLI boundary. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { z } from 'zod';
import { toolMetadata } from '../cli/commands.ts';
import { fullToolPlan } from '../cli/compat/full-tools.ts';
import { generationPlan } from '../cli/compat/planning.ts';
import { CliBridge } from '../mcp/cli-bridge.ts';
import { Operations } from '../studio/api/operations.ts';
import type { StudioClient } from '../studio/api/client.ts';
import type { Job } from '../studio/contracts/types.ts';
import { array, object } from '../studio/contracts/errors.ts';
import { fixture } from './helpers.ts';

const imageTool = 'ai_modeling_generate_image';
const imageToolSchema = () =>
  z.fromJSONSchema(toolMetadata('full').find((tool) => tool.name === imageTool)!.inputSchema);
const planned = (input: Record<string, unknown>) =>
  fullToolPlan(imageTool, object(imageToolSchema().parse(input)));

function offlineOperations() {
  const operations = new Operations(
    {
      request: async () => {
        throw new Error('Image option mapping must not access an account or the network.');
      },
    } as unknown as StudioClient,
    [],
  );
  operations.imageReference = async (input, file) => ({
    bucket: 'fixture-bucket',
    key: path.basename(file || String(input.image_path)),
    image_audit_result: 'pass',
    image_source: 'upload',
  });
  return operations;
}

test('conflicting image ratio aliases are rejected before silently discarding an explicit scale', () => {
  for (const model of ['banana', 'banana_pro', 'banana2', 'midjourney']) {
    const param = { scale: '1:1', aspect_ratio: '16:9' };
    for (const build of [
      () => generationPlan('text-to-image', ['cube'], { model, param }),
      () => generationPlan('image-to-image', ['front.png'], { model, param, prompt: 'cube' }),
      () => fullToolPlan(imageTool, { prompt: 'cube', model, ...param }),
    ])
      assert.throws(build, { code: 'INVALID_INPUT', message: /scale.*aspect_ratio/i });
    assert.deepEqual(param, { scale: '1:1', aspect_ratio: '16:9' });
  }
});

test('matching image ratio aliases merge without mutation and GPT keeps its official ignored-field warning', () => {
  const flags = { model: 'banana', param: { scale: '16:9', aspect_ratio: '16:9' } };
  const before = structuredClone(flags);
  const same = generationPlan('text-to-image', ['cube'], flags);
  assert.equal(same.steps[0]!.parameters.scale, '16:9');
  assert.equal(same.steps[0]!.parameters.aspect_ratio, undefined);
  assert.deepEqual(flags, before);
  const ignored = generationPlan('text-to-image', ['cube'], {
    model: 'chat_image_2.5_sunburst',
    param: { scale: '4:3', aspect_ratio: '16:9' },
  });
  assert.equal(ignored.steps[0]!.parameters.scale, '4:3');
  assert.ok(ignored.warnings.some((warning) => warning.includes('aspect_ratio')));
});

test('full image controls preserve primary and additional references in the native request', async () => {
  const input = {
    prompt: 'Render this sketch, preserving the subject and reference colors.',
    inputs: ['base.png', 'style.png', 'detail.png'],
    edit_base: true,
    amount: 4,
    resolution: '4K',
    scale: '16:9',
    sketch_to_render: true,
    t_pose: false,
  };
  const original = structuredClone(input);
  const step = planned(input).steps[0]!;
  assert.equal(step.parameters.image_path, path.resolve('base.png'));
  assert.deepEqual(
    step.parameters.image_paths,
    ['style.png', 'detail.png'].map((file) => path.resolve(file)),
  );
  assert.equal(Object.hasOwn(step.parameters, 'edit_base'), false);
  const request = await offlineOperations().build({ operation: 'image', input: step.parameters } as Job);
  assert.equal(request.route, '/v2/studio/image/gen_image_v2');
  assert.deepEqual(request.body, {
    amount: 4,
    if_upload: true,
    model_version: 'gpt_image_2.5_sunburst',
    prompt: input.prompt,
    resolution: '4K',
    scale: '16:9',
    sketch_to_render: true,
    t_pose: false,
    image: { bucket: 'fixture-bucket', key: 'base.png', image_audit_result: 'pass', image_source: 'upload' },
    images: ['style.png', 'detail.png'].map((key) => ({
      bucket: 'fixture-bucket',
      key,
      image_audit_result: 'pass',
      image_source: 'upload',
    })),
  });
  assert.deepEqual(input, original);

  const fusion = planned({ ...input, edit_base: false, sketch_to_render: false }).steps[0]!;
  assert.equal(fusion.parameters.image_path, undefined);
  assert.deepEqual(
    fusion.parameters.image_paths,
    input.inputs.map((file) => path.resolve(file)),
  );
  const mixed = planned({ ...input, inputs: ['@base', 'style.png', '@detail'] }).steps[0]!;
  assert.deepEqual(mixed.imageReferences, [
    { reference: '@base', target: 'image_asset' },
    { reference: '@detail', target: 'image_sources', index: 1 },
  ]);
});

test('full image auto ratio and template controls reuse the existing Studio mapping', async () => {
  const controls = [
    { template_id: 'fixture-template' },
    { template_name: 'character_extraction' },
    { t_pose: true },
  ];
  for (const control of controls) {
    const step = planned({ input: 'base.png', scale: 'auto', ...control }).steps[0]!;
    for (const [key, value] of Object.entries(control)) assert.equal(step.parameters[key], value);
    assert.equal(step.parameters.prompt, undefined);
  }
  const step = planned({ input: 'base.png', scale: 'auto', template_id: 'fixture-template' }).steps[0]!;
  const request = await offlineOperations().build({ operation: 'image', input: step.parameters } as Job);
  assert.equal(Object.hasOwn(request.body, 'scale'), false);
  assert.equal(request.body.template_id, 'fixture-template');
  assert.equal(request.body.prompt, '');
});

test('full image options enforce native limits, source roles and conflicting aliases', () => {
  for (const invalid of [
    { amount: 0 },
    { amount: 5 },
    { amount: 1.5 },
    { scale: '100:1' },
    { resolution: '8K' },
    { edit_base: 'true' },
    { model: 'banana', resolution: '2K' },
    { size: '1024x1024', scale: '16:9' },
    { size: '1K', resolution: '4K' },
    { template_id: 'fixture-template', template_name: 'figure' },
    { template: 'figure', template_name: 't_pose' },
    { sketch_to_render: true },
    { input: 'base.png', inputs: ['style.png'] },
    { inputs: [] },
    { inputs: ['base.png', 'style.png'], sketch_to_render: true },
  ])
    assert.throws(() => planned({ prompt: 'cube', ...invalid }), JSON.stringify(invalid));
  const aliases = planned({ prompt: 'cube', template: 'figure', template_name: 'figure' });
  assert.equal(aliases.steps[0]!.parameters.template_name, 'figure');
});

test('full image schema adds no default values and retains existing request normalization', () => {
  const input = { prompt: 'cube' };
  const parsed = imageToolSchema().parse(input);
  assert.deepEqual(parsed, input);
  const step = planned(input).steps[0]!;
  assert.deepEqual(step, generationPlan('text-to-image', ['cube'], {}).steps[0]);
  assert.equal(step.parameters.model_version, 'gpt_image_2.5_sunburst');
  assert.equal(step.parameters.amount, 1);
  assert.equal(step.parameters.resolution, '1K');
  assert.equal(step.parameters.scale, '1:1');
});

test('edit-base requires an actual image while false and single-image inputs keep their existing meaning', () => {
  for (const build of [
    () => generationPlan('text-to-image', ['cube'], { editBase: true }),
    () => planned({ prompt: 'cube', edit_base: true }),
  ])
    assert.throws(build, { code: 'INVALID_INPUT', message: /edit.base.*image/i });
  assert.deepEqual(planned({ prompt: 'cube', edit_base: false }).steps, planned({ prompt: 'cube' }).steps);
  assert.deepEqual(
    planned({ prompt: 'cube', input: 'base.png', edit_base: true }).steps,
    planned({ prompt: 'cube', input: 'base.png' }).steps,
  );
});

test('full image dry-run crosses the real CLI bridge without authentication or business requests', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-full-image-preview-'));
  const trace = path.join(directory, 'trace.jsonl');
  await writeFile(trace, '');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_|LIVE27_)/.test(entry[0]),
    ),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: directory,
    AI_MODELING_PROFILE: 'full-image-preview',
    LIVE27_TRACE: trace,
  });
  const bridge = new CliBridge({
    command: process.execPath,
    args: [
      '--import',
      fileURLToPath(new URL('./live27-auth-cli-hook.ts', import.meta.url)),
      fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
    ],
    env,
  });
  try {
    const input = {
      prompt: 'A mint green toy cube.',
      amount: 4,
      resolution: '4K',
      scale: '16:9',
      dry_run: true,
    };
    const response = await bridge.call(imageTool, input, undefined, 'full');
    assert.equal(response.error, undefined, JSON.stringify(response));
    const preview = object(response.result);
    assert.equal(preview.dry_run, true);
    assert.equal(preview.valid, true);
    assert.deepEqual(preview.steps, planned(input).steps);
    const step = object(array(preview.steps)[0]);
    const parameters = object(step.parameters);
    assert.equal(step.operation, 'image');
    assert.equal(parameters.amount, 4);
    assert.equal(parameters.resolution, '4K');
    assert.equal(parameters.scale, '16:9');
    assert.equal(Object.hasOwn(parameters, 'dry_run'), false);
    assert.equal(preview.estimated_credits, null);
    assert.deepEqual(preview.pending_uploads, []);
    const records = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => object(JSON.parse(line)));
    assert.equal(records.filter((record) => record.kind === 'cli-process').length, 1);
    assert.ok(
      records.every(
        (record) => record.kind !== 'ensure-login' && !String(record.kind).startsWith('business-'),
      ),
      JSON.stringify(records),
    );
  } finally {
    bridge.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('isolated MCP bridge preserves image controls, source roles and request identity through real CLI parsing', async () => {
  const f = await fixture();
  const trace = path.join(f.dir, 'trace.jsonl');
  const inputs = ['base.png', 'detail.png'].map((file) => path.join(f.dir, file));
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#33aa99' } })
    .png()
    .toBuffer();
  await writeFile(trace, '');
  await writeFile(path.join(f.dir, 'login-complete'), 'synthetic login');
  for (const file of inputs) await writeFile(file, bytes);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_|LIVE27_)/.test(entry[0]),
    ),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: f.dir,
    AI_MODELING_PROFILE: 'full-image-options',
    LIVE27_TRACE: trace,
    LIVE27_CASE: 'resume',
  });
  const bridge = new CliBridge({
    command: process.execPath,
    args: [
      '--import',
      fileURLToPath(new URL('./live27-auth-cli-hook.ts', import.meta.url)),
      fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
    ],
    env,
  });
  const input = {
    prompt: 'Use the primary shape and the additional reference color.',
    inputs,
    edit_base: true,
    amount: 4,
    resolution: '4K',
    scale: '16:9',
    request_id: 'full-image-controls-fixture',
  };
  try {
    const result = await bridge.call(imageTool, input, undefined, 'full');
    assert.equal(result.error, undefined, JSON.stringify(result));
    const job = f.jobs.find('test-account', input.request_id + '-0');
    assert.ok(job, JSON.stringify(result));
    assert.equal(job.state, 'submitted');
    assert.equal(job.input.image_path, inputs[0]);
    assert.deepEqual(job.input.image_paths, [inputs[1]]);
    assert.equal(job.input.amount, 4);
    assert.equal(job.input.resolution, '4K');
    assert.equal(job.input.scale, '16:9');
    assert.equal(Object.hasOwn(job.input, 'edit_base'), false);
    const request = await offlineOperations().build(job);
    assert.equal(object(request.body.image).key, 'base.png');
    assert.deepEqual(request.body.images, [
      { bucket: 'fixture-bucket', key: 'detail.png', image_audit_result: 'pass', image_source: 'upload' },
    ]);
    const repeat = await bridge.call(imageTool, input, undefined, 'full');
    assert.equal(repeat.error, undefined, JSON.stringify(repeat));
    assert.equal(f.jobs.list('test-account', 10).length, 1);
    const conflict = await bridge.call(imageTool, { ...input, amount: 2 }, undefined, 'full');
    assert.equal(object(conflict.error).code, 'IDEMPOTENCY_CONFLICT');
    const records = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => object(JSON.parse(line)));
    assert.equal(records.filter((record) => record.kind === 'cli-process').length, 3);
    assert.equal(records.filter((record) => record.kind === 'business-submit').length, 1);
    assert.equal(
      records.some((record) => record.kind === 'ensure-login'),
      false,
    );
  } finally {
    bridge.close();
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
