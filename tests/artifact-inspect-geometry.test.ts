/** Exercise real GLB decoding at the Studio 5M geometry boundary with small synthetic inputs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectArtifact } from '../cli/local/artifact-inspect.ts';
import { uvFixtureChunks, uvFixtureGlb } from './uv-import-fixture.ts';

async function modelFile(t: test.TestContext, bytes: Buffer) {
  const directory = await mkdtemp(path.join(tmpdir(), 'ai-modeling-geometry-budget-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'model.glb');
  await writeFile(file, bytes);
  return { file_path: file };
}

function triangleModel(triangles: number): Buffer {
  const positions = Buffer.from(new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]).buffer);
  // Repeated, valid triangles need only byte indices: 15 MB at the boundary,
  // while still exercising every decoded index through the public inspector.
  const indices = Buffer.alloc(triangles * 3, Buffer.from([0, 1, 2]));
  return uvFixtureGlb(
    {
      asset: { version: '2.0' },
      buffers: [{ byteLength: positions.length + indices.length }],
      bufferViews: [
        { buffer: 0, byteLength: positions.length },
        { buffer: 0, byteOffset: positions.length, byteLength: indices.length },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, type: 'VEC3', count: 3, min: [0, 0, 0], max: [2, 3, 0] },
        { bufferView: 1, componentType: 5121, type: 'SCALAR', count: indices.length },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    },
    Buffer.concat([positions, indices]),
  );
}

function sparseVertexModel(vertices: number, instances = 1): Buffer {
  // Sparse positions keep the fixture under 1 KiB; the real glTF reader must
  // allocate and validate all positions, including the final referenced one.
  const binary = Buffer.concat([
    Buffer.from(new Uint32Array([0, 1, vertices - 1]).buffer),
    Buffer.from(new Uint32Array([1, vertices - 1]).buffer),
    Buffer.from(new Float32Array([2, 0, 0, 0, 3, 4]).buffer),
  ]);
  return uvFixtureGlb(
    {
      asset: { version: '2.0' },
      buffers: [{ byteLength: binary.length }],
      bufferViews: [
        { buffer: 0, byteLength: 12 },
        { buffer: 0, byteOffset: 12, byteLength: 8 },
        { buffer: 0, byteOffset: 20, byteLength: 24 },
      ],
      accessors: [
        {
          componentType: 5126,
          type: 'VEC3',
          count: vertices,
          min: [0, 0, 0],
          max: [2, 3, 4],
          sparse: {
            count: 2,
            indices: { bufferView: 1, componentType: 5125 },
            values: { bufferView: 2 },
          },
        },
        { bufferView: 0, componentType: 5125, type: 'SCALAR', count: 3 },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: Array.from({ length: instances }, () => ({ mesh: 0 })),
      scenes: [{ nodes: Array.from({ length: instances }, (_, index) => index) }],
      scene: 0,
    },
    binary,
  );
}

test('an indexed GLB at five million triangles is fully inspected, while one more triangle is rejected', async (t) => {
  const input = await modelFile(t, triangleModel(5_000_000));
  const result = await inspectArtifact(
    { ...input, expect: { kind: 'model', min_triangles: 5_000_000, max_triangles: 5_000_000 } },
    [],
  );
  assert.equal(result.status, 'inspected');
  assert.equal(result.requirements_status, 'passed');
  assert.equal(result.content_validation, 'decoded_model_structure');
  assert.equal(result.model?.triangles, 5_000_000);
  assert.equal(result.model?.vertices, 3);
  assert.deepEqual(result.model?.bounds.max, [2, 3, 0]);
  assert.equal(result.visual_review, 'not_checked');
  const overflow = await modelFile(t, triangleModel(5_000_001));
  await assert.rejects(inspectArtifact(overflow, []), {
    code: 'ARTIFACT_INSPECTION_LIMIT',
    message: 'Model primitive exceeds the geometry budget.',
  });
});

test('five million sparse vertices decode with the final vertex intact, while one more vertex is rejected', async (t) => {
  const bytes = sparseVertexModel(5_000_000);
  assert.ok(bytes.length < 1024);
  const result = await inspectArtifact(await modelFile(t, bytes), []);
  assert.equal(result.model?.vertices, 5_000_000);
  assert.equal(result.model?.triangles, 1);
  assert.deepEqual(result.model?.bounds.min, [0, 0, 0]);
  assert.deepEqual(result.model?.bounds.max, [2, 3, 4]);
  await assert.rejects(inspectArtifact(await modelFile(t, sparseVertexModel(5_000_001)), []), {
    code: 'ARTIFACT_INSPECTION_LIMIT',
    message: 'Model primitive exceeds the geometry budget.',
  });
});

test('multiple individually permitted primitives cannot exceed the default-scene geometry budget', async (t) => {
  const input = await modelFile(t, sparseVertexModel(2_500_001, 2));
  await assert.rejects(inspectArtifact(input, []), {
    code: 'ARTIFACT_INSPECTION_LIMIT',
    message: 'Default-scene geometry exceeds 5 million vertices or triangles.',
  });
});

test('five million vertices do not bypass the independent 256 MiB decoded accessor budget', async (t) => {
  const { json, binary } = uvFixtureChunks(sparseVertexModel(5_000_000));
  const accessors = json.accessors as Record<string, unknown>[];
  for (const type of ['VEC3', 'VEC4', 'VEC4'])
    accessors.push({ componentType: 5126, type, count: 5_000_000 });
  json.meshes = [
    { primitives: [{ attributes: { POSITION: 0, NORMAL: 2, TANGENT: 3, COLOR_0: 4 }, indices: 1 }] },
  ];
  await assert.rejects(inspectArtifact(await modelFile(t, uvFixtureGlb(json, binary)), []), {
    code: 'ARTIFACT_INSPECTION_LIMIT',
    message: 'Model accessors exceed the 256 MiB decoded budget.',
  });
});
