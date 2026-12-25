import { env } from '@/env';
import { logger } from '../../lib/logger';
import { currentProvider, saveProviderPreference } from '../../lib/provider';
import { modelProviderSchema, type SharedCommand } from '../../types';
import { isModerator } from '../moderation/gate';

export const provider: SharedCommand = async ({ args, prefix, userId }) => {
  if (!isModerator(userId)) {
    return 'Only Kumo moderators can do that.';
  }
  const requested = args.trim().toLowerCase();
  if (!requested) {
    const active = await currentProvider();
    return `The preferred chat model provider is ${active}. Use \`${prefix}provider commandcode\` or \`${prefix}provider deepseek\` to switch.`;
  }
  const parsed = modelProviderSchema.safeParse(requested);
  if (!parsed.success) {
    return `Usage: \`${prefix}provider [commandcode|deepseek]\``;
  }
  const next = parsed.data;
  if (next === 'deepseek' && !env.DEEPSEEK_API_KEY) {
    return 'DEEPSEEK_API_KEY is not set, so the provider was not changed.';
  }
  try {
    await saveProviderPreference({ provider: next });
  } catch (error) {
    logger.error('[commands] failed to save provider preference', {
      error,
      provider: next,
    });
    return "Couldn't save the provider preference, so it was not changed.";
  }
  return `Switched the chat model provider to ${next}.`;
};
