/** Tightened image options must not create a second task when replaying an old normalized request. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { generationPlan, type Flags } from '../cli/compat/planning.ts';
import { dryRunPlan } from '../cli/compat/run-plan.ts';
import { executePlan, type Application } from '../cli/compat/runtime.ts';
import { CliBridge } from '../mcp/cli-bridge.ts';
import { object } from '../studio/contracts/errors.ts';
import type { JobState } from '../studio/contracts/types.ts';
import { fixture, quote } from './helpers.ts';

const cases: { name: string; old: Flags; canonical: Flags }[] = [
  {
    name: 'ratio',
    old: { model: 'banana', param: { scale: '1:1', aspect_ratio: '16:9' } },
    canonical: { model: 'banana', param: { scale: '16:9' } },
  },
  {
    name: 'template',
    old: { model: 'banana', param: { template_name: 't_pose', template: 'figure' } },
    canonical: { model: 'banana', param: { template_name: 'figure' } },
  },
  { name: 'edit-base', old: { editBase: true }, canonical: {} },
  {
    name: 'combined',
    old: {
      model: 'banana',
      editBase: true,
      param: { scale: '1:1', aspect_ratio: '16:9', template_name: 't_pose', template: 'figure' },
    },
    canonical: { model: 'banana', param: { scale: '16:9', template_name: 'figure' } },
  },
];
const execution = (requestId: string) => ({ requestId, wait: false, download: false });
const plan = (flags: Flags, requestId?: string) =>
  generationPlan('text-to-image', ['cube'], { ...flags, ...(requestId ? { requestId } : {}) });
const appFor = (f: Awaited<ReturnType<typeof fixture>>) =>
  ({ service: f.service, studio: {}, close: () => {} }) as Application;
function blockSubmission(f: Awaited<ReturnType<typeof fixture>>): void {
  f.service.submit = async () => assert.fail('Recovery must never enter the normal submit path.');
  f.service.pricing.quote = async () => assert.fail('Recovery must not obtain a fresh quote.');
  f.gateway.account = async () => assert.fail('Recovery must not check a new budget.');
  f.gateway.submit = async () => assert.fail('Recovery must not submit a business request.');
}

test('all newly rejected historical image controls recover submitted and terminal receipts unchanged', async () => {
  const states: JobState[] = ['submitted', 'submitting', 'running', 'succeeded', 'failed', 'outcome_unknown'];
  for (const item of cases)
    for (const state of states) {
      const f = await fixture();
      const app = appFor(f);
      const request = `old-${item.name}-${state}`;
      try {
        const first = await executePlan(app, plan(item.canonical), execution(request));
        const saved = f.jobs.update(String(first.task_id), state);
        blockSubmission(f);
        const candidate = plan(item.old, request);
        const result = await executePlan(app, candidate, execution(request));
        assert.equal(result.task_id, saved.job_id);
        assert.deepEqual(f.jobs.get(saved.job_id).input, saved.input);
        assert.deepEqual(f.jobs.get(saved.job_id).remote_ids, saved.remote_ids);
        assert.equal(f.jobs.get(saved.job_id).state, state);
        assert.equal(f.jobs.list('test-account', 10).length, 1);
        assert.equal(f.gateway.posts, 1);
      } finally {
        f.jobs.close();
        await rm(f.dir, { recursive: true, force: true });
      }
    }
});

test('new, prepared, dry-run and additional-step requests cannot use historical image recovery', async () => {
  for (const item of cases) {
    const f = await fixture();
    const app = appFor(f);
    const request = `reject-${item.name}`;
    blockSubmission(f);
    try {
      assert.throws(() => plan(item.old), { code: 'INVALID_INPUT' });
      assert.throws(() => plan({ ...item.old, dryRun: true }, request), { code: 'INVALID_INPUT' });
      const candidate = plan(item.old, request);
      await assert.rejects(dryRunPlan(candidate, execution(request)), { code: 'INVALID_INPUT' });
      await assert.rejects(executePlan(app, candidate, execution(request)), { code: 'INVALID_INPUT' });
      assert.equal(f.jobs.list('test-account', 10).length, 0);
      const saved = f.jobs.prepare(
        'test-account',
        `${request}-0`,
        'image',
        plan(item.canonical).steps[0]!.parameters,
        quote,
      );
      await assert.rejects(executePlan(app, candidate, execution(request)), { code: 'INVALID_INPUT' });
      assert.equal(f.jobs.get(saved.job_id).state, 'prepared');
      f.jobs.update(saved.job_id, 'submitted', { remote_ids: { asset_id: 'original' } });
      await assert.rejects(
        executePlan(
          app,
          { ...candidate, steps: [...candidate.steps, ...plan({}).steps] },
          execution(request),
        ),
        { code: 'INVALID_INPUT' },
      );
      await assert.rejects(executePlan(app, candidate, execution(request + '-different')), {
        code: 'INVALID_INPUT',
      });
      assert.equal(f.gateway.posts, 0);
      assert.throws(() =>
        plan({ ...item.old, param: { ...object(item.old.param), image_option_recovery: true } }, request),
      );
    } finally {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  }
});

test('historical image recovery still rejects changed normalized input and delivery intent', async () => {
  const f = await fixture();
  const app = appFor(f);
  const request = 'frozen-image';
  try {
    const first = await executePlan(app, plan(cases[0]!.canonical), execution(request));
    blockSubmission(f);
    for (const changed of [
      { amount: 2 },
      { prompt: 'a different subject' },
      { size: '1344x768' },
      { output_format: 'jpeg' },
    ]) {
      const candidate = plan(
        { ...cases[0]!.old, param: { ...object(cases[0]!.old.param), ...changed } },
        request,
      );
      await assert.rejects(executePlan(app, candidate, execution(request)), { code: 'IDEMPOTENCY_CONFLICT' });
    }
    assert.equal(f.jobs.list('test-account', 10).length, 1);
    assert.equal(f.jobs.get(String(first.task_id)).state, 'submitted');
    assert.equal(f.gateway.posts, 1);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('image recovery rechecks deletion, prepared state, replacement and account changes across input preparation', async () => {
  for (const change of ['delete', 'prepared', 'replace', 'account'] as const) {
    const f = await fixture();
    const app = appFor(f);
    const request = `race-${change}`;
    try {
      const first = await executePlan(app, plan(cases[0]!.canonical), execution(request));
      const saved = f.jobs.get(String(first.task_id));
      blockSubmission(f);
      const prepare = f.service['prepareInputs'].bind(f.service);
      f.service['prepareInputs'] = async (operation, parameters) => {
        const input = await prepare(operation, parameters);
        if (change === 'account')
          f.service.credentials.save({ ...f.service.credentials.load()!, accountRef: 'other-account' });
        else if (change === 'prepared') f.jobs.update(saved.job_id, 'prepared');
        else {
          const db = new DatabaseSync(path.join(f.dir, 'jobs.sqlite'));
          try {
            // Simulate removal by another process, including a formerly linked historical row.
            db.exec('PRAGMA foreign_keys=OFF');
            db.prepare('DELETE FROM jobs WHERE job_id=?').run(saved.job_id);
          } finally {
            db.close();
          }
          if (change === 'replace') {
            const replacement = f.jobs.prepare('test-account', saved.request_id, 'image', saved.input, quote);
            f.jobs.update(replacement.job_id, 'submitted');
          }
        }
        return input;
      };
      await assert.rejects(executePlan(app, plan(cases[0]!.old, request), execution(request)), {
        code:
          change === 'account'
            ? 'ACCOUNT_MISMATCH'
            : change === 'replace'
              ? 'IDEMPOTENCY_CONFLICT'
              : 'INVALID_INPUT',
      });
      assert.equal(f.gateway.posts, 1);
    } finally {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  }
});

test('mixed image references and local bytes retain their original identity during legacy recovery', async () => {
  const f = await fixture();
  const app = appFor(f);
  const image = path.join(f.dir, 'reference.png');
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#33aa99' } })
    .png()
    .toBuffer();
  await writeFile(image, bytes);
  const request = 'mixed-recovery';
  try {
    const source = f.jobs.prepare('test-account', 'source', 'image', plan({}).steps[0]!.parameters, quote);
    f.jobs.update(source.job_id, 'succeeded', { remote_ids: { asset_id: 'original-image-asset' } });
    f.jobs.assignName('test-account', 'source', source.job_id);
    const canonical = generationPlan('image-to-image', ['@source', image], {
      ...cases[0]!.canonical,
      editBase: true,
      prompt: 'preserve the subject',
    });
    const first = await f.service.submit(
      'image',
      `${request}-0`,
      {
        ...canonical.steps[0]!.parameters,
        image_asset: { asset_id: 'original-image-asset', output_index: 0 },
      },
      10,
    );
    const saved = f.jobs.get(String(first.job_id));
    blockSubmission(f);
    const candidate = generationPlan('image-to-image', ['@source', image], {
      ...cases[0]!.old,
      editBase: true,
      prompt: 'preserve the subject',
      requestId: request,
    });
    const recovered = await executePlan(app, candidate, execution(request));
    assert.equal(recovered.task_id, saved.job_id);
    assert.deepEqual(f.jobs.get(saved.job_id).input, saved.input);
    f.jobs.update(source.job_id, 'succeeded', { remote_ids: { asset_id: 'changed-image-asset' } });
    await assert.rejects(executePlan(app, candidate, execution(request)), { code: 'IDEMPOTENCY_CONFLICT' });
    f.jobs.update(source.job_id, 'succeeded', { remote_ids: { asset_id: 'original-image-asset' } });
    const changed = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000000' } })
      .png()
      .toBuffer();
    await writeFile(image, changed);
    await assert.rejects(executePlan(app, candidate, execution(request)), { code: 'IDEMPOTENCY_CONFLICT' });
    await rm(image);
    await assert.rejects(executePlan(app, candidate, execution(request)));
    assert.equal(f.gateway.posts, 1);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('waiting and downloading after recovery use only the original image task', async () => {
  const f = await fixture();
  const app = appFor(f);
  const request = 'wait-and-download';
  try {
    const first = await executePlan(app, plan(cases[0]!.canonical), execution(request));
    blockSubmission(f);
    const reads: string[] = [];
    const status = f.gateway.status.bind(f.gateway);
    f.gateway.status = async (job) => {
      reads.push(job.job_id);
      return await status(job);
    };
    const downloads: string[] = [];
    f.service.download = async (jobId, artifactId, destination) => {
      downloads.push(jobId);
      return { artifact_id: artifactId, kind: 'image', format: 'png', index: 0, local_path: destination };
    };
    const result = await executePlan(app, plan(cases[0]!.old, request), {
      requestId: request,
      wait: true,
      download: true,
      out: path.join(f.dir, 'delivery'),
    });
    assert.equal(result.task_id, first.task_id);
    assert.equal(result.status, 'success');
    assert.equal(result.download_error, undefined);
    assert.deepEqual(reads, [first.task_id]);
    assert.deepEqual(downloads, [first.task_id]);
    assert.equal(f.jobs.get(String(first.task_id)).request_id, `${request}-0`);
    assert.equal(f.jobs.list('test-account', 10).length, 1);
    assert.equal(f.gateway.posts, 1);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('the original CLI command and full MCP bridge recover the same saved image without business calls', async () => {
  const f = await fixture();
  const request = 'cli-legacy-ratio';
  const trace = path.join(f.dir, 'trace.jsonl');
  const run = promisify(execFile);
  await writeFile(trace, '');
  await writeFile(path.join(f.dir, 'login-complete'), 'synthetic login');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_|LIVE27_)/.test(entry[0]),
    ),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: f.dir,
    AI_MODELING_PROFILE: 'image-option-recovery',
    LIVE27_TRACE: trace,
    LIVE27_CASE: 'resume',
  });
  const args = [
    '--import',
    fileURLToPath(new URL('./live27-auth-cli-hook.ts', import.meta.url)),
    fileURLToPath(new URL('../cli/main.ts', import.meta.url)),
  ];
  const bridge = new CliBridge({ command: process.execPath, args, env });
  try {
    const first = await executePlan(appFor(f), plan(cases[0]!.canonical), execution(request));
    f.jobs.update(String(first.task_id), 'outcome_unknown');
    // outcome_unknown intentionally exits 6 while retaining its original receipt.
    let stdout = '';
    try {
      const result = await run(
        process.execPath,
        [
          ...args,
          'generate',
          'text-to-image',
          'cube',
          '--model',
          'banana',
          '-p',
          'scale=1:1',
          '-p',
          'aspect_ratio=16:9',
          '--request-id',
          request,
          '--no-wait',
          '--no-download',
        ],
        { env },
      );
      stdout = result.stdout;
    } catch (error) {
      assert.equal((error as { code?: number }).code, 6);
      stdout = String((error as { stdout?: string }).stdout);
    }
    assert.equal(object(JSON.parse(stdout)).task_id, first.task_id);
    const response = await bridge.call(
      'ai_modeling_generate_image',
      { prompt: 'cube', model: 'banana', scale: '1:1', aspect_ratio: '16:9', request_id: request },
      undefined,
      'full',
    );
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(object(response.result).task_id, first.task_id);
    assert.equal(f.jobs.list('test-account', 10).length, 1);
    const records = (await readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => object(JSON.parse(line)));
    assert.equal(records.filter((record) => record.kind === 'cli-process').length, 2);
    assert.equal(
      records.some((record) => /^business-|ensure-login/.test(String(record.kind))),
      false,
    );
  } finally {
    bridge.close();
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
