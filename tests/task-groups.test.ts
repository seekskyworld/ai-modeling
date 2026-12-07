import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { callTool, toolRegistry } from '../cli/commands.ts';
import { taskGroupTools, listTaskJobs, listTaskGroups, setTaskCharacter } from '../cli/core/task-groups.ts';
import { fixture, quote } from './helpers.ts';

function resultValue(value: { structuredContent: Record<string, unknown> }): Record<string, unknown> {
  return value.structuredContent.result as Record<string, unknown>;
}

test('task character groups are local, account-scoped and filterable', async () => {
  const f = await fixture();
  try {
    const first = f.jobs.prepare('test-account', 'request-group-a', 'image', { prompt: 'hero' }, quote);
    const second = f.jobs.prepare(
      'test-account',
      'request-group-b',
      'model',
      { prompt: 'hero model' },
      quote,
    );
    const third = f.jobs.prepare(
      'test-account',
      'request-group-c',
      'texture',
      { prompt: 'background' },
      quote,
    );
    const tools = taskGroupTools(f.service);

    const assigned = resultValue(
      await callTool(tools, 'ai_modeling_task_character_set', {
        task_id: first.job_id,
        character_name: '  Hero   Character ',
      }),
    );
    const group = assigned.character_group as Record<string, unknown>;
    assert.match(String(group.id), /^char_[a-f0-9]{24}$/);
    assert.equal(group.name, 'Hero Character');
    assert.equal(assigned.input_hash_unchanged, true);

    await callTool(tools, 'ai_modeling_task_character_set', {
      task_id: second.job_id,
      character_name: 'Hero Character',
    });
    const groups = resultValue(await callTool(tools, 'ai_modeling_task_group_list', {}));
    assert.equal(groups.total, 2); // Hero Character + the remaining ungrouped task.
    const hero = (groups.groups as Record<string, unknown>[]).find((item) => item.name === 'Hero Character');
    assert.deepEqual(hero, {
      id: group.id,
      name: 'Hero Character',
      total: 2,
      active: 0,
      statuses: { prepared: 2 },
      latest_at: second.created_at,
    });

    const filtered = await listTaskJobs(f.service, { character_group_id: group.id, limit: 10 });
    assert.deepEqual(
      (filtered.jobs as Record<string, unknown>[]).map((job) => job.job_id).sort(),
      [first.job_id, second.job_id].sort(),
    );
    assert.deepEqual(
      (filtered.jobs as Record<string, unknown>[]).map(
        (job) => (job.character_group as Record<string, unknown>).name,
      ),
      ['Hero Character', 'Hero Character'],
    );

    const removed = resultValue(
      await callTool(tools, 'ai_modeling_task_character_set', {
        task_id: first.job_id,
        character_name: null,
      }),
    );
    assert.equal(removed.character_group, null);
    const loose = await listTaskJobs(f.service, { character_group_id: 'ungrouped', limit: 10 });
    assert.deepEqual(
      (loose.jobs as Record<string, unknown>[]).map((job) => job.job_id).sort(),
      [first.job_id, third.job_id].sort(),
    );

    const direct = await listTaskJobs(f.service, { kind: 'model', limit: 10 });
    assert.deepEqual(
      (direct.jobs as Record<string, unknown>[]).map((job) => job.job_id),
      [second.job_id],
    );
  } finally {
    f.jobs.close();
  }
});

test('task character correction rejects another account before writing state', async () => {
  const f = await fixture();
  try {
    const job = f.jobs.prepare('other-account', 'request-other', 'image', { prompt: 'other' }, quote);
    const rejected = await callTool(taskGroupTools(f.service), 'ai_modeling_task_character_set', {
      task_id: job.job_id,
      character_name: 'Should fail',
    });
    assert.equal(rejected.isError, true);
    assert.equal((rejected.structuredContent.error as Record<string, unknown>).code, 'ACCOUNT_MISMATCH');
    const groups = resultValue(await callTool(taskGroupTools(f.service), 'ai_modeling_task_group_list', {}));
    assert.equal(groups.total, 0);
  } finally {
    f.jobs.close();
  }
});

test('plain task history keeps default pagination and does not create group state', async (t) => {
  const f = await fixture();
  try {
    const original = f.service.list.bind(f.service);
    const calls: number[][] = [];
    t.mock.method(f.service, 'list', (limit: number, offset: number) => {
      calls.push([limit, offset]);
      return original(limit, offset);
    });
    const tools = toolRegistry(f.service, () => {
      throw new Error('Local history must not resolve Studio.');
    });
    const result = await callTool(tools, 'ai_modeling_jobs_list', {});
    assert.equal(result.isError, undefined);
    assert.deepEqual(calls, [[20, 0]]);
    await listTaskJobs(f.service, { limit: 1, offset: 1_000_000 });
    assert.deepEqual(calls[1], [1, 1_000_000]);
    await assert.rejects(access(path.join(f.dir, 'task-groups')), { code: 'ENOENT' });
    assert.equal(f.gateway.posts, 0);
  } finally {
    f.jobs.close();
  }
});

test('grouped status filters and counts retain needs_attention output validation', async (t) => {
  const f = await fixture();
  try {
    const job = f.jobs.prepare('test-account', 'validation-needed', 'image', { prompt: 'hero' }, quote);
    f.jobs.update(job.job_id, 'succeeded');
    const original = f.service.summary.bind(f.service);
    t.mock.method(f.service, 'summary', (value: typeof job) => ({
      ...original(value),
      state: 'needs_attention',
      remote_state: 'succeeded',
    }));
    const pending = await listTaskJobs(f.service, { status: 'needs_attention' });
    assert.equal(pending.total, 1);
    assert.equal((await listTaskJobs(f.service, { status: 'succeeded' })).total, 0);
    const groups = await listTaskGroups(f.service, { statuses: ['needs_attention'] });
    assert.equal(groups.matched_tasks, 1);
    assert.deepEqual((groups.groups as Record<string, unknown>[])[0]!.statuses, { needs_attention: 1 });
    await assert.rejects(listTaskJobs(f.service, { status: 'failed', statuses: ['succeeded'] }));
  } finally {
    f.jobs.close();
  }
});

test('group history accepts exactly 5000 tasks without blocking ordinary larger-history pagination', async (t) => {
  const f = await fixture();
  try {
    const job = f.jobs.prepare('test-account', 'history-boundary', 'image', { prompt: 'hero' }, quote);
    let total = 5000;
    t.mock.method(f.jobs, 'list', (_account: string, limit = 20, offset = 0) =>
      Array.from({ length: Math.min(limit, Math.max(0, total - offset)) }, () => job),
    );
    assert.equal((await listTaskGroups(f.service, {})).scanned_tasks, 5000);
    total = 5001;
    await assert.rejects(listTaskGroups(f.service, {}), { code: 'TASK_HISTORY_TOO_LARGE' });
    const ordinary = await listTaskJobs(f.service, { limit: 1, offset: 5000 });
    assert.equal((ordinary.jobs as unknown[]).length, 1);
  } finally {
    f.jobs.close();
  }
});

test('concurrent first-use task labels preserve every assignment and all paid job bytes', async () => {
  const f = await fixture();
  try {
    const jobs = Array.from({ length: 5 }, (_, index) =>
      f.jobs.prepare('test-account', `concurrent-${index}`, 'image', { prompt: `hero ${index}` }, quote),
    );
    const results = await Promise.all(
      jobs.map((job) => setTaskCharacter(f.service, { task_id: job.job_id, character_name: 'Hero' })),
    );
    assert.equal(new Set(results.map((r) => (r.character_group as Record<string, unknown>).id)).size, 1);
    for (const job of jobs) assert.deepEqual(f.jobs.get(job.job_id), job);
    const saved = JSON.parse(await readFile(path.join(f.dir, 'task-groups/state.json'), 'utf8'));
    assert.equal(Object.keys(saved.accounts['test-account'].assignments).length, 5);
    assert.equal(f.gateway.posts, 0);
    const reopened = await fixture(f.dir);
    try {
      assert.equal((await listTaskGroups(reopened.service, {})).matched_tasks, 5);
    } finally {
      reopened.jobs.close();
    }
  } finally {
    f.jobs.close();
  }
});

test('account changes during asynchronous metadata access cannot return or save another account data', async (t) => {
  const f = await fixture();
  try {
    const job = f.jobs.prepare('test-account', 'account-switch', 'image', { prompt: 'hero' }, quote);
    let calls = 0;
    const account = t.mock.method(f.service, 'accountRef', () =>
      ++calls < 3 ? 'test-account' : 'another-account',
    );
    await assert.rejects(
      setTaskCharacter(f.service, { task_id: job.job_id, character_name: 'Do not save' }),
      { code: 'ACCOUNT_MISMATCH' },
    );
    await assert.rejects(access(path.join(f.dir, 'task-groups/state.json')), { code: 'ENOENT' });
    account.mock.restore();
    calls = 0;
    t.mock.method(f.service, 'accountRef', () => (++calls === 1 ? 'test-account' : 'another-account'));
    await assert.rejects(listTaskJobs(f.service, {}), { code: 'ACCOUNT_MISMATCH' });
  } finally {
    f.jobs.close();
  }
});

test('invalid group state is preserved and cannot be overwritten by a label correction', async () => {
  const f = await fixture();
  try {
    const job = f.jobs.prepare('test-account', 'corrupt-state', 'image', { prompt: 'hero' }, quote);
    const directory = path.join(f.dir, 'task-groups');
    await mkdir(directory);
    const file = path.join(directory, 'state.json');
    const original = JSON.stringify({
      version: 1,
      accounts: { 'test-account': { groups: null, assignments: [] } },
    });
    await writeFile(file, original);
    await assert.rejects(setTaskCharacter(f.service, { task_id: job.job_id, character_name: 'Hero' }), {
      code: 'LOCAL_STATE_INVALID',
    });
    assert.equal(await readFile(file, 'utf8'), original);
  } finally {
    f.jobs.close();
  }
});
