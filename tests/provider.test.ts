import { describe, expect, test } from 'bun:test';
import type { ModelWithRetries } from '@mastra/core/agent';
import { provider as providerCommand } from '../src/mastra/chat/commands/provider';
import { modelLadder } from '../src/mastra/providers';

function modelId(entry: ModelWithRetries): string {
  const { model } = entry;
  if (typeof model === 'string') {
    return model;
  }
  if (
    typeof model === 'object' &&
    model !== null &&
    'id' in model &&
    typeof model.id === 'string'
  ) {
    return model.id;
  }
  throw new Error('Unexpected model configuration');
}

const prelude = `
const { Mastra } = await import('@mastra/core/mastra');
const { InMemoryStore } = await import('@mastra/core/storage');
const { setMastra } = await import('@/mastra/chat/mastra-instance');
const mastra = new Mastra({ storage: new InMemoryStore() });
setMastra(mastra);
const store = await mastra.getStorage()?.getStore('threadState');
if (!store) throw new Error('threadState store unavailable');
const modelId = (entry) =>
  typeof entry.model === 'string' ? entry.model : entry.model.id;
const report = (value) => console.log('RESULT:' + JSON.stringify(value));
`;

async function evaluate({
  deepseekKey = '',
  script,
}: {
  deepseekKey?: string;
  script: string;
}) {
  const child = Bun.spawn(['bun', '-e', `${prelude}${script}`], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, FORCE_COLOR: '0', DEEPSEEK_API_KEY: deepseekKey },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  const line = stdout
    .split('\n')
    .find((output) => output.startsWith('RESULT:'));
  return {
    code,
    result: line ? JSON.parse(line.slice('RESULT:'.length)) : undefined,
    stderr,
    stdout,
  };
}

const commandCodeIds = [
  'commandcode/deepseek/deepseek-v4.1-flash',
  'commandcode/google/gemini-3.5-flash',
];

describe('model ladders', () => {
  test('default order puts CommandCode first and DeepSeek last', () => {
    const ladder = modelLadder({
      deepseekApiKey: 'test-key',
      provider: 'commandcode',
    });
    expect(ladder.map(modelId)).toEqual([
      ...commandCodeIds,
      'deepseek/deepseek-flash',
    ]);
  });

  test('switching to DeepSeek puts it first with CommandCode after', () => {
    const ladder = modelLadder({
      deepseekApiKey: 'test-key',
      provider: 'deepseek',
    });
    expect(ladder.map(modelId)).toEqual([
      'deepseek/deepseek-flash',
      ...commandCodeIds,
    ]);
  });

  test('a missing DeepSeek key falls back to the CommandCode ladder', () => {
    const ladder = modelLadder({ provider: 'deepseek' });
    expect(ladder.map(modelId)).toEqual(commandCodeIds);
  });

  test('a last working model never moves ahead of the preferred provider', () => {
    const ladder = modelLadder({
      deepseekApiKey: 'test-key',
      lastWorkingSlug: 'google/gemini-3.5-flash',
      provider: 'deepseek',
    });
    expect(ladder.map(modelId)).toEqual([
      'deepseek/deepseek-flash',
      'commandcode/google/gemini-3.5-flash',
      'commandcode/deepseek/deepseek-v4.1-flash',
    ]);
  });

  test('a last working model reorders only the CommandCode entries', () => {
    const ladder = modelLadder({
      deepseekApiKey: 'test-key',
      lastWorkingSlug: 'google/gemini-3.5-flash',
      provider: 'commandcode',
    });
    expect(ladder.map(modelId)).toEqual([
      'commandcode/google/gemini-3.5-flash',
      'commandcode/deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-flash',
    ]);
  });

  test('DeepSeek entries carry no session headers', () => {
    const ladder = modelLadder({
      deepseekApiKey: 'test-key',
      provider: 'deepseek',
    });
    const deepseek = ladder.find(
      (entry) => modelId(entry) === 'deepseek/deepseek-flash'
    );
    expect(deepseek?.headers).toBeUndefined();
    for (const entry of ladder.filter(
      (candidate) => modelId(candidate) !== 'deepseek/deepseek-flash'
    )) {
      expect(typeof entry.headers).toBe('function');
    }
  });
});

describe('provider command', () => {
  for (const args of ['', 'deepseek', 'bogus']) {
    test(`refuses non-moderators for args "${args}"`, async () => {
      const reply = await providerCommand({
        args,
        isDM: false,
        prefix: '!',
        userId: 'U0ORDINARY',
      });
      expect(reply).toBe('Only Kumo moderators can do that.');
    });
  }

  test('shows usage for an unknown provider', async () => {
    const reply = await providerCommand({
      args: 'anthropic',
      isDM: false,
      prefix: '/kumo ',
      userId: 'U0MODERATOR',
    });
    expect(reply).toBe('Usage: `/kumo provider [commandcode|deepseek]`');
  });
});

describe('stored preference', () => {
  test('defaults to CommandCode and reports how to switch', async () => {
    const { code, result } = await evaluate({
      deepseekKey: 'test-key',
      script: `
const { currentProvider } = await import('@/mastra/lib/provider');
const { agentModel } = await import('@/mastra/providers');
const { provider: command } = await import('@/mastra/chat/commands/provider');
const reply = await command({ args: '', prefix: '!', userId: 'U0MODERATOR', isDM: false });
report({
  provider: await currentProvider(),
  ladder: (await agentModel()).map(modelId),
  reply,
});
`,
    });
    expect(code).toBe(0);
    expect(result).toMatchObject({
      ladder: [...commandCodeIds, 'deepseek/deepseek-flash'],
      provider: 'commandcode',
    });
    expect(result.reply).toContain('commandcode');
    expect(result.reply).toContain('!provider deepseek');
  });

  test('an invalid stored value falls back to CommandCode', async () => {
    const { code, result } = await evaluate({
      deepseekKey: 'test-key',
      script: `
store.getState = async () => ({ provider: 'bogus' });
const { currentProvider } = await import('@/mastra/lib/provider');
report({ provider: await currentProvider() });
`,
    });
    expect(code).toBe(0);
    expect(result).toEqual({ provider: 'commandcode' });
  });

  test('a failed read falls back to CommandCode without caching the failure', async () => {
    const { code, result } = await evaluate({
      deepseekKey: 'test-key',
      script: `
let failing = true;
store.getState = async () => {
  if (failing) throw new Error('read failed');
  return { provider: 'deepseek' };
};
const { currentProvider } = await import('@/mastra/lib/provider');
const fallback = await currentProvider();
failing = false;
const next = await currentProvider();
report({ fallback, next });
`,
    });
    expect(code).toBe(0);
    expect(result).toEqual({ fallback: 'commandcode', next: 'deepseek' });
  });

  test('switching changes every model consumer and leaves no header on DeepSeek', async () => {
    const { code, result } = await evaluate({
      deepseekKey: 'test-key',
      script: `
const { provider: command } = await import('@/mastra/chat/commands/provider');
const { currentProvider } = await import('@/mastra/lib/provider');
const { agentModel, gate, summarizer, titleModel } = await import('@/mastra/providers');
const { RequestContext } = await import('@mastra/core/request-context');
const requestContext = new RequestContext();
const switched = await command({ args: '  DeepSeek ', prefix: '!', userId: 'U0MODERATOR', isDM: false });
const deepseekProvider = await currentProvider();
const ladder = (await agentModel()).map((entry) => ({
  id: modelId(entry),
  hasHeaders: typeof entry.headers === 'function',
}));
const summary = (await summarizer()).map(modelId);
const deepseekTitle = await titleModel({ requestContext });
const deepseekGate = await gate();
const switchedBack = await command({ args: 'commandcode', prefix: '!', userId: 'U0MODERATOR', isDM: false });
const commandcodeTitle = await titleModel({ requestContext });
const commandcodeGate = await gate();
report({
  switched,
  deepseekProvider,
  ladder,
  summary,
  deepseekTitle: { id: deepseekTitle.id, hasHeaders: 'headers' in deepseekTitle },
  deepseekGate: {
    provider: deepseekGate.provider,
    modelId: deepseekGate.model.modelId,
    modelProvider: deepseekGate.model.provider,
    spec: deepseekGate.model.specificationVersion,
  },
  switchedBack,
  commandcodeProvider: await currentProvider(),
  commandcodeLadder: (await agentModel()).map(modelId),
  commandcodeTitle: {
    id: commandcodeTitle.id,
    hasHeaders: 'headers' in commandcodeTitle,
  },
  commandcodeGate: {
    provider: commandcodeGate.provider,
    modelId: commandcodeGate.model.modelId,
    spec: commandcodeGate.model.specificationVersion,
  },
});
`,
    });
    expect(code).toBe(0);
    expect(result.switched).toBe(
      'Switched the chat model provider to deepseek.'
    );
    expect(result.deepseekProvider).toBe('deepseek');
    expect(result.ladder).toEqual([
      { id: 'deepseek/deepseek-flash', hasHeaders: false },
      { id: 'commandcode/deepseek/deepseek-v4.1-flash', hasHeaders: true },
      { id: 'commandcode/google/gemini-3.5-flash', hasHeaders: true },
    ]);
    expect(result.summary).toEqual([
      'deepseek/deepseek-flash',
      ...commandCodeIds,
    ]);
    expect(result.deepseekTitle).toEqual({
      id: 'deepseek/deepseek-flash',
      hasHeaders: false,
    });
    expect(result.deepseekGate).toEqual({
      provider: 'deepseek',
      modelId: 'deepseek-flash',
      modelProvider: 'deepseek-openai.chat',
      spec: 'v3',
    });
    expect(result.switchedBack).toBe(
      'Switched the chat model provider to commandcode.'
    );
    expect(result.commandcodeProvider).toBe('commandcode');
    expect(result.commandcodeLadder).toEqual([
      ...commandCodeIds,
      'deepseek/deepseek-flash',
    ]);
    expect(result.commandcodeTitle).toEqual({
      id: 'commandcode/deepseek/deepseek-v4.1-flash',
      hasHeaders: true,
    });
    expect(result.commandcodeGate).toEqual({
      provider: 'commandcode',
      modelId: 'deepseek/deepseek-v4.1-flash',
      spec: 'v3',
    });
  });

  test('a stored DeepSeek choice behaves as CommandCode when its key is unset', async () => {
    const { code, result } = await evaluate({
      script: `
const { saveProviderPreference, currentProvider } = await import('@/mastra/lib/provider');
const { agentModel, gate, summarizer, titleModel } = await import('@/mastra/providers');
const { RequestContext } = await import('@mastra/core/request-context');
const { provider: command } = await import('@/mastra/chat/commands/provider');
await saveProviderPreference({ provider: 'deepseek' });
const provider = await currentProvider();
const title = await titleModel({ requestContext: new RequestContext() });
const gateResult = await gate();
let writes = 0;
store.setState = async () => {
  writes += 1;
};
const reply = await command({ args: 'deepseek', prefix: '/kumo ', userId: 'U0MODERATOR', isDM: false });
report({
  provider,
  ladder: (await agentModel()).map(modelId),
  summary: (await summarizer()).map(modelId),
  title: { id: title.id, hasHeaders: 'headers' in title },
  gate: { provider: gateResult.provider, modelId: gateResult.model.modelId },
  reply,
  writes,
});
`,
    });
    expect(code).toBe(0);
    expect(result.provider).toBe('commandcode');
    expect(result.ladder).toEqual(commandCodeIds);
    expect(result.summary).toEqual(commandCodeIds);
    expect(result.title).toEqual({
      id: 'commandcode/deepseek/deepseek-v4.1-flash',
      hasHeaders: true,
    });
    expect(result.gate).toEqual({
      provider: 'commandcode',
      modelId: 'deepseek/deepseek-v4.1-flash',
    });
    expect(result.reply).toContain('DEEPSEEK_API_KEY is not set');
    expect(result.writes).toBe(0);
  });

  test('a failed save is reported as a failure and changes nothing', async () => {
    const { code, result } = await evaluate({
      deepseekKey: 'test-key',
      script: `
store.setState = async () => {
  throw new Error('write failed');
};
const { provider: command } = await import('@/mastra/chat/commands/provider');
const { currentProvider } = await import('@/mastra/lib/provider');
const reply = await command({ args: 'deepseek', prefix: '!', userId: 'U0MODERATOR', isDM: false });
report({ reply, provider: await currentProvider() });
`,
    });
    expect(code).toBe(0);
    expect(result.reply).toContain("Couldn't save the provider preference");
    expect(result.reply).not.toContain('Switched');
    expect(result.provider).toBe('commandcode');
  });
});
