/** 网页图片库按页读取；CLI 公开 offset 允许非整页位置，因此至多拼接两页后切片。 */
import { object, TripoError } from '../contracts/errors.ts';
import type { StudioClient } from './client.ts';
import { imageAssetSummary } from './asset-summary.ts';
import { assetPageRows, bindAssetAccount, validateAssetPagination } from './asset-pages.ts';

export async function imageAssets(
  client: StudioClient,
  offset: number,
  limit: number,
): Promise<Record<string, unknown>> {
  validateAssetPagination(offset, limit);
  const bound = await bindAssetAccount(client);
  const read = async (page: number) => {
    const data = object(
      await bound.request('POST', '/v2/studio/image/image_assets', {
        page_num: page,
        page_size: limit,
      }),
    );
    bound.credentials.load();
    return assetPageRows(data.assets, limit, 'asset_id');
  };
  const page = Math.floor(offset / limit) + 1;
  const skip = offset % limit;
  const first = await read(page);
  const last = skip > 0 && first.length === limit ? await read(page + 1) : first;
  const combined = first === last ? first : [...first, ...last];
  if (new Set(combined.map((asset) => asset.asset_id)).size !== combined.length)
    throw new TripoError(
      'ASSET_LIST_CHANGED',
      'Image pages overlap; refresh the listing before selecting assets.',
    );
  const assets = combined.slice(skip, skip + limit).map(imageAssetSummary);
  const more = combined.length > skip + limit || last.length === limit;
  return { assets, next_offset: assets.length > 0 && more ? offset + assets.length : null };
}
