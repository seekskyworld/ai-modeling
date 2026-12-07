/** Whole-project copying follows the webpage Ic/nc protocol, not fragment-paste semantics. */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { canvasResources, canvasSaveSchema } from '../../studio/api/canvas.ts';
import { id } from '../../studio/contracts/primitives.ts';
import { TripoError } from '../../studio/contracts/errors.ts';
import { readBoundedFile } from '../../studio/files.ts';
import {
  canvasEditExpected,
  hasReservedCanvasKey,
  readCanvasEditState,
  reservedCanvasKeyMessage,
} from './canvas-edit-state.ts';
import { remapSectionSources } from './canvas-fragment.ts';
import { localTarget, publishLocal } from './files.ts';
import type { CanvasGraph } from './canvas-layout.ts';
import type { LocalSpec } from './operations.ts';

const nameSchema = z.string().trim().min(1).max(200).describe('Name for the new project.');
const maxSourceBytes = 32 * 1024 * 1024;
const maxRequestBytes = 1024 * 1024;
const schema = z.preprocess(
  (input, ctx) => {
    if (hasReservedCanvasKey(input)) ctx.addIssue({ code: 'custom', message: reservedCanvasKeyMessage });
    return input;
  },
  z
    .object({
      graph_path: z
        .string()
        .min(1)
        .optional()
        .describe('Saved GetCanvas JSON, optionally wrapped in the CLI result. Choose graph or graph_path.'),
      graph: z
        .record(z.string(), z.json())
        .optional()
        .describe(
          'Exact GetCanvas JSON object, optionally in its CLI result wrapper. The complete CLI/MCP input is limited to 1 MiB; use graph_path for larger source snapshots. Choose graph or graph_path.',
        ),
      destination_path: z.string().min(1).describe('New JSON file for the exact DuplicateProject request.'),
      ...canvasEditExpected,
      expected_canvas_id: id.describe('Require this exact source Canvas identity in the response.'),
      expected_project_id: id.describe('Require this exact source project identity in the response.'),
      expected_revision: canvasEditExpected.expected_revision.describe(
        'Require this exact saved revision in the response; does not fetch or overwrite a newer one.',
      ),
      name: nameSchema,
    })
    .strict()
    .refine((input) => (input.graph === undefined) !== (input.graph_path === undefined), {
      message: 'Choose exactly one source: graph or graph_path.',
    }),
);

function inlineSource(graph: Record<string, unknown>) {
  const bytes = Buffer.from(JSON.stringify(graph));
  if (bytes.length > maxSourceBytes)
    throw new TripoError('INPUT_SIZE', `Serialized Canvas JSON must be at most ${maxSourceBytes} bytes.`);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** UUIDv7 identities match the webpage; one generator remains monotonic for the whole plan. */
function uuidGenerator(): () => string {
  let previousTime = -1;
  let sequence = 0;
  return () => {
    const bytes = randomBytes(16);
    const now = Date.now();
    if (now > previousTime) {
      previousTime = now;
      sequence = ((bytes[6]! & 15) << 8) | bytes[7]!;
    } else if (++sequence > 4095) {
      previousTime++;
      sequence = 0;
    }
    bytes.writeUIntBE(previousTime, 0, 6);
    bytes[6] = 0x70 | (sequence >> 8);
    bytes[7] = sequence & 255;
    bytes[8] = 0x80 | (bytes[8]! & 63);
    const value = bytes.toString('hex');
    return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
  };
}

const privateParamKeys = new Set([
  'object_ref',
  'objectref',
  'object_key',
  'objectkey',
  'resource_uri',
  'resourceuri',
  'upload_id',
  'uploadid',
]);
function copyParams(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyParams);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !privateParamKeys.has(key.toLowerCase()))
      .map(([key, child]) => [key, copyParams(child)]),
  );
}

function assetIds(assets: CanvasGraph['nodes'][number]['nodeAssets']): string[] {
  return (assets ?? []).flatMap((asset) => (asset.assetId ? [id.parse(asset.assetId)] : []));
}

function sectionOperation(node: CanvasGraph['nodes'][number], sourceId: string): Record<string, unknown> {
  const size = node.ui?.size;
  return {
    ...(typeof node.params?.collapsed === 'boolean' ? { collapsed: node.params.collapsed } : {}),
    ...(typeof node.params?.color === 'string' ? { color: node.params.color } : {}),
    name: node.name,
    position: node.ui?.position,
    ...(size?.width && size.height ? { size: { height: size.height, width: size.width } } : {}),
    source_section_id: sourceId,
    target: node.id,
    type: 'add_section',
  };
}

/**
 * The native projectId is a preallocated destination, while source_member_id,
 * source_section_id and source_edge_id carry the original identities.
 * No local fragment conversion, attachment upload or remote write occurs here.
 */
export function planCanvasDuplicate(input: CanvasGraph, name: string, generateId = uuidGenerator()) {
  const graph = canvasSaveSchema.parse(input);
  const copyName = nameSchema.parse(name);
  if (!graph.projectId) throw new TripoError('INVALID_INPUT', 'The source graph must identify its project.');
  if (graph.nodes.some((node) => node.type === 'NODE_TYPE_AI_3D_LAB'))
    throw new TripoError(
      'UNSUPPORTED_OPERATION',
      'The webpage does not support duplicating projects containing AI 3D Lab nodes.',
    );
  const known = new Set([
    graph.projectId,
    graph.canvasId,
    ...graph.nodes.map((node) => node.id),
    ...graph.edges.map((edge) => edge.id),
  ]);
  const nextId = () => {
    const next = id.parse(generateId());
    if (known.has(next))
      throw new TripoError('INVALID_INPUT', 'Duplicate planning requires fresh, unique destination IDs.');
    known.add(next);
    return next;
  };
  const nodeIds = new Map(graph.nodes.map((node) => [node.id, nextId()]));
  const mappedNode = (sourceId: string): string => {
    const destination = nodeIds.get(sourceId);
    if (!destination)
      throw new TripoError('INVALID_INPUT', 'The source graph contains an unknown node reference.');
    return destination;
  };
  const sections: Record<string, unknown>[] = [];
  const members: Record<string, unknown>[] = [];
  const assets: {
    source_node_id: string;
    destination_node_id: string;
    product_asset_ids: string[];
    input_asset_ids: string[];
  }[] = [];
  for (const source of graph.nodes) {
    const node = {
      ...source,
      id: mappedNode(source.id),
      params: copyParams(source.params) as typeof source.params,
      ...(source.pid ? { pid: mappedNode(source.pid) } : {}),
    };
    remapSectionSources(node, nodeIds);
    if (node.type === 'NODE_TYPE_SECTION') {
      sections.push(sectionOperation(node, source.id));
      continue;
    }
    const products = assetIds(node.nodeAssets);
    const inputs = assetIds(node.inputMount);
    members.push({
      name: node.name,
      node_type: node.type.replace(/^NODE_TYPE_/, '').toLowerCase(),
      ...(node.params ? { params: node.params } : {}),
      position: node.ui?.position,
      ...(products.length ? { product_asset_ids: products } : {}),
      ...(node.pid ? { section_id: node.pid } : {}),
      source_member_id: source.id,
      target: node.id,
      type: 'add_node',
    });
    if (inputs.length) members.push({ asset_ids: inputs, target: node.id, type: 'set_input' });
    if (products.length || inputs.length)
      assets.push({
        source_node_id: source.id,
        destination_node_id: node.id,
        product_asset_ids: products,
        input_asset_ids: inputs,
      });
  }
  const edgeIds = new Map<string, string>();
  const edges = graph.edges.map((edge) => {
    const target = nextId();
    edgeIds.set(edge.id, target);
    return {
      from: { node: mappedNode(edge.source.nodeId), port: edge.source.port || '' },
      source_edge_id: edge.id,
      target,
      to: { node: mappedNode(edge.target.nodeId), port: edge.target.port || '' },
      type: 'add_edge',
    };
  });
  const request = {
    projectId: nextId(),
    name: copyName,
    // Omit undefined exactly as the webpage's JSON.stringify does before RPC.
    ops: JSON.parse(JSON.stringify([...sections, ...members, ...edges])) as Record<string, unknown>[],
  };
  canvasResources.find((entry) => entry.name === 'duplicate')!.schema.parse(request);
  return {
    request,
    source: { project_id: graph.projectId, canvas_id: graph.canvasId, revision: graph.revision },
    node_ids: Object.fromEntries(nodeIds),
    edge_ids: Object.fromEntries(edgeIds),
    source_asset_references: assets,
  };
}

export const canvasDuplicateOperations: LocalSpec[] = [
  {
    name: 'canvas_duplicate_plan',
    group: 'canvas',
    description:
      'Build and save a whole-project copy request from an exact Canvas get JSON object or file. Creates fresh destination IDs once; no remote write. Submit the returned request separately and reconcile unknown results using its destination project ID.',
    schema,
    run: async (config, input) => {
      const x = schema.parse(input);
      const source =
        x.graph === undefined
          ? await readBoundedFile(x.graph_path!, config.inputRoots, maxSourceBytes)
          : inlineSource(x.graph);
      const imported = readCanvasEditState(JSON.parse(source.bytes.toString('utf8')), source.sha256, {
        expected_canvas_id: x.expected_canvas_id,
        expected_project_id: x.expected_project_id,
        expected_revision: x.expected_revision,
      });
      if (imported.source_format !== 'canvas_response')
        throw new TripoError(
          'INVALID_INPUT',
          'Whole-project duplication requires an exact GetCanvas response, not an edited graph or SaveCanvas input.',
        );
      const target = await localTarget(config.outputDir, x.destination_path, 'json');
      const plan = planCanvasDuplicate(imported.state.graph, x.name);
      const bytes = Buffer.from(JSON.stringify(plan.request, null, 2) + '\n');
      if (bytes.length > maxRequestBytes)
        throw new TripoError(
          'COPY_REQUEST_TOO_LARGE',
          'The complete copy request exceeds the 1 MiB CLI/MCP input limit; no plan file was saved. Source metadata may be larger, but the copy operations must fit in one request.',
          'not_submitted',
          { request_bytes: bytes.length, max_request_bytes: maxRequestBytes },
        );
      return {
        ...(await publishLocal(target, bytes, 'json')),
        source: { ...plan.source, sha256: source.sha256 },
        destination_project_id: plan.request.projectId,
        operations: plan.request.ops.length,
        node_ids: plan.node_ids,
        edge_ids: plan.edge_ids,
        source_asset_references: plan.source_asset_references,
        request: plan.request,
        remote_submitted: false,
        copy_verified: false,
        next_action:
          'Submit the returned request once with ai_modeling_canvas_duplicate, or use the saved JSON with canvas duplicate --input. Read the destination project and Canvas to verify topology and new asset identities; never regenerate or replay an unknown write automatically.',
      };
    },
  },
];
