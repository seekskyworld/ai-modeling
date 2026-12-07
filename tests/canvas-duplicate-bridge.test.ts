/** Copy plans remain usable through the real CLI subprocess without expanding its transport limits. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliBridge } from '../mcp/cli-bridge.ts';
import { parseStructuredArgs, structuredInput } from '../cli/structured-input.ts';
import { canvasResources } from '../studio/api/canvas.ts';
import { object } from '../studio/contracts/errors.ts';

const main = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

function snapshot() {
  return {
    canvas: { canvasId: 'source-canvas', projectId: 'source-project', revision: '7' },
    nodes: [
      {
        id: 'image',
        type: 'NODE_TYPE_GENERATE_IMAGE',
        name: 'Image',
        params: { prompt: 'A mint-colored toy robot', amount: 1 },
        ui: { position: { x: 0, y: 0 } },
      },
    ],
    edges: [],
  };
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-copy-bridge-'));
  const bridge = new CliBridge({
    command: process.execPath,
    args: [main],
    env: {
      ...process.env,
      AI_MODELING_DATA_DIR: path.join(directory, 'state'),
      AI_MODELING_INPUT_ROOTS: directory,
      AI_MODELING_OUTPUT_DIR: directory,
      AI_MODELING_PROFILE: 'unused-for-copy-bridge',
    },
  });
  return {
    directory,
    bridge,
    input: {
      destination_path: path.join(directory, 'copy.json'),
      expected_canvas_id: 'source-canvas',
      expected_project_id: 'source-project',
      expected_revision: '7',
      name: 'Bridge copy',
    },
    close: async () => {
      bridge.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function assertSubmittable(result: Record<string, unknown>, destination: string) {
  const saved = await readFile(destination, 'utf8');
  assert.ok(Buffer.byteLength(saved) <= 1024 * 1024);
  assert.deepEqual(JSON.parse(saved), result.request);
  const args = parseStructuredArgs(['call', 'ai_modeling_canvas_duplicate', '--input-stdin']);
  const input = await structuredInput(args, async () => saved);
  const parsed = canvasResources.find((entry) => entry.name === 'duplicate')!.schema.parse(input);
  assert.deepEqual(parsed, result.request);
  assert.equal(result.remote_submitted, false);
  assert.equal(result.copy_verified, false);
}

test('CliBridge accepts a source file larger than 1 MiB when its copy operations fit the submission contract', async () => {
  const f = await fixture();
  try {
    const source = { ...snapshot(), metadata: { padding: '界'.repeat(400000) } };
    const graphPath = path.join(f.directory, 'source.json');
    const sourceJson = JSON.stringify(source);
    assert.ok(Buffer.byteLength(sourceJson) > 1024 * 1024);
    await writeFile(graphPath, sourceJson);
    const response = await f.bridge.call('ai_modeling_canvas_duplicate_plan', {
      ...f.input,
      graph_path: graphPath,
    });
    assert.equal(response.error, undefined);
    const result = object(response.result);
    assert.equal(result.operations, 1);
    await assertSubmittable(result, f.input.destination_path);
  } finally {
    await f.close();
  }
});

test('CliBridge rejects oversized copy operations before publishing a plan or temporary output', async () => {
  const f = await fixture();
  try {
    const source = snapshot();
    source.nodes[0]!.params.prompt = 'x'.repeat(1024 * 1024);
    const graphPath = path.join(f.directory, 'source.json');
    await writeFile(graphPath, JSON.stringify(source));
    const response = await f.bridge.call('ai_modeling_canvas_duplicate_plan', {
      ...f.input,
      graph_path: graphPath,
    });
    const error = object(response.error);
    assert.equal(error.code, 'COPY_REQUEST_TOO_LARGE');
    assert.equal(error.certainty, 'not_submitted');
    assert.equal(error.max_request_bytes, 1024 * 1024);
    assert.ok(Number(error.request_bytes) > 1024 * 1024);
    await assert.rejects(access(f.input.destination_path), { code: 'ENOENT' });
    assert.equal(
      (await readdir(f.directory)).some((name) => name.endsWith('.part')),
      false,
    );
    assert.equal(response.result, undefined);
  } finally {
    await f.close();
  }
});

test('CliBridge inline snapshots return an unchanged request accepted by the actual duplicate input contract', async () => {
  const f = await fixture();
  try {
    const response = await f.bridge.call('ai_modeling_canvas_duplicate_plan', {
      ...f.input,
      graph: snapshot(),
    });
    assert.equal(response.error, undefined);
    await assertSubmittable(object(response.result), f.input.destination_path);
  } finally {
    await f.close();
  }
});
