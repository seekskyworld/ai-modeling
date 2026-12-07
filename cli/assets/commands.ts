/** Expose the same website inventory as ai_modeling_assets_list through ordinary CLI flags. */
import type { Command } from 'commander';
import type { CommandContext } from '../compat/support.ts';
import { assetsListSchema, listAssets } from './list.ts';
import {
  assetGroupAssetsSchema,
  assetGroupCreateSchema,
  assetGroupListSchema,
  assetGroupRenameSchema,
  assetGroupSetSchema,
  createAssetGroup,
  listAssetGroupAssets,
  listAssetGroups,
  renameAssetGroup,
  setAssetGroup,
} from './groups.ts';

export function registerAssets(program: Command, context: Pick<CommandContext, 'emit' | 'usingApp'>): void {
  const assets = program
    .command('assets')
    .description('inspect existing Studio models and images, including assets created on the website');
  assets
    .command('list')
    .description('list account assets; follow next_offset to read another page')
    .option('--kind <kind>', 'model or image', 'model')
    .option('--offset <n>', 'first asset offset, from 0 to 1000000', Number, 0)
    .option('--limit <n>', 'assets per page, from 1 to 100', Number, 20)
    .addHelpText(
      'after',
      '\nImage outputs include their indices for studio asset-download and asset-download-batch. Use studio image-get for the exact output keys required by image-delete.\n',
    )
    .action(async (options: { kind: string; offset: number; limit: number }) => {
      // Invalid input must fail before creating account services or opening the credential store.
      // `globals()` adds presentation/profile flags to every nested command. Keep those
      // flags out of the strict business schema; they affect output/auth selection only.
      const input = assetsListSchema.parse({
        kind: options.kind,
        offset: options.offset,
        limit: options.limit,
      });
      context.emit(await context.usingApp(async (app) => await listAssets(app.studio, input)));
    });

  assets
    .command('groups')
    .description('list local asset-library groups for the authenticated Studio account')
    .option('--search <text>', 'case-insensitive group name filter', '')
    .option('--offset <n>', 'first group offset', Number, 0)
    .option('--limit <n>', 'groups per page, from 1 to 200', Number, 100)
    .option('--include-empty', 'include groups with no current assets', true)
    .option('--no-include-empty', 'hide groups with no current assets')
    .option('--refresh', 'refresh account asset pages before counting groups')
    .action(async (options: Record<string, unknown>) => {
      const input = assetGroupListSchema.parse({
        search: options.search,
        offset: options.offset,
        limit: options.limit,
        include_empty: options.includeEmpty,
        refresh: options.refresh,
      });
      context.emit(
        await context.usingApp(async (app) => await listAssetGroups(app.service, app.studio, input)),
      );
    });

  assets
    .command('group-assets <group_id>')
    .description('list members of a local asset group; use ungrouped for loose assets')
    .option('--type <type>', 'all, model or image', 'all')
    .option('--search <text>', 'case-insensitive asset name/prompt filter', '')
    .option('--offset <n>', 'first member offset', Number, 0)
    .option('--limit <n>', 'members per page, from 1 to 200', Number, 100)
    .option('--refresh', 'refresh account asset pages before reading members')
    .action(async (groupId: string, options: Record<string, unknown>) => {
      const input = assetGroupAssetsSchema.parse({
        group_id: groupId,
        type: options.type,
        search: options.search,
        offset: options.offset,
        limit: options.limit,
        refresh: options.refresh,
      });
      context.emit(
        await context.usingApp(async (app) => await listAssetGroupAssets(app.service, app.studio, input)),
      );
    });

  assets
    .command('group-create <name>')
    .description('create or reuse a local asset group and optionally assign selected assets')
    .option('--assets <json>', 'asset references JSON array, e.g. [{"project_id":"..."}]', '[]')
    .action(async (groupName: string, options: { assets: string }) => {
      let selected: unknown;
      try {
        selected = JSON.parse(options.assets);
      } catch {
        throw new Error('--assets must be a JSON array.');
      }
      const input = assetGroupCreateSchema.parse({ name: groupName, assets: selected });
      context.emit(
        await context.usingApp(async (app) => await createAssetGroup(app.service, app.studio, input)),
      );
    });

  assets
    .command('group-set <group_id>')
    .description('move selected assets to a local group; use --ungroup to remove membership')
    .requiredOption('--assets <json>', 'asset references JSON array')
    .option('--ungroup', 'remove membership instead of assigning a group')
    .action(async (groupId: string, options: { assets: string; ungroup?: boolean }) => {
      let selected: unknown;
      try {
        selected = JSON.parse(options.assets);
      } catch {
        throw new Error('--assets must be a JSON array.');
      }
      const input = assetGroupSetSchema.parse({
        group_id: options.ungroup ? null : groupId,
        assets: selected,
      });
      context.emit(
        await context.usingApp(async (app) => await setAssetGroup(app.service, app.studio, input)),
      );
    });

  assets
    .command('group-rename <group_id> <name>')
    .description('rename a local asset group while retaining its ID and members')
    .action(async (groupId: string, groupName: string) => {
      const input = assetGroupRenameSchema.parse({ group_id: groupId, name: groupName });
      context.emit(await context.usingApp(async (app) => await renameAssetGroup(app.service, input)));
    });
}
