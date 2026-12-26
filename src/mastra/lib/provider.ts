import { z } from 'zod';
import { env } from '@/env';
import { getMastra } from '../chat/mastra-instance';
import { type ModelProvider, modelProviderSchema } from '../types/provider';
import { logger } from './logger';

const providerThreadId = 'gorkie:preferred-provider';
const providerType = 'gorkie:provider';
const storedProviderSchema = z.object({ provider: modelProviderSchema });

// Mastra's threadState domain persists in Postgres, while Chat SDK's state is
// in-process only. One process serves Slack, so a successful read or write is
// cached until the next write.
let cached: ModelProvider | undefined;

async function stateStore() {
  const store = await getMastra().getStorage()?.getStore('threadState');
  if (!store) {
    throw new Error('The threadState storage domain is not configured.');
  }
  return store;
}

async function preferredProvider(): Promise<ModelProvider> {
  if (cached) {
    return cached;
  }
  try {
    const store = await stateStore();
    const stored = await store.getState({
      threadId: providerThreadId,
      type: providerType,
    });
    if (stored === undefined || stored === null) {
      cached = 'commandcode';
      return cached;
    }
    const parsed = storedProviderSchema.safeParse(stored);
    if (!parsed.success) {
      logger.warn('[provider] stored preference is invalid, using default', {
        stored,
      });
      return 'commandcode';
    }
    cached = parsed.data.provider;
    return cached;
  } catch (error) {
    logger.error('[provider] failed to read preferred provider', { error });
    return 'commandcode';
  }
}

export async function currentProvider(): Promise<ModelProvider> {
  const provider = await preferredProvider();
  return provider === 'deepseek' && !env.DEEPSEEK_API_KEY
    ? 'commandcode'
    : provider;
}

export async function saveProviderPreference({
  provider,
}: {
  provider: ModelProvider;
}): Promise<void> {
  const store = await stateStore();
  await store.setState({
    threadId: providerThreadId,
    type: providerType,
    value: { provider },
  });
  cached = provider;
}
