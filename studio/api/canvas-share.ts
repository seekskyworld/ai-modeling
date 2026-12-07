/** Compose the observed Canvas share route without publishing or testing guest access. */
import { z } from 'zod';
import { id } from '../contracts/primitives.ts';
import { object, TripoError } from '../contracts/errors.ts';
import { CanvasClient, bindCanvasAccount } from './canvas-client.ts';
import type { StudioClient } from './client.ts';

const projectId = id.refine((value) => value !== '.' && value !== '..', 'Select an exact project ID.');
const visibility = z.enum(['VISIBILITY_PRIVATE', 'VISIBILITY_PUBLIC', 'VISIBILITY_SHAREABLE']);
export const canvasShareLinkSchema = z
  .object({
    projectId,
    locale: z.enum(['en', 'zh']).default('en').describe('Language of the observed Studio share page.'),
  })
  .strict();

function projectSnapshot(response: unknown, expectedProject: string) {
  const project = object(object(response).project);
  const parsedVisibility = visibility.safeParse(project.visibility);
  if (
    project.projectId !== expectedProject ||
    !id.safeParse(project.canvasId).success ||
    !parsedVisibility.success
  )
    throw new TripoError(
      'CONTRACT_CHANGED',
      'Canvas project identity, Canvas ID or sharing visibility is missing or unrecognized.',
    );
  return {
    project_id: expectedProject,
    canvas_id: project.canvasId as string,
    visibility: parsedVisibility.data,
  };
}

function privateAssetCount(response: unknown): number | null {
  const value = object(response).privateAssetCount;
  // A missing preview count stays unknown. Proto JSON may encode a count as a
  // decimal string; never coerce null, booleans or an invalid number to zero.
  if (value === undefined || value === null) return null;
  const count = typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new TripoError('CONTRACT_CHANGED', 'Canvas share preview returned an invalid private-asset count.');
  return count;
}

export async function inspectCanvasShareLink(
  studio: StudioClient,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = canvasShareLinkSchema.parse(input);
  const bound = bindCanvasAccount(studio);
  const client = new CanvasClient(bound);
  const readProject = async () => {
    const response = await client.call('/tripo.canvas.api.agent.ProjectService/GetProject', {
      projectId: x.projectId,
    });
    bound.credentials.load();
    return projectSnapshot(response, x.projectId);
  };
  const before = await readProject();
  const preview = await client.call('/tripo.canvas.api.agent.ProjectService/PreviewProjectShare', {
    projectId: x.projectId,
  });
  bound.credentials.load();
  const privateCount = privateAssetCount(preview);
  const after = await readProject();
  if (before.canvas_id !== after.canvas_id || before.visibility !== after.visibility)
    throw new TripoError('CANVAS_CHANGED', 'Canvas sharing identity or visibility changed while reading.');
  bound.credentials.load();

  // The webpage builds this route from projectId, not canvasId. Referral and
  // campaign query parameters are optional tracking and are deliberately absent.
  return {
    ...after,
    locale: x.locale,
    url: `https://studio.tripo3d.ai/${x.locale}/canvas/share/${encodeURIComponent(x.projectId)}`,
    url_source: 'local_webpage_route',
    access_state:
      after.visibility === 'VISIBILITY_PRIVATE' ? 'blocked_private' : 'configured_for_link_access',
    private_asset_count: privateCount,
    guest_access_verified: false,
    visibility_changed: false,
    read_only: true,
  };
}
