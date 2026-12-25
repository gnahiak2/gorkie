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
import { recallModel, slugOf } from './lib/working-model';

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

async function preferLastWorking(
  models: ModelWithRetries[]
): Promise<ModelWithRetries[]> {
  const lastGoodSlug = await recallModel();
  if (!lastGoodSlug) {
    return models;
  }
  const matches: ModelWithRetries[] = [];
  const rest: ModelWithRetries[] = [];
  for (const entry of models) {
    const slug = modelSlug(entry);
    const same =
      slug === lastGoodSlug ||
      slug?.endsWith(`/${lastGoodSlug}`) ||
      lastGoodSlug.endsWith(`/${slug}`);
    (slug && same ? matches : rest).push(entry);
  }
  return matches.length ? [...matches, ...rest] : models;
}

// DeepSeek's own API, the last rung: reached only when every CommandCode entry
// has failed, as when its credit runs out. It is a router config so the key
// comes from `env`, and `modelSlug` reads nothing from it, so
// `preferLastWorking` never moves it ahead of CommandCode.
const directDeepSeek: ModelWithRetries[] = env.DEEPSEEK_API_KEY
  ? [
      {
        model: { id: 'deepseek/deepseek-flash', apiKey: env.DEEPSEEK_API_KEY },
        maxRetries: 3,
      },
    ]
  : [];

const agentModels: ModelWithRetries[] = [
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
  ...directDeepSeek,
];

export const agentModel = () => preferLastWorking(agentModels);

// `chat/gate.ts` hands the model straight to `ai`'s `generateText`, which cannot
// call Mastra's router wrapper (its doGenerate hands back a stream) or the AI SDK
// v4 models from Mastra's vendored provider types, so resolve the raw v2/v3 one.
const modelsDev = new ModelsDevGateway(PROVIDER_REGISTRY);

export async function gate() {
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
  return model;
}

export const summarizer: ModelWithRetries[] = [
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
  ...directDeepSeek,
];

// Title generation takes one model, not a fallback ladder, so the header
// rides on the router config instead of a ladder entry.
export const titleModel = ({
  requestContext,
}: {
  requestContext: RequestContext;
}): OpenAICompatibleConfig => ({
  id: 'commandcode/deepseek/deepseek-v4.1-flash',
  headers: sessionHeaders({ requestContext }),
});
