/** Full MCP model controls retain the CLI request contract; all upstreams and credentials are fixtures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { toolMetadata } from '../cli/commands.ts';
import { fullToolPlan } from '../cli/compat/full-tools.ts';
import { executePlan, type Application } from '../cli/compat/runtime.ts';
import { CliBridge } from '../mcp/cli-bridge.ts';
import { Operations } from '../studio/api/operations.ts';
import type { StudioClient } from '../studio/api/client.ts';
import type { Job } from '../studio/contracts/types.ts';
import { array, object, TripoError } from '../studio/contracts/errors.ts';
import { fixture } from './helpers.ts';

const textTool = 'ai_modeling_text_to_3d';
const variants = [
  { name: textTool, input: { prompt: 'a simple toy cube' }, route: 'text_to_model' },
  { name: 'ai_modeling_image_to_3d', input: { input: 'front.png' }, route: 'image_to_model' },
  {
    name: 'ai_modeling_multiview_to_3d',
    input: { front: 'front.png', back: 'back.png' },
    route: 'multiview_to_model',
  },
];
const parsed = (name: string, input: Record<string, unknown>) =>
  object(z.fromJSONSchema(toolMetadata('full').find((tool) => tool.name === name)!.inputSchema).parse(input));
const planned = (name: string, input: Record<string, unknown>) => fullToolPlan(name, parsed(name, input));

function offlineOperations() {
  const operations = new Operations(
    {
      request: async () => {
        throw new Error('Explicit model controls must not trigger a symmetry precheck or real network.');
      },
    } as unknown as StudioClient,
    [],
  );
  operations.imageReference = async () => ({
    bucket: 'fixture-bucket',
    key: 'fixture.png',
    image_audit_result: 'pass',
    image_source: 'upload',
  });
  return operations;
}

test('all full modeling tools carry explicit P2 symmetry and variations into native requests', async () => {
  const operations = offlineOperations();
  for (const variant of variants)
    for (const symmetry of [false, true]) {
      const variations = [{ face_limit: 500 }, { face_limit: 25000 }];
      const args = {
        ...variant.input,
        model: 'P2',
        texture: false,
        quad: true,
        symmetry,
        variations,
      };
      const original = structuredClone(args);
      const plan = planned(variant.name, args);
      const step = plan.steps[0]!;
      assert.equal(plan.steps.length, 1);
      assert.equal(step.parameters.symmetry, symmetry);
      assert.deepEqual(step.parameters.variations, variations);
      const request = await operations.build({ operation: 'model', input: step.parameters } as Job);
      assert.equal(request.route, `/v2/studio/operation/${variant.route}`);
      assert.equal(request.body.symmetry, symmetry);
      assert.deepEqual(request.body.variations, variations);
      assert.equal(Object.hasOwn(request.body, 'face_limit'), false);
      assert.equal(request.body.model_version, 'Nexus-v2.0-20260801');
      assert.deepEqual(args, original);
    }
});

test('HD part granularity survives full planning and maps to native segmentation values', async () => {
  const operations = offlineOperations();
  for (const variant of variants)
    for (const model of ['H3.1', 'H3.5'])
      for (const [level, native] of [
        ['coarse', 'simple'],
        ['medium', 'balanced'],
        ['fine', 'detailed'],
      ]) {
        const plan = planned(variant.name, {
          ...variant.input,
          model,
          generate_parts: true,
          generate_parts_level: level,
        });
        const step = plan.steps[0]!;
        assert.equal(step.parameters.generate_parts_level, level);
        assert.equal(step.parameters.texture, false);
        assert.equal(step.parameters.pbr, false);
        assert.equal(step.parameters.quad, false);
        const request = await operations.build({ operation: 'model', input: step.parameters } as Job);
        assert.equal(request.body.generate_parts, true);
        assert.equal(request.body.segmentation_granularity, native);
        assert.equal(Object.hasOwn(request.body, 'generate_parts_level'), false);
      }
});

test('new full controls reject unsupported models, shapes, budgets and textured variations', () => {
  const base = { prompt: 'cube', model: 'P2', texture: false };
  for (const invalid of [
    { symmetry: 'false' },
    { model: 'P1', symmetry: false },
    { model: 'H3.1', symmetry: true },
    { model: 'H3.5', symmetry: false },
    { generate_parts_level: 'simple' },
    { model: 'H3.1', generate_parts_level: 'fine' },
    { model: 'P2', generate_parts: true, generate_parts_level: 'coarse' },
    { variations: [] },
    { variations: [{ face_limit: 500 }] },
    { variations: Array.from({ length: 5 }, () => ({ face_limit: 500 })) },
    { variations: [{ face_limit: 500 }, { face_limit: 501.5 }] },
    { variations: [{ face_limit: 500 }, { face_limit: 50001 }] },
    { variations: [{ face_limit: 500 }, { face_limit: 1000, model: 'P1' }] },
    { quad: true, variations: [{ face_limit: 500 }, { face_limit: 25001 }] },
    { model: 'P1', variations: [{ face_limit: 500 }, { face_limit: 1000 }] },
    { model: 'H3.5', variations: [{ face_limit: 20000 }, { face_limit: 30000 }] },
    { texture: true, variations: [{ face_limit: 500 }, { face_limit: 1000 }] },
  ])
    assert.throws(() => planned(textTool, { ...base, ...invalid }), JSON.stringify(invalid));
  assert.throws(() =>
    planned('ai_modeling_image_to_3d', {
      input: 'front.png',
      model: 'P2',
      texture: false,
      variations: [{ face_limit: 499 }, { face_limit: 1000 }],
    }),
  );
  for (const model of ['P2', 'P1', 'H3.1', 'H3.0', 'H2.5']) {
    const args = parsed(textTool, { prompt: 'cube', model, texture: false });
    assert.equal(Object.hasOwn(args, 'symmetry'), false);
    assert.equal(Object.hasOwn(args, 'variations'), false);
    assert.equal(Object.hasOwn(args, 'generate_parts_level'), false);
    const step = fullToolPlan(textTool, args).steps[0]!;
    assert.equal(step.parameters.face_limit, 8000);
    assert.equal(step.parameters.quad, false);
    assert.equal(step.parameters.symmetry, undefined);
    assert.equal(step.parameters.generate_parts_level, 'medium');
  }
});

test('MCP CLI bridge and advisory generation accept the controls without authentication or submission', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-modeling-full-model-options-'));
  const trace = path.join(dir, 'trace.jsonl');
  await writeFile(trace, '');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_)/.test(entry[0]),
    ),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: dir,
    AI_MODELING_PROFILE: 'full-model-options',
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
    for (const input of [
      {
        prompt: 'cube',
        model: 'P2',
        texture: false,
        symmetry: false,
        variations: [{ face_limit: 500 }, { face_limit: 5000 }],
      },
      { prompt: 'cube', model: 'H3.1', generate_parts: true, generate_parts_level: 'fine' },
    ]) {
      const result = await bridge.call(textTool, { ...input, dry_run: true }, undefined, 'full');
      assert.equal(result.error, undefined);
      assert.equal(object(result.result).valid, true);
      assert.deepEqual(object(result.result).steps, planned(textTool, input).steps);
      const advisory = await bridge.call(
        'ai_modeling_plan',
        {
          goal: 'prepare a model',
          steps: [{ tool: textTool, purpose: 'generate', generation: input }],
        },
        undefined,
        'full',
      );
      assert.equal(advisory.error, undefined);
      assert.deepEqual(
        object(object(array(object(advisory.result).steps)[0]).plan).steps,
        planned(textTool, input).steps,
      );
    }
    const records = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => object(JSON.parse(line)));
    assert.equal(records.filter((entry) => entry.kind === 'cli-process').length, 4);
    assert.ok(
      records.every((entry) => entry.kind !== 'ensure-login' && !String(entry.kind).startsWith('business-')),
      JSON.stringify(records),
    );
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('model controls keep their original request identity after restart and never replay unknown writes', async () => {
  const cases = [
    { input: { model: 'P2', symmetry: true }, changed: { symmetry: false } },
    {
      input: { model: 'H3.1', generate_parts: true, generate_parts_level: 'coarse' },
      changed: { generate_parts_level: 'fine' },
    },
    {
      input: { model: 'P2', variations: [{ face_limit: 500 }, { face_limit: 5000 }] },
      changed: { variations: [{ face_limit: 5000 }, { face_limit: 500 }] },
    },
    { input: { model: 'H3.1', t_pose: true }, changed: { t_pose: false } },
    {
      input: { model: 'H3.1', texture: true, texture_alignment: 'geometry' },
      changed: { texture_alignment: 'original_image' },
    },
  ];
  for (const item of cases)
    for (const lostReceipt of [false, true]) {
      let submissions = 0;
      const args = { prompt: 'cube', texture: false, ...item.input };
      const plan = planned(textTool, args);
      let f = await fixture();
      const configure = () => {
        f.gateway.submit = async () => {
          submissions++;
          if (lostReceipt) throw new TripoError('NETWORK_ERROR', 'Controlled lost receipt', 'unknown');
          return { remote_ids: { project_id: 'fixture-project', operator_id: 'fixture-operator' } };
        };
        return { service: f.service, studio: {} } as Application;
      };
      const flags = { requestId: 'full-model-options', wait: false, download: false };
      try {
        const first = await executePlan(configure(), plan, flags);
        assert.equal(first.status, lostReceipt ? 'outcome_unknown' : 'queued');
        const saved = f.jobs.list('test-account', 10);
        assert.equal(saved.length, 1);
        assert.equal(saved[0]!.state, lostReceipt ? 'outcome_unknown' : 'submitted');
        assert.deepEqual(saved[0]!.input, plan.steps[0]!.parameters);
        const dir = f.dir;
        f.jobs.close();
        f = await fixture(dir);
        const app = configure();
        const resumed = await executePlan(app, planned(textTool, args), flags);
        assert.equal(resumed.task_id, first.task_id);
        assert.equal(submissions, 1);
        await assert.rejects(executePlan(app, planned(textTool, { ...args, ...item.changed }), flags), {
          code: 'IDEMPOTENCY_CONFLICT',
        });
        assert.equal(submissions, 1);
      } finally {
        f.jobs.close();
        await rm(f.dir, { recursive: true, force: true });
      }
    }
});

test('text pose and texture guidance add no schema defaults or non-text pose controls', () => {
  const metadata = toolMetadata('full');
  const textProperties = object(metadata.find((tool) => tool.name === textTool)!.inputSchema.properties);
  const planProperties = object(
    metadata.find((tool) => tool.name === 'ai_modeling_plan')!.inputSchema.properties,
  );
  const generationProperties = object(
    object(object(object(planProperties.steps).items).properties).generation,
  ).properties;
  for (const properties of [textProperties, object(generationProperties)])
    for (const key of ['t_pose', 'texture_alignment']) {
      assert.ok(properties[key]);
      assert.equal(Object.hasOwn(object(properties[key]), 'default'), false);
    }
  for (const model of ['P1', 'P2', 'H2.5', 'H3.0', 'H3.1', 'H3.5']) {
    const args = parsed(textTool, { prompt: 'cube', model, texture: false });
    assert.equal(Object.hasOwn(args, 't_pose'), false);
    assert.equal(Object.hasOwn(args, 'texture_alignment'), false);
    const plan = fullToolPlan(textTool, args);
    assert.equal(plan.steps[0]!.parameters.t_pose, undefined);
    assert.equal(plan.steps[0]!.parameters.texture_alignment, 'original_image');
    assert.deepEqual(plan, fullToolPlan(textTool, { prompt: 'cube', model, texture: false }));
  }
  for (const variant of variants.slice(1)) {
    const properties = object(metadata.find((tool) => tool.name === variant.name)!.inputSchema.properties);
    assert.equal(Object.hasOwn(properties, 't_pose'), false);
    assert.throws(() => parsed(variant.name, { ...variant.input, t_pose: true }));
  }
  for (const invalid of [{ t_pose: 'true' }, { t_pose: null }, { texture_alignment: 'align_image' }])
    assert.throws(() => parsed(textTool, { prompt: 'cube', ...invalid }));
});

async function nativeRequests(plan: ReturnType<typeof fullToolPlan>) {
  const project = '11111111-1111-4111-8111-111111111111';
  const operator = '22222222-2222-4222-8222-222222222222';
  const operations = new Operations(
    {
      request: async (method: string, route: string) => {
        assert.equal(method, 'GET');
        assert.equal(route, `/v2/studio/project/detail/v3/${project}`);
        return { is_owner: true, operator: { operator_id: operator, status: 'success', is_textured: true } };
      },
    } as unknown as StudioClient,
    [],
  );
  const requests = [];
  for (const step of plan.steps) {
    assert.ok(['model', 'texture'].includes(step.operation));
    const input =
      step.operation === 'model'
        ? step.parameters
        : { ...step.parameters, project_id: project, expected_operator_id: operator };
    requests.push(await operations.build({ operation: step.operation, input } as Job));
  }
  return requests;
}

test('text pose and alignment reach HD bodies and the separate P-series/explicit-texture stages', async () => {
  for (const model of ['H2.5', 'H3.0', 'H3.1', 'H3.5'])
    for (const t_pose of [false, true])
      for (const texture_alignment of ['original_image', 'geometry']) {
        const args = { prompt: 'a standing toy character', model, t_pose, texture_alignment, pbr: true };
        const original = structuredClone(args);
        const plan = planned(textTool, args);
        const requests = await nativeRequests(plan);
        assert.equal(requests.length, 1);
        assert.equal(requests[0]!.route, '/v2/studio/operation/text_to_model');
        assert.equal(requests[0]!.body.t_pose, t_pose);
        assert.equal(requests[0]!.body.texture_alignment, texture_alignment);
        assert.equal(requests[0]!.body.texture, true);
        assert.equal(requests[0]!.body.pbr, true);
        assert.deepEqual(args, original);
      }
  for (const selection of [
    { model: 'P1' },
    { model: 'P2' },
    { model: 'H3.1', texture_version: 'v3.5' },
    { model: 'H3.5', texture_version: 'v3.5' },
  ])
    for (const t_pose of [false, true])
      for (const texture_alignment of ['original_image', 'geometry']) {
        const plan = planned(textTool, {
          prompt: 'a standing toy character',
          ...selection,
          t_pose,
          texture_alignment,
          texture_seed: 17,
          pbr: true,
        });
        assert.deepEqual(
          plan.steps.map((step) => step.operation),
          ['model', 'texture', 'texture'],
        );
        assert.equal(plan.steps[0]!.parameters.texture, false);
        assert.equal(plan.steps[0]!.parameters.t_pose, t_pose);
        assert.equal(plan.steps[1]!.parameters.texture_alignment, texture_alignment);
        assert.equal(plan.steps[1]!.parameters.t_pose, undefined);
        assert.equal(plan.steps[2]!.parameters.t_pose, undefined);
        const requests = await nativeRequests(plan);
        assert.deepEqual(
          requests.map((request) => request.route),
          [
            '/v2/studio/operation/text_to_model',
            '/v2/studio/operation/texture_model',
            '/v2/studio/operation/pbr_generate',
          ],
        );
        assert.equal(requests[0]!.body.t_pose, t_pose);
        assert.equal(Object.hasOwn(requests[0]!.body, 'texture_alignment'), false);
        assert.equal(Object.hasOwn(requests[0]!.body, 'texture_seed'), false);
        assert.equal(requests[1]!.body.texture_alignment, texture_alignment);
        assert.equal(requests[1]!.body.texture_seed, 17);
        assert.equal(Object.hasOwn(requests[1]!.body, 't_pose'), false);
        for (const key of ['t_pose', 'texture_alignment', 'texture_seed'])
          assert.equal(Object.hasOwn(requests[2]!.body, key), false);
      }
  const withoutPbr = planned(textTool, {
    prompt: 'a standing toy character',
    model: 'P2',
    t_pose: true,
    texture_alignment: 'geometry',
    pbr: false,
  });
  assert.deepEqual(
    (await nativeRequests(withoutPbr)).map((request) => request.route),
    ['/v2/studio/operation/text_to_model', '/v2/studio/operation/texture_model'],
  );
});

test('texture-disabled and unsupported official options retain the existing planner policy', async () => {
  for (const model of ['P1', 'P2', 'H2.5', 'H3.0', 'H3.1', 'H3.5']) {
    const plan = planned(textTool, {
      prompt: 'a standing toy character',
      model,
      t_pose: true,
      texture: false,
      texture_alignment: 'geometry',
    });
    assert.equal(plan.steps.length, 1);
    assert.match(plan.warnings.join('\n'), /texture_alignment has no effect with texture=false/);
    const [request] = await nativeRequests(plan);
    assert.equal(request!.body.t_pose, true);
    assert.equal(Object.hasOwn(request!.body, 'texture_alignment'), false);
    for (const variant of variants) {
      const base = { ...variant.input, model, texture: false };
      const normal = planned(variant.name, { ...base, auto_size: false });
      assert.equal(Object.hasOwn(normal.steps[0]!.parameters, 'auto_size'), false);
      assert.match(normal.warnings.join('\n'), /auto_size/);
      if (model === 'H2.5') {
        const ignored = planned(variant.name, { ...base, auto_size: true });
        assert.equal(Object.hasOwn(ignored.steps[0]!.parameters, 'auto_size'), false);
        assert.match(ignored.warnings.join('\n'), /auto_size.*removed/);
      } else assert.throws(() => planned(variant.name, { ...base, auto_size: true }));
    }
  }
  for (const variant of variants.slice(1)) {
    const base = { ...variant.input, model: 'H3.1' };
    for (const input of [
      { orientation: 'default' },
      { orientation: 'align_image', texture: false },
      { orientation: 'align_image', generate_parts: true, pbr: true },
    ]) {
      const plan = planned(variant.name, { ...base, ...input });
      assert.equal(Object.hasOwn(plan.steps[0]!.parameters, 'orientation'), false);
      assert.match(plan.warnings.join('\n'), /orientation=/);
    }
    for (const input of [{ texture: true }, { texture: false, pbr: true }])
      assert.throws(() => planned(variant.name, { ...base, ...input, orientation: 'align_image' }));
  }
  for (const image_seed of [0, 1]) {
    assert.throws(() => planned(textTool, { prompt: 'cube', image_seed }));
    assert.throws(() => planned('ai_modeling_generate_image', { prompt: 'cube', image_seed }));
  }
  const conversion = { input: 'fixture.glb', format: 'GLTF', scale_factor: 2 };
  const plan = planned('ai_modeling_convert', { ...conversion, auto_size: false });
  assert.equal(Object.hasOwn(plan.steps.at(-1)!.parameters, 'auto_size'), false);
  assert.equal(
    object(plan.steps.find((step) => step.operation === 'project_edit')!.exportEdits).scale_factor,
    2,
  );
  assert.match(plan.warnings.join('\n'), /auto_size=false keeps the native Studio scale/);
  assert.throws(() => planned('ai_modeling_convert', { ...conversion, auto_size: true }));
});

test('real CLI bridge preserves text pose/alignment chains and rejects non-text advisory T-pose', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-modeling-text-pose-alignment-'));
  const trace = path.join(dir, 'trace.jsonl');
  await writeFile(trace, '');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_)/.test(entry[0]),
    ),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: dir,
    AI_MODELING_PROFILE: 'text-pose-alignment',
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
    for (const selection of [
      { model: 'H3.1' },
      { model: 'H3.5' },
      { model: 'P1' },
      { model: 'P2' },
      { model: 'H3.5', texture_version: 'v3.5' },
    ]) {
      const input = {
        prompt: 'a standing toy character',
        ...selection,
        t_pose: true,
        texture_alignment: 'geometry',
        pbr: true,
      };
      const expected = planned(textTool, input);
      const result = await bridge.call(textTool, { ...input, dry_run: true }, undefined, 'full');
      assert.equal(result.error, undefined);
      assert.equal(object(result.result).valid, true);
      assert.deepEqual(object(result.result).steps, JSON.parse(JSON.stringify(expected.steps)));
      const advisory = await bridge.call(
        'ai_modeling_plan',
        {
          goal: 'prepare a textured character',
          steps: [{ tool: textTool, purpose: 'generate', generation: input }],
        },
        undefined,
        'full',
      );
      assert.equal(advisory.error, undefined);
      assert.deepEqual(
        object(object(array(object(advisory.result).steps)[0]).plan).steps,
        JSON.parse(JSON.stringify(expected.steps)),
      );
      // Build the actual production REST bodies from the CLI-returned steps, with fixture source identities.
      const requests = await nativeRequests({
        ...expected,
        steps: object(result.result).steps as typeof expected.steps,
      });
      assert.equal(requests[0]!.body.t_pose, true);
      assert.equal(requests[expected.steps.length === 1 ? 0 : 1]!.body.texture_alignment, 'geometry');
    }
    for (const variant of variants.slice(1)) {
      const rejected = await bridge.call(
        'ai_modeling_plan',
        {
          goal: 'reject a text-only option on an image input',
          steps: [{ tool: variant.name, purpose: 'generate', generation: { model: 'H3.1', t_pose: true } }],
        },
        undefined,
        'full',
      );
      assert.ok(rejected.error);
      assert.match(JSON.stringify(rejected.error), /t_pose is available in text mode only/);
    }
    const records = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => object(JSON.parse(line)));
    assert.equal(records.filter((entry) => entry.kind === 'cli-process').length, 12);
    assert.ok(
      records.every((entry) => entry.kind !== 'ensure-login' && !String(entry.kind).startsWith('business-')),
      JSON.stringify(records),
    );
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
