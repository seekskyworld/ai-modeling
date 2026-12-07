/** Delete only the caller-selected image outputs after reading their exact asset and storage keys. */
import { z } from 'zod';
import type { StudioClient } from './client.ts';
import { id } from '../contracts/primitives.ts';
import { object, TripoError } from '../contracts/errors.ts';

const key = z.string().min(1).max(2048);
export const imageDeleteSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            asset_id: id,
            keys: z
              .array(key)
              .max(100)
              .refine((keys) => new Set(keys).size === keys.length, 'Output keys must be unique.'),
          })
          .strict(),
      )
      .min(1)
      .max(100)
      .refine(
        (items) => new Set(items.map((item) => item.asset_id)).size === items.length,
        'Image asset IDs must be unique.',
      ),
  })
  .strict();

export async function imageDeleteBody(
  client: StudioClient,
  input: unknown,
): Promise<z.infer<typeof imageDeleteSchema>> {
  const x = imageDeleteSchema.parse(input);
  for (const item of x.items) {
    const detail = object(
      await client.request('POST', '/v2/studio/image/get_image_asset', { asset_id: item.asset_id }),
    );
    client.credentials.load();
    if (detail.asset_id !== item.asset_id)
      throw new TripoError(
        'CONTRACT_CHANGED',
        'The image detail did not match the selected asset.',
        'not_submitted',
      );
    const data = object(detail.output).data;
    if (!Array.isArray(data) || data.length > 100)
      throw new TripoError(
        'CONTRACT_CHANGED',
        'The current image output list could not be verified.',
        'not_submitted',
      );
    const keys = new Set<string>();
    for (const entry of data) {
      const parsed = key.safeParse(object(entry).key);
      if (!parsed.success || keys.has(parsed.data))
        throw new TripoError(
          'CONTRACT_CHANGED',
          'The image returned invalid or duplicate output keys.',
          'not_submitted',
        );
      keys.add(parsed.data);
    }
    if ((!item.keys.length && keys.size > 0) || item.keys.some((selected) => !keys.has(selected)))
      throw new TripoError(
        'ASSET_CHANGED',
        'Read image-get again and select exact current output keys before deleting.',
        'not_submitted',
      );
  }
  return x;
}
