/**
 * Build one bounded, read-only Canvas snapshot for agents.
 *
 * The webpage normally reads the graph, tool directory and node state in
 * separate requests before deciding what to do. Keep that orchestration in
 * the CLI so MCP/Skills callers receive the same identities and do not need
 * to guess a command from a node label.
 */
import { z } from 'zod';
import { id } from '../contracts/primitives.ts';
import { array, object, sanitize, text, TripoError } from '../contracts/errors.ts';
import { CanvasClient, bindCanvasAccount } from './canvas-client.ts';
import { canvasToolCoverage } from './canvas-capabilities.ts';
import type { StudioClient } from './client.ts';

export const canvasContextSchema = z
  .object({
    canvasId: id,
    nodeIds: z
      .array(id)
      .max(100)
      .refine((values) => new Set(values).size === values.length, 'nodeIds must be unique.')
      .default([]),
    includeTools: z.boolean().default(true),
  })
  .strict();

interface NodeSummary {
  node_id: string;
  type: string | null;
  name: string | null;
  status: string | null;
  asset_count: number;
  has_input_mount: boolean;
}

type RecordValue = Record<string, unknown>;

function records(value: unknown, field: string, maximum: number): RecordValue[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    value.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  )
    throw new TripoError('CONTRACT_CHANGED', `Canvas context ${field} are unavailable or exceed the limit.`);
  return value as RecordValue[];
}

function unique(records: RecordValue[], field: string): void {
  const ids = records.map((row) => row[field]);
  if (ids.some((value) => !id.safeParse(value).success) || new Set(ids).size !== ids.length)
    throw new TripoError('CONTRACT_CHANGED', `Canvas context ${field} identities are missing or duplicated.`);
}

function nodeSummary(node: RecordValue, run: RecordValue | undefined): NodeSummary {
  const assets = array(node.nodeAssets);
  const inputMount = array(node.inputMount);
  return {
    node_id: text(node.id),
    type: text(node.type) || null,
    name: text(node.name) || null,
    // GetCanvas returns current execution state separately from saved nodes.
    // Saved node metadata or old assets cannot substitute for a missing nodeRun.
    status: text(run?.status) || null,
    asset_count: assets.length,
    has_input_mount: inputMount.length > 0,
  };
}

function recommendation(node: NodeSummary, canvasId: string): Record<string, unknown> | undefined {
  const status = (node.status ?? '').replace(/^NODE_STATUS_/, '');
  const audit = `ai-modeling canvas audit --canvas-id=${canvasId} --node-ids '["${node.node_id}"]'`;
  if (status === 'FAILED') {
    return {
      node_id: node.node_id,
      action: 'inspect_failure',
      command: audit,
      reason: 'Read the exact node/run/asset state before deciding whether a retry is eligible.',
    };
  }
  if (['RUNNING', 'PROCESSING', 'QUEUED', 'PENDING', 'STOPPING', 'CANCELLING'].includes(status)) {
    return {
      node_id: node.node_id,
      action: 'inspect_running',
      command: audit,
      reason:
        'Read the exact current run before waiting or preparing cancellation. A turn-stop-plan requires a separately verified turn_id; a node run alone does not identify a chat turn.',
    };
  }
  if (status === 'AWAITING_INPUT') {
    return {
      node_id: node.node_id,
      action: 'inspect_inputs',
      command: `ai-modeling canvas run-check --canvas-id=${canvasId} --node-ids '["${node.node_id}"]'`,
      reason: 'Check exact inputs and ports before saving or starting a paid run.',
    };
  }
  if (['AWAITING_CHOICE', 'WAITING_REVIEW', 'WAITING_FOR_USER'].includes(status))
    return {
      node_id: node.node_id,
      action: 'inspect_waiting',
      command: audit,
      reason: 'Read the exact choice, review or user-input state; do not start another run to answer it.',
    };
  if (node.asset_count > 0) {
    return {
      node_id: node.node_id,
      action: 'audit_output',
      command: audit,
      reason: 'Verify the selected output and provenance before downloading or chaining it.',
    };
  }
  return undefined;
}

export async function inspectCanvasContext(
  studio: StudioClient,
  requested: unknown,
  graphTypes: readonly string[],
): Promise<Record<string, unknown>> {
  const input = canvasContextSchema.parse(requested);
  const bound = bindCanvasAccount(studio);
  const client = new CanvasClient(bound);
  const graph = object(
    await client.call('/tripo.canvas.api.agent.CanvasService/GetCanvas', { canvasId: input.canvasId }),
  );
  const canvas = object(graph.canvas);
  if (text(canvas.canvasId) !== input.canvasId)
    throw new TripoError('CANVAS_CHANGED', 'Canvas context response does not match the requested Canvas.');
  if (!id.safeParse(canvas.projectId).success || !/^\d+$/.test(text(canvas.revision)))
    throw new TripoError('CONTRACT_CHANGED', 'Canvas context project identity or revision is unavailable.');
  const savedNodes = records(graph.nodes, 'nodes', 1000);
  const edges = records(graph.edges, 'edges', 4000);
  const runs = graph.nodeRuns === undefined ? [] : records(graph.nodeRuns, 'node runs', 1000);
  unique(savedNodes, 'id');
  unique(edges, 'id');
  unique(runs, 'nodeId');
  const known = new Set(savedNodes.map((node) => node.id));
  if (runs.some((run) => !known.has(run.nodeId)))
    throw new TripoError('CONTRACT_CHANGED', 'Canvas context returned a run for an unknown node.');
  const runsByNode = new Map(runs.map((run) => [run.nodeId, run]));
  const nodes = savedNodes.map((node) => nodeSummary(node, runsByNode.get(node.id)));
  const byId = new Map(nodes.map((node) => [node.node_id, node]));
  const selectedIds = input.nodeIds.length ? input.nodeIds : nodes.map((node) => node.node_id);
  if (selectedIds.length > 100)
    throw new TripoError('CONTEXT_SCOPE_REQUIRED', 'Select at most 100 exact nodeIds for Canvas context.');
  const selected = selectedIds.map((nodeId) => {
    const node = byId.get(nodeId);
    if (!node)
      throw new TripoError('CANVAS_CHANGED', `Canvas node ${nodeId} is missing from the current snapshot.`);
    return node;
  });

  const result: Record<string, unknown> = {
    source: 'webpage',
    read_only: true,
    canvas: {
      canvas_id: input.canvasId,
      project_id: text(canvas.projectId) || null,
      revision: text(canvas.revision) || null,
      node_count: nodes.length,
      edge_count: edges.length,
    },
    nodes: selected,
    recommendations: selected.map((node) => recommendation(node, input.canvasId)).filter(Boolean),
    next_steps: [
      'ai-modeling canvas tools',
      `ai-modeling canvas get --canvas-id=${input.canvasId}`,
      `ai-modeling canvas audit --canvas-id=${input.canvasId}${selectedIds.length ? ` --node-ids '${JSON.stringify(selectedIds)}'` : ''}`,
    ],
  };
  if (input.includeTools) {
    const tools = await client.call('/tripo.canvas.api.agent.ToolService/ListTools', {});
    result.tools = canvasToolCoverage(tools, graphTypes);
  }
  bound.credentials.load();
  return object(sanitize(result));
}
