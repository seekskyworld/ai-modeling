/** Group persistence crosses the real MCP stdio and CLI subprocess boundaries with synthetic dependencies. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { array, object } from '../studio/contracts/errors.ts';
import { fixture, quote } from './helpers.ts';

const newTools = [
  'ai_modeling_asset_group_list',
  'ai_modeling_asset_group_assets',
  'ai_modeling_asset_group_create',
  'ai_modeling_asset_group_set',
  'ai_modeling_asset_group_rename',
  'ai_modeling_task_group_list',
  'ai_modeling_task_character_set',
];

async function context() {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-group-mcp-'));
  const trace = path.join(directory, 'trace.jsonl');
  const hook = path.join(directory, 'group-hook.mjs');
  const applicationUrl = new URL('../cli/core/application.ts', import.meta.url).href;
  // Reuse live27's private-JSON/network blockers and override only its test
  // application. Its old empty asset fixture lacks explicit pagination;
  // these complete synthetic pages exercise the current catalog contract.
  const application = `
import { appendFileSync } from 'node:fs';
import { fixture } from ${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)};
function record(kind, values = {}) {
  appendFileSync(process.env.LIVE27_TRACE, JSON.stringify({ kind, pid: process.pid, ...values }) + '\\n');
}
export async function createApplication() {
  record('group-application');
  const f = await fixture(process.env.AI_MODELING_DATA_DIR);
  const forbid = (operation) => async () => {
    record('upstream-operation', { operation });
    throw new Error('Unexpected upstream operation during group metadata test.');
  };
  f.gateway.account = forbid('account');
  f.gateway.submit = forbid('submit');
  f.gateway.status = forbid('status');
  f.gateway.artifactUrl = forbid('artifact-url');
  f.service.pricing.quote = forbid('quote');
  return {
    service: f.service,
    studio: {
      assets: async (kind, offset, limit) => {
        record('catalog-read', { kind_name: kind, offset, limit });
        return { assets: [], total: 0, next_offset: null };
      },
      client: { request: forbid('studio-request') },
    },
    close: () => f.jobs.close(),
  };
}
`;
  await writeFile(trace, '');
  await writeFile(
    hook,
    `import ${JSON.stringify(new URL('./live27-auth-cli-hook.ts', import.meta.url).href)};
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, next) {
    if (url === ${JSON.stringify(applicationUrl)})
      return { format: 'module', shortCircuit: true, source: ${JSON.stringify(application)} };
    return next(url, context);
  },
});
`,
  );
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  Object.assign(env, {
    AI_MODELING_DATA_DIR: directory,
    AI_MODELING_OUTPUT_DIR: path.join(directory, 'output'),
    AI_MODELING_INPUT_ROOTS: directory,
    AI_MODELING_PROFILE: 'group-mcp-isolated',
    LIVE27_TRACE: trace,
    LIVE27_CASE: '',
    // The production server's CliBridge inherits this hook as well as the
    // runner's isolation hook, so every business call is a fresh real CLI.
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(hook).href}`.trim(),
  });
  const client = new Client({ name: 'group-mcp-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../mcp/main.ts', import.meta.url)), '--toolset', 'studio'],
    env,
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await transport.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    client,
    records: async () =>
      (await readFile(trace, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => object(JSON.parse(line))),
    close: async () => {
      try {
        await client.close();
      } finally {
        await transport.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  assert.notEqual(response.isError, true, JSON.stringify(response));
  const content = object(response.structuredContent);
  assert.equal(content.error, undefined);
  const text = array(response.content)
    .map(object)
    .find((entry) => entry.type === 'text');
  assert.ok(text && typeof text.text === 'string');
  assert.deepEqual(JSON.parse(text.text), content);
  return object(content.result);
}

function assertCliCalls(records: Record<string, unknown>[], names: string[]) {
  const calls = records.filter((row) => row.kind === 'cli-process' && array(row.args)[0] === 'call');
  assert.deepEqual(
    calls.map((row) => row.args),
    names.map((name) => ['call', name, '--input-stdin', '--toolset', 'studio']),
  );
  const applications = records.filter((row) => row.kind === 'group-application');
  assert.equal(applications.length, names.length);
  assert.equal(new Set(applications.map((row) => row.pid)).size, names.length);
  assert.equal(
    records.some((row) => row.kind === 'upstream-operation'),
    false,
  );
  assert.equal(
    records.some((row) => row.kind === 'ensure-login'),
    false,
  );
}

test('real MCP tools/list discovers all seven new group tools through CLI metadata without account access', async () => {
  const f = await context();
  try {
    const result = await f.client.listTools();
    for (const name of newTools)
      assert.ok(
        result.tools.some((tool) => tool.name === name),
        name,
      );
    const records = await f.records();
    assert.ok(records.some((row) => JSON.stringify(row.args) === '["tools","--toolset","studio"]'));
    assert.equal(
      records.some((row) => row.kind === 'group-application'),
      false,
    );
    await assert.rejects(access(path.join(f.directory, 'jobs.sqlite')), { code: 'ENOENT' });
  } finally {
    await f.close();
  }
});

test('MCP creates an empty asset group, reads and renames the same persisted identity across CLI processes', async () => {
  const f = await context();
  try {
    const created = await call(f.client, 'ai_modeling_asset_group_create', { name: '  Empty   Hero  ' });
    const group = object(created.group);
    assert.match(String(group.id), /^asset_group_/);
    assert.equal(group.name, 'Empty Hero');
    assert.equal(group.total, 0);
    assert.equal(created.assigned, 0);
    assert.equal(created.account_scoped, true);
    assert.equal(created.local_only, true);
    assert.equal(created.paid_request_sent, false);

    const listed = await call(f.client, 'ai_modeling_asset_group_list', {});
    assert.equal(listed.total, 1);
    assert.deepEqual(listed.groups, [group]);
    const assets = await call(f.client, 'ai_modeling_asset_group_assets', { group_id: group.id });
    assert.deepEqual(assets.group, { id: group.id, name: 'Empty Hero' });
    assert.deepEqual(assets.assets, []);
    assert.equal(assets.total, 0);
    await call(f.client, 'ai_modeling_asset_group_rename', { group_id: group.id, name: 'Renamed Hero' });
    const renamed = await call(f.client, 'ai_modeling_asset_group_list', {});
    assert.deepEqual(renamed.groups, [{ ...group, name: 'Renamed Hero' }]);
    const state = object(
      JSON.parse(await readFile(path.join(f.directory, 'asset-groups/state.json'), 'utf8')),
    );
    assert.deepEqual(Object.keys(object(state.accounts)), ['test-account']);
    assertCliCalls(await f.records(), [
      'ai_modeling_asset_group_create',
      'ai_modeling_asset_group_list',
      'ai_modeling_asset_group_assets',
      'ai_modeling_asset_group_rename',
      'ai_modeling_asset_group_list',
    ]);
  } finally {
    await f.close();
  }
});

test('MCP task grouping persists and filters local history while rejecting another account without changing paid jobs', async () => {
  const f = await context();
  try {
    const seeded = await fixture(f.directory);
    const first = seeded.jobs.prepare('test-account', 'mcp-group-first', 'image', { prompt: 'hero' }, quote);
    const second = seeded.jobs.prepare(
      'test-account',
      'mcp-group-second',
      'model',
      { prompt: 'model' },
      quote,
    );
    const foreign = seeded.jobs.prepare(
      'other-account',
      'mcp-group-foreign',
      'image',
      { prompt: 'other' },
      quote,
    );
    seeded.jobs.close();
    const assigned = await call(f.client, 'ai_modeling_task_character_set', {
      task_id: first.job_id,
      character_name: 'Hero',
    });
    const group = object(assigned.character_group);
    assert.match(String(group.id), /^char_[a-f0-9]{24}$/);
    assert.equal(group.name, 'Hero');
    assert.equal(assigned.input_hash_unchanged, true);
    assert.equal(assigned.paid_request_sent, false);

    const listed = await call(f.client, 'ai_modeling_task_group_list', {});
    assert.equal(listed.total, 2);
    assert.deepEqual(
      array(listed.groups)
        .map(object)
        .find((row) => row.id === group.id),
      {
        id: group.id,
        name: 'Hero',
        total: 1,
        active: 0,
        statuses: { prepared: 1 },
        latest_at: first.created_at,
      },
    );
    const jobs = await call(f.client, 'ai_modeling_jobs_list', {
      character_group_id: group.id,
      kind: 'image',
      status: 'prepared',
    });
    assert.deepEqual(
      array(jobs.jobs).map((row) => object(row).job_id),
      [first.job_id],
    );
    assert.deepEqual(object(array(jobs.jobs)[0]).character_group, group);
    const statePath = path.join(f.directory, 'task-groups/state.json');
    const before = await readFile(statePath);
    const rejected = await f.client.callTool({
      name: 'ai_modeling_task_character_set',
      arguments: { task_id: foreign.job_id, character_name: 'Forbidden' },
    });
    assert.equal(rejected.isError, true);
    assert.equal(object(object(rejected.structuredContent).error).code, 'ACCOUNT_MISMATCH');
    assert.deepEqual(await readFile(statePath), before);

    const removed = await call(f.client, 'ai_modeling_task_character_set', {
      task_id: first.job_id,
      character_name: null,
    });
    assert.equal(removed.character_group, null);
    const loose = await call(f.client, 'ai_modeling_jobs_list', { character_group_id: 'ungrouped' });
    assert.deepEqual(
      array(loose.jobs)
        .map((row) => object(row).job_id)
        .sort(),
      [first.job_id, second.job_id].sort(),
    );
    const reopened = await fixture(f.directory);
    try {
      for (const job of [first, second, foreign]) assert.deepEqual(reopened.jobs.get(job.job_id), job);
    } finally {
      reopened.jobs.close();
    }
    assertCliCalls(await f.records(), [
      'ai_modeling_task_character_set',
      'ai_modeling_task_group_list',
      'ai_modeling_jobs_list',
      'ai_modeling_task_character_set',
      'ai_modeling_task_character_set',
      'ai_modeling_jobs_list',
    ]);
  } finally {
    await f.close();
  }
});
