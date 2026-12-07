/** H3.5 entry contracts use the shared planner and frozen task identity; no live Studio requests. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { toolMetadata, toolRegistry, callTool, type StudioReads } from '../cli/commands.ts';
import { generation, generationPlan, makePlan } from '../cli/compat/planning.ts';
import { fullToolPlan } from '../cli/compat/full-tools.ts';
import { listModels } from '../cli/compat/catalog.ts';
import { executePlan, type Application } from '../cli/compat/runtime.ts';
import { freezeGenerationLayout } from '../cli/compat/p-series-generation.ts';
import { redoPlan } from '../cli/compat/redo.ts';
import { object, text, TripoError } from '../studio/contracts/errors.ts';
import type { Job } from '../studio/contracts/types.ts';
import { fixture } from './helpers.ts';

const model = 'v3.5-20261108';
const execute = promisify(execFile);
const main = fileURLToPath(new URL('../cli/main.ts', import.meta.url));
const screenshot = {
  geometry_quality: 'detailed',
  face_limit: 5000000,
  texture: true,
  texture_quality: 'extreme',
  pbr: true,
  delight: true,
  visibility: 'shareable',
};
const variants = [
  {
    cli: 'text-to-model',
    tool: 'ai_modeling_text_to_3d',
    inputs: ['a wooden fox'],
    args: { prompt: 'a wooden fox' },
  },
  {
    cli: 'image-to-model',
    tool: 'ai_modeling_image_to_3d',
    inputs: ['@picture'],
    args: { input: '@picture' },
  },
  {
    cli: 'multiview-to-model',
    tool: 'ai_modeling_multiview_to_3d',
    inputs: ['front.png', 'back.png'],
    args: { front: 'front.png', back: 'back.png' },
  },
];
const fullMetadata = toolMetadata('full');
function fullSchema(name: string) {
  const definition = fullMetadata.find((entry) => entry.name === name);
  assert.ok(definition);
  return z.fromJSONSchema(definition.inputSchema);
}

test('H3.5 aliases reach all ordinary generation plans without changing the P2 default', () => {
  for (const variant of variants) {
    for (const alias of ['tripo-v3.5', 'v3.5', 'H3.5', 'TRIPO-V3.5', model]) {
      const plan = generationPlan(variant.cli, variant.inputs, { model: alias });
      assert.equal(plan.steps.length, 1);
      assert.equal(plan.steps[0]!.parameters.model_version, model);
      assert.equal(plan.steps[0]!.parameters.geometry_quality, 'standard');
      assert.equal(plan.steps[0]!.parameters.face_limit, 2000000);
      assert.equal(plan.steps[0]!.parameters.pbr, false);
      assert.equal(plan.generationLayout, undefined);
    }
    const defaultPlan = generationPlan(variant.cli, variant.inputs, {});
    assert.equal(defaultPlan.generationLayout!.original.parameters.model_version, 'Nexus-v2.0-20260801');
    assert.equal(defaultPlan.generationLayout!.original.parameters.face_limit, 8000);
    assert.equal(defaultPlan.generationLayout!.original.parameters.pbr, false);
    assert.equal(generation(variant.cli, variant.inputs, { model: 'H3.1' }).parameters.face_limit, 8000);
  }
  assert.equal(makePlan(['a wooden fox'], { model: 'H3.5' }).steps[0]!.parameters.model_version, model);
  const catalog = listModels().find((entry) => String(entry.capability).startsWith('3d-generation'))!;
  assert.equal(catalog.default, 'Nexus-v2.0-20260801');
  assert.ok((catalog.models as { id: string }[]).some((entry) => entry.id === model));
});

test('full MCP schemas and ordinary CLI preserve the H3.5 screenshot controls and Studio geometry alias', () => {
  for (const variant of variants) {
    for (const geometry_quality of ['detailed', 'original']) {
      const options = {
        ...screenshot,
        geometry_quality,
        face_limit: geometry_quality === 'detailed' ? 5000000 : 2000000,
      };
      const args = object(fullSchema(variant.tool).parse({ ...variant.args, ...options, model: 'H3.5' }));
      const viaFull = fullToolPlan(variant.tool, args);
      const viaCli = generationPlan(variant.cli, variant.inputs, { model: 'H3.5', param: options });
      assert.deepEqual(viaFull.steps, viaCli.steps);
      assert.equal(viaFull.steps.length, 1);
      assert.equal(viaFull.steps[0]!.parameters.texture_quality, 'ultra');
      assert.equal(viaFull.steps[0]!.parameters.visibility, 'shareable');
      assert.equal(viaFull.steps[0]!.parameters.pbr, true);
      assert.equal(viaFull.steps[0]!.parameters.delight, true);
      assert.equal(viaFull.steps[0]!.requireTextureModel, undefined);
    }
  }
});

test('full MCP advisory plan validates H3.5 original geometry and visibility without submitting', async () => {
  const f = await fixture();
  const studio: StudioReads = {
    assets: async () => ({ assets: [] }),
    client: {
      request: async () => {
        throw new Error('No request expected');
      },
    },
  };
  try {
    const result = await callTool(toolRegistry(f.service, studio, 'full'), 'ai_modeling_plan', {
      goal: 'Plan a dense fox model',
      steps: [
        {
          tool: 'ai_modeling_text_to_3d',
          purpose: 'Generate the fox',
          generation: {
            model: 'H3.5',
            prompt: 'a wooden fox',
            geometry_quality: 'original',
            visibility: 'shareable',
          },
        },
      ],
    });
    assert.notEqual(result.isError, true);
    const steps = object(result.structuredContent.result).steps as {
      plan: { steps: { parameters: Record<string, unknown> }[] };
    }[];
    assert.equal(steps[0]!.plan.steps[0]!.parameters.model_version, model);
    assert.equal(steps[0]!.plan.steps[0]!.parameters.face_limit, 2000000);
    assert.equal(f.gateway.posts, 0);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('H3.5 geometry modes retain dynamic face defaults and unsupported options fail without model fallback', () => {
  for (const [geometry_quality, face_limit] of [
    ['standard', 2000000],
    ['original', 2000000],
    ['detailed', 5000000],
  ] as const) {
    const step = generation('text-to-model', ['fox'], { model: 'H3.5', param: { geometry_quality } });
    assert.equal(step.parameters.geometry_quality, geometry_quality);
    assert.equal(step.parameters.face_limit, face_limit);
  }
  for (const param of [
    { face_limit: 19999 },
    { face_limit: 5000001 },
    { quad: true },
    { texture_quality: 'ultra' },
  ])
    assert.throws(() => generationPlan('text-to-model', ['fox'], { model: 'H3.5', param }));
  assert.throws(() =>
    generationPlan('text-to-model', ['fox'], { model: 'H3.1', param: { geometry_quality: 'original' } }),
  );
  assert.throws(() => generationPlan('text-to-model', ['fox'], { model: 'v3.5-20260815' }));
  assert.equal(
    generation('text-to-model', ['fox'], { model: 'H3.5', param: { face_limit: 20000 } }).parameters
      .face_limit,
    20000,
  );
});

test('H3.5 parts keep bare geometry linkage and an explicitly selected texture engine remains a separate chain', () => {
  const parts = generationPlan('text-to-model', ['fox'], {
    model: 'H3.5',
    param: { ...screenshot, face_limit: 20000, generate_parts: true, quad: true },
  });
  assert.equal(parts.steps.length, 1);
  assert.equal(parts.steps[0]!.parameters.texture, false);
  assert.equal(parts.steps[0]!.parameters.pbr, false);
  assert.equal(parts.steps[0]!.parameters.quad, false);
  const textured = generationPlan('text-to-model', ['fox'], {
    model: 'H3.5',
    param: { ...screenshot, texture_version: 'v3.5' },
  });
  assert.deepEqual(
    textured.steps.map((step) => step.operation),
    ['model', 'texture', 'texture'],
  );
  assert.equal(textured.steps[0]!.parameters.model_version, model);
  assert.equal(textured.steps[0]!.parameters.texture, false);
  assert.equal(textured.steps[1]!.requireTextureModel, 'v3.5-20260815');
  assert.equal(textured.steps[1]!.parameters.texture_quality, 'ultra');
});

test('real CLI and full-tool CLI calls dry-run the same H3.5 settings without authentication', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-h35-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    ...process.env,
    AI_MODELING_DATA_DIR: path.join(directory, 'data'),
    AI_MODELING_OUTPUT_DIR: path.join(directory, 'output'),
  };
  const cli = await execute(
    process.execPath,
    [
      main,
      'generate',
      'text-to-model',
      'a wooden fox',
      '--model',
      'H3.5',
      ...Object.entries(screenshot).flatMap(([key, value]) => ['-p', `${key}=${value}`]),
      '--dry-run',
      '--json',
    ],
    { env, timeout: 30000 },
  );
  const full = await execute(
    process.execPath,
    [
      main,
      'call',
      'ai_modeling_text_to_3d',
      '--toolset',
      'full',
      '--input',
      JSON.stringify({ prompt: 'a wooden fox', model: 'H3.5', ...screenshot, dry_run: true }),
    ],
    { env, timeout: 30000 },
  );
  assert.equal(cli.stdout.trim().split('\n').length, 1);
  const cliResult = JSON.parse(cli.stdout);
  const fullResult = JSON.parse(full.stdout).result;
  assert.equal(cliResult.valid, true);
  assert.equal(fullResult.valid, true);
  assert.deepEqual(cliResult.steps, fullResult.steps);
  assert.equal(cliResult.steps[0].parameters.model_version, model);
  assert.equal(cliResult.steps[0].parameters.face_limit, 5000000);
});

test('H3.5 submitted and unknown requests resume with frozen defaults and reject changed geometry', async () => {
  for (const unknown of [false, true]) {
    const f = await fixture();
    let submissions = 0;
    f.gateway.submit = async () => {
      submissions++;
      if (unknown) throw new TripoError('NETWORK_ERROR', 'Synthetic missing receipt', 'unknown');
      return { remote_ids: { project_id: 'synthetic-project', operator_id: 'synthetic-operator' } };
    };
    const app = { service: f.service } as Application;
    const flags = { requestId: `h35-${unknown ? 'unknown' : 'submitted'}`, wait: false, download: false };
    const plan = generationPlan('text-to-model', ['fox'], { model: 'H3.5' });
    try {
      const first = await executePlan(app, plan, flags);
      const job = f.jobs.get(text(first.task_id));
      assert.equal(job.input.model_version, model);
      assert.equal(job.input.face_limit, 2000000);
      f.service.pricing.quote = async () => {
        throw new Error('No second quote expected');
      };
      const resumed = await executePlan(app, generationPlan('text-to-model', ['fox'], { model }), flags);
      assert.equal(resumed.task_id, first.task_id);
      if (unknown) assert.equal(resumed.status, 'outcome_unknown');
      assert.equal(submissions, 1);
      await assert.rejects(
        executePlan(
          app,
          generationPlan('text-to-model', ['fox'], {
            model: 'H3.5',
            param: { geometry_quality: 'detailed' },
          }),
          flags,
        ),
        { code: 'IDEMPOTENCY_CONFLICT' },
      );
      assert.equal(submissions, 1);
      if (!unknown) {
        const saved = { ...job, state: 'succeeded' } as Job;
        assert.deepEqual(redoPlan(saved, 0).steps[0]!.parameters, { ...job.input, model_seed: 0 });
      }
    } finally {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  }
});

test('adding H3.5 cannot replace a frozen P2 layout or a submitted H3.1 request', async () => {
  const f = await fixture();
  const app = { service: f.service } as Application;
  try {
    const p2 = generationPlan('text-to-model', ['fox'], { param: { texture: false } });
    freezeGenerationLayout(app, p2, 'old-p2');
    assert.throws(
      () =>
        freezeGenerationLayout(app, generationPlan('text-to-model', ['fox'], { model: 'H3.5' }), 'old-p2'),
      { code: 'IDEMPOTENCY_CONFLICT' },
    );
    const old = generationPlan('text-to-model', ['fox'], { model: 'H3.1' });
    const flags = { requestId: 'old-h31', wait: false, download: false };
    const first = await executePlan(app, old, flags);
    const resumed = await executePlan(app, old, flags);
    assert.equal(resumed.task_id, first.task_id);
    assert.equal(f.gateway.posts, 1);
    await assert.rejects(
      executePlan(app, generationPlan('text-to-model', ['fox'], { model: 'H3.5' }), flags),
      { code: 'IDEMPOTENCY_CONFLICT' },
    );
    assert.equal(f.gateway.posts, 1);
    assert.equal(f.jobs.get(text(first.task_id)).input.face_limit, 8000);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
