/** 贴图增强只检查当前来源的明确事实；历史回执恢复不进入新提交校验。 */
import { object, TripoError } from '../contracts/errors.ts';

export function assertTextureSource(input: Record<string, unknown>, detail: Record<string, unknown>): void {
  if (!['pbr', 'upscale'].includes(String(input.action))) return;
  const operator = object(detail.operator);
  const flags = { ...detail, ...object(operator.metadata), ...operator };
  if (flags.is_textured === false)
    throw new TripoError(
      'TEXTURE_REQUIRED',
      'PBR generation and texture upscale require an existing texture. Texture the model first.',
      'not_submitted',
    );
  if (input.action !== 'upscale') return;
  // 保留旧归一化默认值及其任务指纹；新提交不能把 standard 静默改成收费不同的目标。
  if (!['detailed', 'ultra'].includes(String(input.texture_quality)))
    throw new TripoError(
      'INVALID_INPUT',
      'Texture upscale requires an explicit texture_quality=detailed (4K) or ultra (8K). Standard is not an upscale target.',
      'not_submitted',
    );
  // 未知质量不靠历史操作参数推断：旧的 texture_model 记录可能已被后续加工替换。
  if (flags.is_ultra_textured === true && input.texture_quality === 'detailed')
    throw new TripoError(
      'STUDIO_CAPABILITY_UNAVAILABLE',
      'This model already has an 8K texture. Use texture_quality=ultra to regenerate at 8K; texture upscale cannot reduce it to 4K.',
      'not_submitted',
    );
}
