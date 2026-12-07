/** Native project copies preserve source relationships while allocating a separate destination identity. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canvasDuplicateOperations, planCanvasDuplicate } from '../cli/local/canvas-duplicate.ts';
import { readCanvasEditState } from '../cli/local/canvas-edit-state.ts';
import { localOperations } from '../cli/local/operations.ts';
import { toolMetadata } from '../cli/commands.ts';
import type { Config } from '../cli/core/config.ts';
import { object } from '../studio/contracts/errors.ts';

function snapshot() {
  return {
    canvas: { canvasId: 'source-canvas', projectId: 'source-project', revision: '7' },
    nodes: [
      {
        id: 'image',
        type: 'NODE_TYPE_GENERATE_IMAGE',
        name: 'Image',
        pid: 'section',
        params: {
          prompt: 'preserve prompt',
          amount: 1,
          seed: 0,
          object_ref: 'drop',
          OBJECTREF: 'drop',
          nested: {
            object_key: 'drop',
            objectKey: 'drop',
            enabled: false,
            empty: null,
            list: [{ resource_uri: 'drop', resourceUri: 'drop', keep: 'value' }, 0, false, null],
          },
          upload_id: 'drop',
          uploadId: 'drop',
        },
        nodeAssets: [{ assetId: 'product-old', selected: true, url: 'https://example.invalid/product' }],
        inputMount: [{ assetId: 'input-old', url: 'https://example.invalid/input' }, {}],
        ui: { position: { x: 20, y: 40 }, size: { width: 300, height: 400 } },
      },
      {
        id: 'upload',
        type: 'NODE_TYPE_UPLOAD_CARD',
        params: null,
        inputMount: [{ assetId: 'uploaded-old', kind: 'ASSET_KIND_IMAGE' }],
        ui: { position: { x: -40, y: 200 }, size: null },
      },
      {
        id: 'section',
        type: 'NODE_TYPE_SECTION',
        name: 'Section',
        params: { collapsed: false, color: 'blue', cutoutSourceId: 'image', unknown: 'not serialized' },
        ui: { position: { x: 123, y: 456 }, size: { width: 600, height: 800 } },
      },
    ],
    edges: [
      { id: 'link', source: { nodeId: 'upload', port: 'image' }, target: { nodeId: 'image', port: 'image' } },
    ],
    nodeRuns: [{ nodeId: 'image', runId: 'old-run', status: 'NODE_STATUS_SUCCEEDED' }],
  };
}

function graph() {
  return readCanvasEditState(snapshot(), 'a'.repeat(64)).state.graph;
}

test('whole-project plans emit the evidenced section/member/input/edge protocol with source and destination separated', () => {
  const source = graph();
  const before = structuredClone(source);
  const ids = ['new-image', 'new-upload', 'new-section', 'new-edge', 'new-project'];
  const plan = planCanvasDuplicate(source, 'Project copy', () => ids.shift()!);
  assert.deepEqual(plan.request, {
    projectId: 'new-project',
    name: 'Project copy',
    ops: [
      {
        collapsed: false,
        color: 'blue',
        name: 'Section',
        position: { x: 123, y: 456 },
        size: { height: 800, width: 600 },
        source_section_id: 'section',
        target: 'new-section',
        type: 'add_section',
      },
      {
        name: 'Image',
        node_type: 'generate_image',
        params: {
          prompt: 'preserve prompt',
          amount: 1,
          seed: 0,
          nested: { enabled: false, empty: null, list: [{ keep: 'value' }, 0, false, null] },
        },
        position: { x: 20, y: 40 },
        product_asset_ids: ['product-old'],
        section_id: 'new-section',
        source_member_id: 'image',
        target: 'new-image',
        type: 'add_node',
      },
      { asset_ids: ['input-old'], target: 'new-image', type: 'set_input' },
      {
        node_type: 'upload_card',
        position: { x: -40, y: 200 },
        source_member_id: 'upload',
        target: 'new-upload',
        type: 'add_node',
      },
      { asset_ids: ['uploaded-old'], target: 'new-upload', type: 'set_input' },
      {
        from: { node: 'new-upload', port: 'image' },
        source_edge_id: 'link',
        target: 'new-edge',
        to: { node: 'new-image', port: 'image' },
        type: 'add_edge',
      },
    ],
  });
  assert.deepEqual(source, before);
  assert.deepEqual(plan.source, { canvas_id: 'source-canvas', project_id: 'source-project', revision: '7' });
  assert.deepEqual(plan.node_ids, { image: 'new-image', upload: 'new-upload', section: 'new-section' });
  assert.deepEqual(plan.edge_ids, { link: 'new-edge' });
  assert.deepEqual(plan.source_asset_references, [
    {
      source_node_id: 'image',
      destination_node_id: 'new-image',
      product_asset_ids: ['product-old'],
      input_asset_ids: ['input-old'],
    },
    {
      source_node_id: 'upload',
      destination_node_id: 'new-upload',
      product_asset_ids: [],
      input_asset_ids: ['uploaded-old'],
    },
  ]);
  assert.equal(JSON.stringify(plan.request).includes('old-run'), false);
  assert.equal(JSON.stringify(plan.request).includes('example.invalid'), false);
});

test('plans use fresh UUIDv7 identities and preserve the exact source graph without detaching output nodes', () => {
  const source = graph();
  source.nodes[0]!.type = 'NODE_TYPE_ASSET';
  source.edges = [];
  const plan = planCanvasDuplicate(source, 'Copy');
  const identities = [
    ...Object.values(plan.node_ids),
    ...Object.values(plan.edge_ids),
    plan.request.projectId,
  ];
  for (const value of identities)
    assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(identities).size, identities.length);
  const asset = plan.request.ops.find((entry) => entry.source_member_id === 'image')!;
  assert.equal(asset.node_type, 'asset');
  assert.deepEqual(asset.product_asset_ids, ['product-old']);
  assert.equal(asset.section_id, plan.node_ids.section);
});

test('unsupported Lab, unknown topology and ID collisions cannot produce a copy plan', () => {
  const lab = graph();
  lab.nodes[0]!.type = 'NODE_TYPE_AI_3D_LAB';
  lab.edges = [];
  assert.throws(() => planCanvasDuplicate(lab, 'Copy'), { code: 'UNSUPPORTED_OPERATION' });
  const orphan = graph();
  orphan.nodes[0]!.pid = 'unknown';
  assert.throws(() => planCanvasDuplicate(orphan, 'Copy'));
  assert.throws(() => planCanvasDuplicate(graph(), 'Copy', () => 'source-project'), {
    code: 'INVALID_INPUT',
  });
  assert.throws(() => planCanvasDuplicate(graph(), 'Copy', () => 'same-new-id'), { code: 'INVALID_INPUT' });
});

test('zero section dimensions and null params are omitted as on the webpage; empty graphs remain valid', () => {
  const source = graph();
  source.nodes[2]!.ui!.size = { width: 0, height: 300 };
  const plan = planCanvasDuplicate(source, 'Copy');
  assert.equal(Object.hasOwn(plan.request.ops[0]!, 'size'), false);
  const empty = planCanvasDuplicate({ ...source, nodes: [], edges: [] }, 'Empty copy');
  assert.deepEqual(empty.request.ops, []);
  assert.notEqual(empty.request.projectId, source.projectId);
});

test('local planning persists a private native request exactly once and records source identity and asset references', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-copy-plan-'));
  try {
    const graphPath = path.join(directory, 'source.json');
    const requestPath = path.join(directory, 'request.json');
    const source = Buffer.from(JSON.stringify({ result: snapshot() }));
    await writeFile(graphPath, source);
    const config = { inputRoots: [directory], outputDir: directory } as Config;
    const input = {
      graph_path: graphPath,
      destination_path: requestPath,
      expected_project_id: 'source-project',
      expected_canvas_id: 'source-canvas',
      expected_revision: '7',
      name: ' Copy ',
    };
    const operation = canvasDuplicateOperations[0]!;
    assert.ok(localOperations.some((entry) => entry.name === operation.name));
    const result = object(await operation.run(config, input));
    const savedBytes = await readFile(requestPath);
    const request = JSON.parse(savedBytes.toString('utf8'));
    assert.deepEqual(Object.keys(request), ['projectId', 'name', 'ops']);
    // MCP clients can submit this exact object without switching to a shell to read the saved file.
    assert.deepEqual(result.request, request);
    assert.equal(request.projectId, result.destination_project_id);
    assert.equal(request.name, 'Copy');
    assert.equal(result.sha256, createHash('sha256').update(savedBytes).digest('hex'));
    assert.equal(object(result.source).sha256, createHash('sha256').update(source).digest('hex'));
    assert.equal(result.remote_submitted, false);
    assert.equal(result.copy_verified, false);
    if (process.platform !== 'win32') assert.equal((await stat(requestPath)).mode & 0o077, 0);
    await assert.rejects(operation.run(config, input), { code: 'OUTPUT_EXISTS' });
    assert.deepEqual(await readFile(requestPath), savedBytes);

    const wrongPath = path.join(directory, 'wrong.json');
    await assert.rejects(
      operation.run(config, { ...input, destination_path: wrongPath, expected_revision: '8' }),
      {
        code: 'CANVAS_CHANGED',
      },
    );
    await assert.rejects(access(wrongPath));
    await writeFile(graphPath, JSON.stringify(graph()));
    await assert.rejects(operation.run(config, { ...input, destination_path: wrongPath }), {
      code: 'INVALID_INPUT',
    });
    await assert.rejects(access(wrongPath));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('inline GetCanvas JSON can flow through the MCP planner without a source file and preserves exact request bytes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-inline-copy-'));
  try {
    const config: Config = {
      dataDir: directory,
      credentialProfile: 'unused-for-local-plans',
      inputRoots: [path.join(directory, 'nonexistent-input-root')],
      outputDir: directory,
    };
    const operation = canvasDuplicateOperations[0]!;
    const metadata = toolMetadata('studio').find(
      (entry) => entry.name === 'ai_modeling_canvas_duplicate_plan',
    )!;
    assert.equal(object(object(metadata.inputSchema.properties).graph).type, 'object');
    assert.ok(!((metadata.inputSchema.required ?? []) as string[]).includes('graph_path'));
    const raw = snapshot();
    for (const [index, source] of [raw, { result: raw }].entries()) {
      const before = structuredClone(source);
      const destination = path.join(directory, `inline-${index}.json`);
      const result = object(
        await operation.run(config, {
          graph: source,
          destination_path: destination,
          expected_canvas_id: 'source-canvas',
          expected_project_id: 'source-project',
          expected_revision: '7',
          name: ' Inline copy ',
        }),
      );
      const bytes = await readFile(destination);
      assert.deepEqual(source, before);
      assert.deepEqual(JSON.parse(bytes.toString('utf8')), result.request);
      assert.equal(bytes.toString('utf8'), JSON.stringify(result.request, null, 2) + '\n');
      assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.deepEqual(result.source, {
        canvas_id: 'source-canvas',
        project_id: 'source-project',
        revision: '7',
        sha256: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
      });
      assert.equal(object(result.request).projectId, result.destination_project_id);
      assert.equal(object(result.request).name, 'Inline copy');
      assert.equal(result.remote_submitted, false);
      assert.equal(result.copy_verified, false);
      if (process.platform !== 'win32') assert.equal((await stat(destination)).mode & 0o077, 0);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('duplicate planning requires one source and accurate Canvas/project/revision before writing a plan', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-copy-source-check-'));
  try {
    const operation = canvasDuplicateOperations[0]!;
    const config: Config = {
      dataDir: directory,
      credentialProfile: 'unused-for-local-plans',
      inputRoots: [],
      outputDir: directory,
    };
    const input = {
      destination_path: path.join(directory, 'must-not-exist.json'),
      expected_canvas_id: 'source-canvas',
      expected_project_id: 'source-project',
      name: 'Copy',
    };
    for (const extra of [{}, { graph: snapshot(), graph_path: path.join(directory, 'absent.json') }]) {
      await assert.rejects(operation.run(config, { ...input, ...extra }), /Choose exactly one source/);
      await assert.rejects(access(input.destination_path));
    }
    for (const invalid of [
      { expected_canvas_id: 'other-canvas' },
      { expected_project_id: 'other-project' },
      { expected_revision: '8' },
    ]) {
      await assert.rejects(operation.run(config, { ...input, graph: snapshot(), ...invalid }), {
        code: 'CANVAS_CHANGED',
      });
      await assert.rejects(access(input.destination_path));
    }
    for (const missing of ['expected_canvas_id', 'expected_project_id'])
      assert.equal(
        operation.schema.safeParse({ ...input, graph: snapshot(), [missing]: undefined }).success,
        false,
      );

    for (const source of [graph(), readCanvasEditState(snapshot(), 'a'.repeat(64)).state]) {
      await assert.rejects(operation.run(config, { ...input, graph: source }), { code: 'INVALID_INPUT' });
      await assert.rejects(access(input.destination_path));
    }
    for (const source of [
      null,
      [],
      { ...snapshot(), edges: null },
      { ...snapshot(), canvasId: 'ambiguous' },
    ]) {
      await assert.rejects(operation.run(config, { ...input, graph: source }));
      await assert.rejects(access(input.destination_path));
    }
    const reserved = snapshot();
    Object.defineProperty(reserved.nodes[0]!.params!, '__proto__', {
      value: { reserved: true },
      enumerable: true,
    });
    await assert.rejects(operation.run(config, { ...input, graph: reserved }), /reserved __proto__/);
    await assert.rejects(access(input.destination_path));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('inline sources use the same inclusive 32 MiB byte boundary as files, including multibyte JSON', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-copy-size-'));
  try {
    const operation = canvasDuplicateOperations[0]!;
    const config: Config = {
      dataDir: directory,
      credentialProfile: 'unused-for-local-plans',
      inputRoots: [],
      outputDir: directory,
    };
    const source = {
      canvas: { canvasId: 'source-canvas', projectId: 'source-project', revision: '7' },
      nodes: [],
      edges: [],
      padding: '',
    };
    const maxBytes = 32 * 1024 * 1024;
    const remaining = maxBytes - Buffer.byteLength(JSON.stringify(source));
    source.padding = '界'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
    const serialized = JSON.stringify(source);
    assert.equal(Buffer.byteLength(serialized), maxBytes);
    const input = {
      graph: source,
      destination_path: path.join(directory, 'at-limit.json'),
      expected_canvas_id: 'source-canvas',
      expected_project_id: 'source-project',
      name: 'Boundary copy',
    };
    const result = object(await operation.run(config, input));
    assert.equal(object(result.source).sha256, createHash('sha256').update(serialized).digest('hex'));
    assert.deepEqual(object(result.request).ops, []);
    source.padding += 'x';
    const oversizedPath = path.join(directory, 'oversized.json');
    await assert.rejects(operation.run(config, { ...input, destination_path: oversizedPath }), {
      code: 'INPUT_SIZE',
    });
    await assert.rejects(access(oversizedPath));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('saved copy requests include formatting and the final newline in the inclusive 1 MiB byte limit', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-copy-request-size-'));
  try {
    const operation = canvasDuplicateOperations[0]!;
    const config: Config = {
      dataDir: directory,
      credentialProfile: 'unused-for-local-plans',
      inputRoots: [],
      outputDir: directory,
    };
    const source = snapshot();
    const name = 'Request boundary';
    source.nodes[0]!.params!.prompt = '';
    const initial = planCanvasDuplicate(readCanvasEditState(source, 'a'.repeat(64)).state.graph, name);
    const maxBytes = 1024 * 1024;
    const remaining = maxBytes - Buffer.byteLength(JSON.stringify(initial.request, null, 2) + '\n');
    source.nodes[0]!.params!.prompt = '界'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
    const input = {
      graph: source,
      destination_path: path.join(directory, 'at-limit.json'),
      expected_canvas_id: 'source-canvas',
      expected_project_id: 'source-project',
      name,
    };
    const result = object(await operation.run(config, input));
    const saved = await readFile(input.destination_path);
    assert.equal(saved.length, maxBytes);
    assert.equal(saved.at(-1), 10);
    assert.equal(result.bytes, maxBytes);
    assert.deepEqual(JSON.parse(saved.toString('utf8')), result.request);

    source.nodes[0]!.params!.prompt += 'x';
    const oversizedPath = path.join(directory, 'oversized.json');
    await assert.rejects(operation.run(config, { ...input, destination_path: oversizedPath }), {
      code: 'COPY_REQUEST_TOO_LARGE',
      certainty: 'not_submitted',
      details: { request_bytes: maxBytes + 1, max_request_bytes: maxBytes },
    });
    await assert.rejects(access(oversizedPath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
