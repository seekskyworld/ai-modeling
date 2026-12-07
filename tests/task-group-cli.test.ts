/** Real CLI parsing and task refresh with isolated history and a synthetic Studio gateway. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { array, object, text } from '../studio/contracts/errors.ts';
import { fixture, quote } from './helpers.ts';

const execute = promisify(execFile);
const main = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

async function cliFixture() {
  const f = await fixture();
  const trace = path.join(f.dir, 'cli-trace.jsonl');
  const hook = path.join(f.dir, 'task-group-hook.mjs');
  await writeFile(trace, '');
  const application = new URL('../cli/core/application.ts', import.meta.url).href;
  const helpers = new URL('./helpers.ts', import.meta.url).href;
  const source = `
    import { appendFileSync } from 'node:fs';
    import { fixture } from ${JSON.stringify(helpers)};
    const record = value => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(value) + '\\n');
    export async function createApplication() {
      record({kind:'application'});
      const f = await fixture(${JSON.stringify(f.dir)});
      f.gateway.submit = async () => { throw Error('Task history must never submit a generation.'); };
      f.gateway.status = async job => {
        record({kind:'refresh',job_id:job.job_id});
        return {state:'succeeded',progress:100,artifacts:[{artifact_id:'image-0',kind:'image',format:'image',index:0}]};
      };
      return {service:f.service,studio:{},close:()=>f.jobs.close()};
    }
  `;
  await writeFile(
    hook,
    `import { registerHooks } from 'node:module';
      registerHooks({load(url,context,next){
        if(url===${JSON.stringify(application)}) return {format:'module',shortCircuit:true,source:${JSON.stringify(source)}};
        return next(url,context);
      }});`,
  );
  return {
    ...f,
    async run(args: string[]) {
      const command = [process.execPath, ['--import', hook, main, ...args, '--json']] as const;
      const options = {
        env: { ...process.env, AI_MODELING_DATA_DIR: f.dir, AI_MODELING_PROFILE: 'task-groups-fixture' },
        timeout: 30000,
      };
      try {
        const result = await execute(command[0], command[1], options);
        return { code: 0, result: object(JSON.parse(result.stdout)) };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        assert.equal(typeof failure.code, 'number', `CLI failed unexpectedly: ${String(error)}`);
        assert.ok(failure.stdout, failure.stderr);
        return { code: failure.code, result: object(JSON.parse(failure.stdout)) };
      }
    },
    async calls() {
      return (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => object(JSON.parse(line)));
    },
    async close() {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    },
  };
}

test('task list keeps the default ten-task response and refreshes the selected original tasks', async () => {
  const f = await cliFixture();
  try {
    const jobs = Array.from({ length: 12 }, (_, index) => {
      const job = f.jobs.prepare('test-account', `task-list-${index}`, 'image', { prompt: 'fixture' }, quote);
      return f.jobs.update(job.job_id, 'submitted', { remote_ids: { asset_id: `image-${index}` } });
    });
    const foreign = f.jobs.prepare('other-account', 'foreign-task', 'image', { prompt: 'foreign' }, quote);
    const result = await f.run(['task', 'list']);
    assert.equal(result.code, 0, JSON.stringify(result.result));
    const tasks = array(result.result.tasks).map(object);
    assert.deepEqual(
      tasks.map((task) => task.task_id),
      jobs
        .slice(2)
        .reverse()
        .map((job) => job.job_id),
    );
    assert.ok(tasks.every((task) => task.status === 'success' && task.type === 'text_to_image'));
    assert.ok(tasks.every((task) => task.character_group === null));
    assert.deepEqual(result.result.missed, []);
    assert.equal(result.result.jobs, undefined);
    assert.equal(result.result.local_only, undefined);
    assert.equal(result.result.next_offset, 10);
    const refreshed = (await f.calls()).filter((call) => call.kind === 'refresh').map((call) => call.job_id);
    assert.deepEqual(
      refreshed.sort(),
      jobs
        .slice(2)
        .map((job) => job.job_id)
        .sort(),
    );
    assert.ok(jobs.slice(2).every((job) => f.jobs.get(job.job_id).state === 'succeeded'));

    const explicit = await f.run(['task', 'list', jobs[0]!.job_id, 'missing-task', foreign.job_id]);
    assert.equal(explicit.code, 0);
    assert.deepEqual(
      array(explicit.result.tasks).map((task) => object(task).task_id),
      [jobs[0]!.job_id],
    );
    assert.deepEqual(explicit.result.missed, ['missing-task']);
    assert.equal(object(object(array(explicit.result.errors)[0]).error).code, 'ACCOUNT_MISMATCH');
  } finally {
    await f.close();
  }
});

test('task CLI groups filter before pagination and retain labels after remote refresh', async () => {
  const f = await cliFixture();
  try {
    const jobs = Array.from({ length: 3 }, (_, index) => {
      const job = f.jobs.prepare(
        'test-account',
        `group-task-${index}`,
        'image',
        { prompt: 'fixture' },
        quote,
      );
      return f.jobs.update(job.job_id, 'submitted', { remote_ids: { asset_id: `group-image-${index}` } });
    });
    const alias = f.jobs.assignName('test-account', 'hero-one', jobs[0]!.job_id);
    const assigned = await f.run(['task', 'group-set', `@${alias}`, 'Hero Character']);
    assert.equal(assigned.code, 0, JSON.stringify(assigned.result));
    const groupId = text(object(assigned.result.character_group).id);
    assert.ok(groupId);
    assert.equal((await f.run(['task', 'group-set', jobs[2]!.job_id, 'Hero Character'])).code, 0);
    const groups = await f.run(['task', 'groups', '--status', 'submitted', '--limit', '1', '--offset', '0']);
    assert.equal(groups.code, 0, JSON.stringify(groups.result));
    assert.equal(groups.result.total, 2);
    assert.equal(groups.result.next_offset, 1);
    assert.equal(array(groups.result.groups).length, 1);

    const filtered = await f.run([
      'task',
      'list',
      '--character-group-id',
      groupId,
      '--kind',
      'text_to_image',
      '--status',
      'submitted',
      '--offset',
      '1',
      '--limit',
      '1',
    ]);
    assert.equal(filtered.code, 0, JSON.stringify(filtered.result));
    const tasks = array(filtered.result.tasks).map(object);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.task_id, jobs[0]!.job_id);
    assert.equal(tasks[0]!.status, 'success');
    assert.equal(object(tasks[0]!.character_group).id, groupId);
    assert.deepEqual(filtered.result.missed, []);
    assert.equal(filtered.result.total, 2);
    assert.equal(filtered.result.offset, 1);
    assert.equal(filtered.result.next_offset, null);
    assert.deepEqual(
      (await f.calls()).filter((call) => call.kind === 'refresh').map((call) => call.job_id),
      [jobs[0]!.job_id],
    );

    const removed = await f.run(['task', 'group-set', jobs[0]!.job_id, '--ungroup']);
    assert.equal(removed.code, 0);
    assert.equal(removed.result.character_group, null);
    assert.equal(f.jobs.get(jobs[0]!.job_id).input_hash, jobs[0]!.input_hash);
    const ungrouped = await f.run(['task', 'list', '--character-group-id', 'ungrouped', '--kind', 'image']);
    assert.equal(ungrouped.code, 0);
    assert.deepEqual(
      array(ungrouped.result.tasks)
        .map((task) => object(task).task_id)
        .sort(),
      [jobs[0]!.job_id, jobs[1]!.job_id].sort(),
    );
  } finally {
    await f.close();
  }
});

test('invalid task history and group arguments reject before application or authentication access', async () => {
  const f = await cliFixture();
  try {
    for (const args of [
      ['task', 'list', '--limit', '0'],
      ['task', 'list', '--limit', 'NaN'],
      ['task', 'list', '--offset', '-1'],
      ['task', 'list', '--character-group-id', 'invalid-group'],
      ['task', 'list', 'task-id', '--kind', 'image'],
      ['task', 'list', 'task-id', '--offset', '1'],
      ['task', 'groups', '--limit', '0'],
      ['task', 'groups', '--offset', '0.5'],
      ['task', 'groups', '--status', ''],
      ['task', 'group-set', 'task-id'],
      ['task', 'group-set', '', 'Hero'],
      ['task', 'group-set', 'not/a/task', 'Hero'],
      ['task', 'group-set', 'task-id', '   '],
      ['task', 'group-set', 'task-id', 'x'.repeat(81)],
      ['task', 'group-set', 'task-id', 'Hero', '--ungroup'],
    ]) {
      const result = await f.run(args);
      assert.equal(result.code, 2, JSON.stringify({ args, result }));
      assert.equal(result.result.code, 'INVALID_INPUT', JSON.stringify({ args, result }));
    }
    assert.deepEqual(await f.calls(), []);
  } finally {
    await f.close();
  }
});
