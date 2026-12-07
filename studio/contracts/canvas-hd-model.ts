/** H3.5 parameters verified in Canvas ToolService/ListTools, registry 2026.11.23-01. */
import { z } from 'zod';
import { TripoError } from './errors.ts';
import { H35_MODEL } from './model-policy.ts';

export const CANVAS_H35_MODEL = H35_MODEL;

// Registry defaults only validate omitted controls; never fill or rewrite the saved graph or intent.
const h35 = z
  .object({
    model_version: z.literal(CANVAS_H35_MODEL),
    face_limit: z.number().int().min(20000).max(5000000).default(5000000),
    geometry_quality: z.enum(['original', 'detailed']).default('detailed'),
    quad: z.literal(false).default(false),
    texture: z.boolean(),
    pbr: z.boolean().optional(),
    delight: z.boolean().optional(),
    generate_parts: z.boolean().optional(),
    segmentation_granularity: z.enum(['simple', 'balanced', 'detailed']).optional(),
    texture_alignment: z.enum(['original_image', 'geometry']).optional(),
    texture_quality: z.enum(['standard', 'detailed', 'extreme']).optional(),
  })
  .passthrough()
  .refine((x) => x.geometry_quality !== 'original' || x.face_limit <= 2000000, {
    path: ['face_limit'],
    message: 'Canvas H3.5 original geometry supports at most 2000000 faces; select an explicit face_limit.',
  });

export function validateCanvasH35Parameters(input: Record<string, unknown>): void {
  const parsed = h35.safeParse(input);
  if (!parsed.success)
    throw new TripoError(
      'INVALID_INPUT',
      `Invalid Canvas H3.5 parameters: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      'not_submitted',
    );
}
