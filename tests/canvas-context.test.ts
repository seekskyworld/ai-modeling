/** Real GetCanvas nodeRuns drive bounded, read-only recommendations with executable CLI contracts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCredentials } from '../studio/auth/credentials.ts';
import { StudioClient } from '../studio/api/client.ts';
import { canvasContextSchema, inspectCanvasContext } from '../studio/api/canvas-context.ts';
import { canvasResources } from '../studio/api/canvas.ts';
import { buildProgram } from '../cli/compat/program.ts';
import { resourceInput } from '../cli/compat/resource-options.ts';
import { array, object, text } from '../studio/contracts/errors.ts';

type RecordValue = Record<string, unknown>;

function graph(): RecordValue {
  return {
    canvas: { canvasId: 'canvas', projectId: 'project', revision: '12' },
    nodes: [
      { id: 'failed', type: 'NODE_TYPE_HOLY_MOLLY', status: 'NODE_STATUS_DONE' },
      { id: 'active', type: 'NODE_TYPE_GENERATE_IMAGE' },
      { id: 'input', type: 'NODE_TYPE_GENERATE_HD_MODEL', inputMount: [{ assetId: 'image' }] },
      { id: 'choice', type: 'NODE_TYPE_SEMANTIC_SPLIT' },
      { id: 'ready', type: 'NODE_TYPE_GENERATE_IMAGE', nodeAssets: [{ assetId: 'output' }] },
      { id: 'unknown', type: 'NODE_TYPE_GENERATE_IMAGE', status: 'NODE_STATUS_FAILED' },
    ],
    edges: [],
    nodeRuns: [
      { nodeId: 'failed', runId: 'failed-run', status: 'NODE_STATUS_FAILED' },
      { nodeId: 'active', runId: 'active-run', status: 'NODE_STATUS_RUNNING' },
      { nodeId: 'input', runId: 'input-run', status: 'NODE_STATUS_AWAITING_INPUT' },
      { nodeId: 'choice', runId: 'choice-run', status: 'NODE_STATUS_AWAITING_CHOICE' },
      { nodeId: 'ready', runId: 'ready-run', status: 'NODE_STATUS_DONE' },
    ],
  };
}

function fixture(value = graph(), afterGraph?: (credentials: MemoryCredentials) => void) {
  const credentials = new MemoryCredentials({
    accountRef: 'fixture',
    deviceId: 'fixture',
    importedAt: '',
    bearer:
      'eyJhbGciOiJIUzI1NiJ9.' +
      Buffer.from(JSON.stringify({ sub: 'fixture', exp: Math.floor(Date.now() / 1000) + 3600 })).toString(
        'base64url',
      ) +
      '.fixture',
  });
  const calls: string[] = [];
  const client = new StudioClient(credentials, async (_url, init) => {
    const method = new Headers(init.headers).get('x-micro-method')!.split('/').at(-1)!;
    calls.push(method);
    assert.ok(['GetCanvas', 'ListTools'].includes(method), `Unexpected RPC: ${method}`);
    if (method === 'GetCanvas') {
      afterGraph?.(credentials);
      return Response.json({ error: { code: 0 }, ...value });
    }
    return Response.json({ error: { code: 0 }, registryVersion: 'fixture', nodeDefinitions: [], tools: [] });
  });
  return {
    calls,
    read: (input: RecordValue = { canvasId: 'canvas' }) => inspectCanvasContext(client, input, []),
  };
}

test('context joins exact top-level nodeRuns and never substitutes saved metadata for current status', async () => {
  const f = fixture();
  const result = await f.read();
  assert.deepEqual(f.calls, ['GetCanvas', 'ListTools']);
  const nodes = array(result.nodes).map(object);
  assert.deepEqual(
    nodes.map((node) => [node.node_id, node.status]),
    [
      ['failed', 'NODE_STATUS_FAILED'],
      ['active', 'NODE_STATUS_RUNNING'],
      ['input', 'NODE_STATUS_AWAITING_INPUT'],
      ['choice', 'NODE_STATUS_AWAITING_CHOICE'],
      ['ready', 'NODE_STATUS_DONE'],
      ['unknown', null],
    ],
  );
  assert.equal(nodes.find((node) => node.node_id === 'input')!.has_input_mount, true);
  assert.equal(nodes.find((node) => node.node_id === 'ready')!.asset_count, 1);
  assert.deepEqual(
    array(result.recommendations).map((row) => [object(row).node_id, object(row).action]),
    [
      ['failed', 'inspect_failure'],
      ['active', 'inspect_running'],
      ['input', 'inspect_inputs'],
      ['choice', 'inspect_waiting'],
      ['ready', 'audit_output'],
    ],
  );
  assert.equal(result.read_only, true);
});

async function checkCommand(command: string): Promise<void> {
  // Recommendations contain only validated IDs and single-quoted JSON; parse
  // their exact displayed argv against the real Commander tree and schemas.
  const args = command.match(/'[^']*'|\S+/g)!.map((arg) => (arg.startsWith("'") ? arg.slice(1, -1) : arg));
  assert.equal(args.shift(), 'ai-modeling');
  assert.equal(args[0], 'canvas');
  const spec = canvasResources.find((entry) => entry.name.replaceAll('_', '-') === args[1]);
  assert.ok(spec?.readOnly, 'Context must recommend a registered read-only operation.');
  const program = buildProgram();
  const group = program.commands.find((entry) => entry.name() === 'canvas')!;
  const target = group.commands.find((entry) => entry.name() === args[1])!;
  let checked = false;
  target.action((flags: RecordValue) => {
    spec.schema.parse(resourceInput(flags, spec.schema));
    checked = true;
  });
  await program.parseAsync(args, { from: 'user' });
  assert.equal(checked, true);
}

test('every context recommendation parses with the real command and required business fields', async () => {
  const result = await fixture().read();
  const commands = [
    ...array(result.next_steps).map(text),
    ...array(result.recommendations).map((row) => text(object(row).command)),
  ];
  assert.ok(commands.includes('ai-modeling canvas tools'));
  assert.ok(commands.every((command) => !command.includes('turn-stop-plan')));
  for (const command of commands) await checkCommand(command);
});

test('missing nodeRuns stays unknown and includeTools=false performs only one graph read', async () => {
  const value = graph();
  delete value.nodeRuns;
  const f = fixture(value);
  const result = await f.read({ canvasId: 'canvas', includeTools: false });
  assert.deepEqual(f.calls, ['GetCanvas']);
  assert.ok(array(result.nodes).every((node) => object(node).status === null));
  assert.equal(result.tools, undefined);
  assert.ok(array(result.recommendations).every((row) => object(row).action === 'audit_output'));
});

test('malformed graph identities and ambiguous current runs reject before directory reads', async () => {
  const edits: Array<(value: RecordValue) => void> = [
    (value) => {
      delete value.nodes;
    },
    (value) => {
      value.nodes = {};
    },
    (value) => {
      value.nodes = [null];
    },
    (value) => {
      value.nodes = [{ id: 'bad id' }];
    },
    (value) => {
      array(value.nodes).push(array(value.nodes)[0]);
    },
    (value) => {
      delete value.edges;
    },
    (value) => {
      value.edges = [{ id: 'same' }, { id: 'same' }];
    },
    (value) => {
      value.nodeRuns = {};
    },
    (value) => {
      array(value.nodeRuns).push(array(value.nodeRuns)[0]);
    },
    (value) => {
      value.nodeRuns = [{ nodeId: 'absent', status: 'NODE_STATUS_RUNNING' }];
    },
    (value) => {
      delete object(value.canvas).projectId;
    },
    (value) => {
      object(value.canvas).revision = 'unknown';
    },
  ];
  for (const edit of edits) {
    const value = graph();
    edit(value);
    const f = fixture(value);
    await assert.rejects(f.read(), { code: 'CONTRACT_CHANGED' });
    assert.deepEqual(f.calls, ['GetCanvas']);
  }
});

test('context requires an explicit bounded selection for large graphs and bounds received collections', async () => {
  const value = graph();
  value.nodes = Array.from({ length: 101 }, (_, index) => ({
    id: `node-${index}`,
    type: 'NODE_TYPE_GENERATE_IMAGE',
  }));
  value.nodeRuns = [];
  await assert.rejects(fixture(value).read(), { code: 'CONTEXT_SCOPE_REQUIRED' });
  const result = await fixture(value).read({
    canvasId: 'canvas',
    nodeIds: ['node-100'],
    includeTools: false,
  });
  assert.equal(array(result.nodes).length, 1);
  assert.equal(object(result.canvas).node_count, 101);
  for (const command of array(result.next_steps).map(text)) await checkCommand(command);
  value.nodes = Array.from({ length: 1001 }, (_, index) => ({ id: `node-${index}` }));
  await assert.rejects(fixture(value).read({ canvasId: 'canvas', nodeIds: ['node-0'] }), {
    code: 'CONTRACT_CHANGED',
  });
});

test('context rejects duplicate selections before network and never silently skips a missing node', async () => {
  assert.equal(
    canvasContextSchema.safeParse({ canvasId: 'canvas', nodeIds: ['same', 'same'] }).success,
    false,
  );
  const f = fixture();
  await assert.rejects(f.read({ canvasId: 'canvas', nodeIds: ['absent'] }), { code: 'CANVAS_CHANGED' });
  assert.deepEqual(f.calls, ['GetCanvas']);
});

test('context does not compose graph and tool metadata across an account switch', async () => {
  for (const includeTools of [true, false]) {
    const f = fixture(graph(), (credentials) => {
      credentials.save({ ...credentials.load()!, accountRef: 'another-account' });
    });
    await assert.rejects(f.read({ canvasId: 'canvas', includeTools }), { code: 'ACCOUNT_MISMATCH' });
    assert.deepEqual(f.calls, ['GetCanvas']);
  }
});
