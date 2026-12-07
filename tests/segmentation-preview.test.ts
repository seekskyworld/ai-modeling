/** 隔离预览必须改变真实绘制面，而不是修改源标签或把隐藏部件写到远端。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { ZodError } from 'zod';
import { segmentationOperations } from '../cli/local/segmentation.ts';
import { modificationFile } from '../studio/api/advanced-operations.ts';
import type { Config } from '../cli/core/config.ts';

async function sourceBytes(): Promise<Uint8Array> {
  const document = new Document(),
    buffer = document.createBuffer(),
    scene = document.createScene();
  for (const name of ['body', 'hat']) {
    const primitive = document
      .createPrimitive()
      .setAttribute(
        'POSITION',
        document
          .createAccessor()
          .setType('VEC3')
          .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 4, 0, 0, 5, 0, 0, 4, 1, 0]))
          .setBuffer(buffer),
      )
      .setIndices(
        document
          .createAccessor()
          .setType('SCALAR')
          .setArray(new Uint16Array([0, 1, 2, 3, 4, 5]))
          .setBuffer(buffer),
      );
    scene.addChild(
      document
        .createNode(name)
        .setMesh(document.createMesh(name).addPrimitive(primitive))
        .setTranslation(name === 'body' ? [2, 3, 0] : [2, 3, 10]),
    );
  }
  return await new NodeIO().writeBinary(document);
}
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'ai-modeling-segment-preview-'));
  const model = path.join(dir, 'source.glb'),
    state = path.join(dir, 'state.json');
  const config: Config = { dataDir: dir, outputDir: dir, inputRoots: [dir], credentialProfile: 'test' };
  await writeFile(model, await sourceBytes());
  const run = async (name: string, input: Record<string, unknown>) =>
    (await segmentationOperations.find((operation) => operation.name === name)!.run(config, input)) as Record<
      string,
      unknown
    >;
  await run('segmentation_edit', {
    model_path: model,
    destination_path: state,
    project_id: 'project',
    expected_operator_id: 'original',
    actions: [
      { action: 'split', mesh_name: 'body', face_indices: [1], name: 'side' },
      { action: 'select', labels: [2] },
    ],
  });
  const preview = async (file: string, input: Record<string, unknown> = {}) =>
    await run('segmentation_preview', {
      model_path: model,
      state_path: state,
      destination_path: path.join(dir, file),
      ...input,
    });
  return { dir, model, state, run, preview };
}
async function renderedFaces(file: string) {
  const document = await new NodeIO().read(file);
  const result: { mesh: string; part: string; indices: number[]; translation: number[] }[] = [];
  document
    .getRoot()
    .listScenes()[0]!
    .traverse((node) => {
      for (const primitive of node.getMesh()?.listPrimitives() ?? [])
        result.push({
          mesh: node.getName(),
          part: primitive.getMaterial()!.getName(),
          indices: [...primitive.getIndices()!.getArray()!],
          translation: node.getTranslation(),
        });
    });
  return { result, meshCount: document.getRoot().listMeshes().length };
}

test('explicit and selected-label previews isolate actual GLB faces without changing source, state or save bytes', async () => {
  const f = await fixture();
  try {
    const original = await readFile(f.model),
      state = await readFile(f.state);
    const saveInput = { project_id: 'project', indices_path: f.state };
    const saveBytes = await modificationFile(saveInput, [f.dir]);
    const selected = await f.preview('selected.glb', { selected_only: true });
    assert.deepEqual(selected.preview_filter, {
      mode: 'selection',
      visible_labels: [2],
      hidden_labels: [0, 1],
      visible_faces: 1,
      hidden_faces: 3,
    });
    assert.equal(selected.preview_only, true);
    assert.equal(selected.source_replacement, false);
    assert.equal(selected.save_affected, false);
    assert.deepEqual(await renderedFaces(path.join(f.dir, 'selected.glb')), {
      result: [{ mesh: 'body', part: 'side', indices: [3, 4, 5], translation: [2, 3, 0] }],
      meshCount: 1,
    });
    const explicit = await f.preview('explicit.glb', { labels: [1] });
    assert.deepEqual(explicit.selection, [2]);
    assert.deepEqual(await renderedFaces(path.join(f.dir, 'explicit.glb')), {
      result: [{ mesh: 'hat', part: 'hat', indices: [0, 1, 2, 3, 4, 5], translation: [2, 3, 10] }],
      meshCount: 1,
    });
    const all = await f.preview('all.glb');
    assert.deepEqual(all.preview_filter, {
      mode: 'all',
      visible_labels: [0, 1, 2],
      hidden_labels: [],
      visible_faces: 4,
      hidden_faces: 0,
    });
    const allFaces = await renderedFaces(path.join(f.dir, 'all.glb'));
    assert.equal(allFaces.meshCount, 2);
    assert.equal(
      allFaces.result.reduce((sum, part) => sum + part.indices.length / 3, 0),
      4,
    );
    assert.deepEqual(await readFile(f.model), original);
    assert.deepEqual(await readFile(f.state), state);
    assert.deepEqual(await modificationFile(saveInput, [f.dir]), saveBytes);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('unknown, empty, conflicting and no-longer-used preview labels reject without publishing output', async () => {
  const f = await fixture();
  try {
    const cases = [
      { options: { labels: [255] }, error: { code: 'SEGMENTATION_SELECTION' } },
      { options: { labels: [2, 255] }, error: { code: 'SEGMENTATION_SELECTION' } },
      { options: { labels: [] }, error: ZodError },
      { options: { labels: [2, 2] }, error: ZodError },
      { options: { labels: [2], selected_only: true }, error: ZodError },
    ];
    for (const [index, entry] of cases.entries()) {
      const file = `invalid-${index}.glb`;
      await assert.rejects(f.preview(file, entry.options), entry.error);
      await assert.rejects(access(path.join(f.dir, file)), { code: 'ENOENT' });
    }
    for (const [name, actions] of [
      ['empty', [{ action: 'select', labels: [] }]],
      [
        'merged',
        [
          { action: 'merge', labels: [0, 2] },
          { action: 'select', labels: [2] },
        ],
      ],
    ] as const) {
      const statePath = path.join(f.dir, `${name}.json`);
      await f.run('segmentation_edit', {
        model_path: f.model,
        state_path: f.state,
        destination_path: statePath,
        actions,
      });
      await assert.rejects(f.preview(`${name}.glb`, { state_path: statePath, selected_only: true }), {
        code: 'SEGMENTATION_SELECTION',
      });
      await assert.rejects(access(path.join(f.dir, `${name}.glb`)), { code: 'ENOENT' });
    }
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});
