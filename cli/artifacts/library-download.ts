/** 网页已有素材直接落盘，共用路径/格式/哈希验证；不把远端签名 URL 放入 CLI 或 MCP 输出。 */
import { existingArtifact, existingArtifactSchema } from '../../studio/api/existing-artifact.ts';
import type { StudioClient, Fetcher } from '../../studio/api/client.ts';
import { resolveDestination } from './destination.ts';
import { download } from './download.ts';
import { outputTarget, validateGlb } from '../../studio/files.ts';
import { lstat } from 'node:fs/promises';
import { array, errorResult, object, TripoError } from '../../studio/contracts/errors.ts';
import type { TaskService } from '../core/service.ts';
import { modelIO } from '../local/gltf.ts';
import { z } from 'zod';

/** Web asset-page batch export is a local orchestration of exact per-item downloads. */
export const existingArtifactBatchSchema = z
  .object({
    items: z.array(existingArtifactSchema).min(1).max(100),
    concurrency: z.number().int().min(1).max(8).default(4),
  })
  .strict();

export async function downloadAccountArtifacts(
  client: StudioClient,
  service: TaskService,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { items, concurrency } = existingArtifactBatchSchema.parse(input);
  const destinations = items.map((item) => item.destination_path);
  if (new Set(destinations).size !== destinations.length)
    throw new TripoError('INVALID_INPUT', 'Batch download destinations must be unique.');
  const targets = new Set<string>();
  for (const item of items) {
    const destination = await resolveDestination(service.config.outputDir, item.destination_path);
    const target = await outputTarget(destination.root, destination.relative);
    // Batch destinations must also be distinct on case-insensitive filesystems.
    // Conservatively reject case/Unicode aliases on every platform before fan-out.
    const key = target.normalize('NFC').toLowerCase();
    if (targets.has(key))
      throw new TripoError('INVALID_INPUT', 'Batch download destinations resolve to the same file.');
    targets.add(key);
  }
  const account = service.accountRef();
  const bound = client.forAccount(account);
  bound.credentials.load();

  const settled: Array<Record<string, unknown> | undefined> = Array.from({ length: items.length });
  let cursor = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        bound.credentials.load();
        if (service.accountRef() !== account)
          throw new TripoError('ACCOUNT_MISMATCH', 'The Studio account changed during the batch download.');
        settled[index] = {
          index,
          status: 'succeeded',
          result: await downloadAccountArtifact(bound, service, items[index]),
        };
      } catch (error) {
        settled[index] = { index, status: 'failed', error: errorResult(error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  const rows = settled as Array<Record<string, unknown>>;
  const succeeded = rows.filter((row) => row.status === 'succeeded').length;
  return {
    status: succeeded === rows.length ? 'success' : succeeded === 0 ? 'failed' : 'partial',
    requested: rows.length,
    succeeded,
    failed: rows.length - succeeded,
    items: rows,
    ...(succeeded === rows.length
      ? {}
      : { next_action: 'Inspect failed items and retry only with new destination paths.' }),
  };
}

/** 已由本CLI保存的UV候选优先通过任务恢复；网页已有候选仍走原生context只读接口。 */
export async function downloadAccountArtifact(
  client: StudioClient,
  service: TaskService,
  input: unknown,
): Promise<Record<string, unknown>> {
  const x = existingArtifactSchema.parse(input);
  if (x.kind === 'uv_layout') {
    const job = service.jobs.uvCandidate(service.accountRef(), x.id, x.current_operator_id!, x.operator_id!);
    if (job?.artifacts.some((a) => a.artifact_id === 'uv-layout'))
      return {
        kind: x.kind,
        source_id: x.id,
        operator_id: x.operator_id,
        ...(await service.download(job.job_id, 'uv-layout', x.destination_path)),
      };
  }
  return await downloadExistingArtifact(client, service.config.outputDir, x);
}
export async function downloadExistingArtifact(
  client: StudioClient,
  outputRoot: string,
  input: unknown,
  fetcher?: Fetcher,
): Promise<Record<string, unknown>> {
  const x = existingArtifactSchema.parse(input);
  const destination = await resolveDestination(outputRoot, x.destination_path);
  const target = await outputTarget(destination.root, destination.relative);
  const exists = await lstat(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    },
  );
  if (exists) throw new TripoError('OUTPUT_EXISTS', 'Destination already exists; choose a new path.');
  const source = await existingArtifact(client, x);
  const saved = await download(
    source.url,
    destination.root,
    destination.relative,
    source.format,
    fetcher,
    false,
    {
      contentHint: source.content_hint,
      ...(x.kind === 'motion' ? { validateBytes: validateMotionContent } : {}),
    },
  );
  return {
    kind: x.kind,
    source_id: source.source_id,
    ...(source.operator_id ? { operator_id: source.operator_id } : {}),
    ...(source.project_id ? { project_id: source.project_id } : {}),
    ...(source.canvas_id ? { canvas_id: source.canvas_id } : {}),
    ...(source.template_id ? { template_id: source.template_id } : {}),
    ...(source.node_id ? { node_id: source.node_id } : {}),
    ...(source.job_id ? { job_id: source.job_id } : {}),
    ...(source.representation ? { representation: source.representation } : {}),
    ...(source.input_metadata_scope ? { input_metadata_scope: source.input_metadata_scope } : {}),
    ...saved,
  };
}

/** retarget URL 仍须核实物含动作轨道；静态主骨架不能因 GLB 格式正确而冒充动作下载成功。 */
async function validateMotionContent(bytes: Buffer, format: string): Promise<void> {
  if (format !== 'glb')
    throw new TripoError('INVALID_ARTIFACT', 'Applied motion requires a verified animated GLB.');
  const model = validateGlb(bytes, true);
  const hasClip = array(model.animations)
    .map(object)
    .some((clip) => array(clip.channels).length > 0 && array(clip.samplers).length > 0);
  if (!hasClip)
    throw new TripoError('INVALID_ARTIFACT', 'The selected motion file has no animation channels.');
  try {
    const animations = (await (await modelIO()).readBinary(bytes)).getRoot().listAnimations();
    if (
      !animations.length ||
      animations.some(
        (clip) =>
          !clip.listChannels().length ||
          clip.listChannels().some((channel) => {
            const sampler = channel.getSampler();
            return (
              !channel.getTargetNode() ||
              !channel.getTargetPath() ||
              !sampler?.getInput()?.getCount() ||
              !sampler.getOutput()?.getCount()
            );
          }),
      )
    )
      throw new Error('Missing decoded animation tracks');
  } catch {
    throw new TripoError('INVALID_ARTIFACT', 'The selected motion file has no complete decoded animation.');
  }
}
