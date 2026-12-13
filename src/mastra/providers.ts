import type { ModelWithRetries } from '@mastra/core/agent';
import { ModelsDevGateway, PROVIDER_REGISTRY } from '@mastra/core/llm';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { env } from '@/env';
import { recallModel, slugOf } from './lib/working-model';

// No CommandCode model returns images, so the image tool keeps Hack Club.
const hackclub = createOpenRouter({
  apiKey: env.HACKCLUB_API_KEY,
  baseURL: 'https://ai.hackclub.com/proxy/v1',
});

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

const agentModels: ModelWithRetries[] = [
  { model: 'commandcode/deepseek/deepseek-v4.1-flash', maxRetries: 3 },
  { model: 'commandcode/google/gemini-3.5-flash', maxRetries: 3 },
];

export const agentModel = () => preferLastWorking(agentModels);

// `chat/gate.ts` hands the model straight to `ai`'s `generateText`, which cannot
// call Mastra's router wrapper (its doGenerate hands back a stream) or the AI SDK
// v4 models from Mastra's vendored provider types, so resolve the raw v2/v3 one.
const modelsDev = new ModelsDevGateway(PROVIDER_REGISTRY);

export async function gate() {
  const model = await modelsDev.resolveLanguageModel({
    providerId: 'commandcode',
    modelId: 'google/gemini-3.5-flash-lite',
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
  { model: 'commandcode/google/gemini-3.5-flash-lite', maxRetries: 3 },
  { model: 'commandcode/deepseek/deepseek-v4.1-flash', maxRetries: 3 },
];

export const images = {
  model: hackclub('google/gemini-3.1-flash-image', {
    extraBody: { modalities: ['image', 'text'] },
  }),
};
