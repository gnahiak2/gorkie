import { randomUUID } from 'node:crypto';
import type { ModelWithRetries } from '@mastra/core/agent';
import {
  ModelsDevGateway,
  type OpenAICompatibleConfig,
  PROVIDER_REGISTRY,
} from '@mastra/core/llm';
import {
  MASTRA_THREAD_ID_KEY,
  type RequestContext,
} from '@mastra/core/request-context';
import { env } from '@/env';
import { channelContext } from './lib/context';
import { currentProvider } from './lib/provider';
import { recallModel, slugOf } from './lib/working-model';
import type { ModelProvider } from './types';

// CommandCode's Provider API answers 400 `session_id_required` to a request
// without this header from 2026-12-23 00:00 UTC, and requests that share a
// value share a prompt cache. One Slack thread is one conversation. A call
// with no thread in its context, such as a tool's one-shot summary, gets a
// fresh value, which is still accepted.
export function sessionHeaders({
  requestContext,
}: {
  requestContext?: RequestContext;
}): Record<string, string> {
  const { threadId } = channelContext(requestContext);
  const memoryThreadId = requestContext?.get(MASTRA_THREAD_ID_KEY);
  return {
    'CommandCode-Session-Id':
      threadId ??
      (typeof memoryThreadId === 'string' ? memoryThreadId : randomUUID()),
  };
}

function modelSlug(entry: ModelWithRetries): string | undefined {
  const { model } = entry;
  if (typeof model === 'string') {
    return slugOf(model);
  }
  if (
    typeof model === 'object' &&
    model !== null &&
    'modelId' in model &&
    typeof model.modelId === 'string'
  ) {
    return slugOf(model.modelId);
  }
}

function orderCommandCode({
  lastWorkingSlug,
  models,
}: {
  lastWorkingSlug?: string;
  models: ModelWithRetries[];
}): ModelWithRetries[] {
  if (!lastWorkingSlug) {
    return models;
  }
  const matches: ModelWithRetries[] = [];
  const rest: ModelWithRetries[] = [];
  for (const entry of models) {
    const slug = modelSlug(entry);
    const same =
      slug === lastWorkingSlug ||
      slug?.endsWith(`/${lastWorkingSlug}`) ||
      lastWorkingSlug.endsWith(`/${slug}`);
    (slug && same ? matches : rest).push(entry);
  }
  return matches.length ? [...matches, ...rest] : models;
}

function commandCodeModels(): ModelWithRetries[] {
  return [
    {
      model: 'commandcode/deepseek/deepseek-v4.1-flash',
      maxRetries: 3,
      headers: sessionHeaders,
    },
    {
      model: 'commandcode/google/gemini-3.5-flash',
      maxRetries: 3,
      headers: sessionHeaders,
    },
  ];
}

export function modelLadder({
  deepseekApiKey,
  lastWorkingSlug,
  provider,
}: {
  deepseekApiKey?: string;
  lastWorkingSlug?: string;
  provider: ModelProvider;
}): ModelWithRetries[] {
  const commandCode = orderCommandCode({
    lastWorkingSlug,
    models: commandCodeModels(),
  });
  // The direct DeepSeek entry carries no headers: the session header holds a
  // Slack thread id and must not be sent to DeepSeek.
  const deepseek: ModelWithRetries[] = deepseekApiKey
    ? [
        {
          model: { id: 'deepseek/deepseek-flash', apiKey: deepseekApiKey },
          maxRetries: 3,
        },
      ]
    : [];
  return provider === 'deepseek' && deepseek.length > 0
    ? [...deepseek, ...commandCode]
    : [...commandCode, ...deepseek];
}

async function currentLadder(): Promise<ModelWithRetries[]> {
  const [provider, lastWorkingSlug] = await Promise.all([
    currentProvider(),
    recallModel(),
  ]);
  return modelLadder({
    deepseekApiKey: env.DEEPSEEK_API_KEY,
    lastWorkingSlug,
    provider,
  });
}

export const agentModel = currentLadder;
export const summarizer = currentLadder;

// `chat/gate.ts` hands the model straight to `ai`'s `generateText`, which cannot
// call Mastra's router wrapper (its doGenerate hands back a stream) or the AI SDK
// v4 models from Mastra's vendored provider types, so resolve the raw v2/v3 one.
const modelsDev = new ModelsDevGateway(PROVIDER_REGISTRY);

// Mastra's registry entry for `deepseek` resolves to its vendored AI SDK v4
// model, which `ai`'s generateText cannot take. Registering the same endpoint
// under another provider id takes the gateway's OpenAI-compatible path, which
// returns a v3 model.
const deepseekModelsDev = new ModelsDevGateway({
  'deepseek-openai': {
    url: 'https://api.deepseek.com',
    apiKeyEnvVar: 'DEEPSEEK_API_KEY',
    name: 'DeepSeek',
    models: ['deepseek-flash'],
    gateway: 'models.dev',
  },
});

export async function gate() {
  const provider = await currentProvider();
  if (provider === 'deepseek' && env.DEEPSEEK_API_KEY) {
    const model = await deepseekModelsDev.resolveLanguageModel({
      providerId: 'deepseek-openai',
      modelId: 'deepseek-flash',
      apiKey: env.DEEPSEEK_API_KEY,
    });
    if (model.specificationVersion === 'v4') {
      throw new Error(
        'DeepSeek gate model resolved to an AI SDK v4 model, which ai cannot call'
      );
    }
    return { model, provider: 'deepseek' };
  }
  const model = await modelsDev.resolveLanguageModel({
    providerId: 'commandcode',
    modelId: 'deepseek/deepseek-v4.1-flash',
    apiKey: env.CMD_API_KEY,
  });
  if (model.specificationVersion === 'v4') {
    throw new Error(
      'CommandCode gate model resolved to an AI SDK v4 model, which ai cannot call'
    );
  }
  return { model, provider: 'commandcode' };
}

// Title generation takes one model, not a fallback ladder, so the header
// rides on the router config instead of a ladder entry.
export const titleModel = async ({
  requestContext,
}: {
  requestContext: RequestContext;
}): Promise<OpenAICompatibleConfig> => {
  const provider = await currentProvider();
  if (provider === 'deepseek' && env.DEEPSEEK_API_KEY) {
    return {
      id: 'deepseek/deepseek-flash',
      apiKey: env.DEEPSEEK_API_KEY,
    };
  }
  return {
    id: 'commandcode/deepseek/deepseek-v4.1-flash',
    headers: sessionHeaders({ requestContext }),
  };
};
