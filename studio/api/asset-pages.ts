/** Validate account-bound inventory pages before exposing stable selection identities. */
import type { StudioClient } from './client.ts';
import { modelAssetSummary } from './asset-summary.ts';
import { object, TripoError } from '../contracts/errors.ts';
import { id } from '../contracts/primitives.ts';

export function validateAssetPagination(offset: number, limit: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1000000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new TripoError(
      'INVALID_INPUT',
      'Asset pagination requires an offset from 0 to 1000000 and a limit from 1 to 100.',
    );
}

export async function bindAssetAccount(client: StudioClient): Promise<StudioClient> {
  let session = await client.session(false);
  if (!session?.accountRef) {
    await client.recoverAuthentication(
      new TripoError('AUTH_REQUIRED', 'Sign in to Studio before reading account assets.', 'not_submitted'),
      'before_request',
    );
    session = await client.session(false);
  }
  if (!session?.accountRef)
    throw new TripoError('AUTH_REQUIRED', 'No verified Studio account is available.', 'not_submitted');
  return client.forAccount(session.accountRef);
}

export function assetPageRows(
  value: unknown,
  limit: number,
  identity: 'id' | 'asset_id',
): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > limit)
    throw new TripoError('CONTRACT_CHANGED', 'Studio returned an invalid or oversized asset page.');
  const rows = value.map(object);
  const seen = new Set<string>();
  for (const row of rows) {
    const parsed = id.safeParse(row[identity]);
    if (!parsed.success || seen.has(parsed.data))
      throw new TripoError('CONTRACT_CHANGED', 'Studio returned missing or duplicate asset identities.');
    seen.add(parsed.data);
  }
  return rows;
}

export async function modelAssets(
  client: StudioClient,
  offset: number,
  limit: number,
): Promise<Record<string, unknown>> {
  validateAssetPagination(offset, limit);
  const bound = await bindAssetAccount(client);
  const data = object(
    await bound.request(
      'GET',
      `/v2/studio/assets/v2?asset_type=mine&offset=${offset}&size=${limit}&type=all`,
    ),
  );
  bound.credentials.load();
  const rows = assetPageRows(data.projects, limit, 'id');
  const total = data.total;
  const next = offset + rows.length;
  if (
    total !== undefined &&
    (typeof total !== 'number' ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      (rows.length > 0 && next > total) ||
      (rows.length === 0 && offset < total))
  )
    throw new TripoError('CONTRACT_CHANGED', 'Studio returned an invalid or inconsistent model total.');
  // Offset is a count of served records, not requested page capacity. With no total,
  // even a short page retains a continuation until an actual empty page is observed.
  return {
    assets: rows.map(modelAssetSummary),
    ...(total === undefined ? {} : { total }),
    next_offset: rows.length > 0 && (total === undefined || next < total) ? next : null,
  };
}
