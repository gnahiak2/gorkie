import { afterEach, describe, expect, test } from 'bun:test';
import { serve } from '@hono/node-server';
import { ConsoleLogger } from 'chat';
import { SlackAgentAdapter } from '@/mastra/chat/adapter';
import { webhook as webhookConfig } from '@/mastra/config';
import { startWebhookListener } from '@/mastra/webhook/listener';

const SIGNING_SECRET = 'test-signing-secret';

interface Dispatch {
  event?: unknown;
  kind: 'action' | 'message' | 'slash';
  threadId?: string;
}

const listeners: { stop: () => Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(listeners.splice(0).map((listener) => listener.stop()));
});

function startServer({ ready = true }: { ready?: boolean } = {}) {
  const dispatches: Dispatch[] = [];
  const state = new Map<string, unknown>([
    ['slack:user:U1', { displayName: 'user', realName: 'User' }],
  ]);
  const asPromise = () => Promise.resolve();
  const fakeChat = {
    getState: () => ({
      get: (key: string) => Promise.resolve(state.get(key) ?? null),
      set: (key: string, value: unknown) => {
        state.set(key, value);
        return asPromise();
      },
      isSubscribed: () => Promise.resolve(false),
    }),
    processAction: (event: unknown) => {
      dispatches.push({ kind: 'action', event });
      return asPromise();
    },
    processMessage: (_adapter: unknown, threadId: string) => {
      dispatches.push({ kind: 'message', threadId });
      return asPromise();
    },
    processSlashCommand: (event: unknown) => {
      dispatches.push({ kind: 'slash', event });
      return asPromise();
    },
  };
  const adapter = new SlackAgentAdapter({
    mode: 'webhook',
    signingSecret: SIGNING_SECRET,
    botToken: 'xoxb-test',
    logger: new ConsoleLogger('error'),
  });
  Reflect.set(adapter, 'chat', fakeChat);
  const listener = startWebhookListener({
    port: 0,
    handleWebhook: (request, waitUntil) =>
      adapter.handleWebhook(request, { waitUntil }),
  });
  listeners.push(listener);
  if (ready) {
    listener.markReady();
  }
  return {
    adapter,
    dispatches,
    listener,
    url: `http://127.0.0.1:${listener.port}`,
  };
}

async function signature({
  body,
  secret = SIGNING_SECRET,
  timestamp,
}: {
  body: string;
  secret?: string;
  timestamp: number;
}) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`v0:${timestamp}:${body}`)
  );
  return `v0=${Buffer.from(digest).toString('hex')}`;
}

async function signedHeaders({
  body,
  contentType = 'application/json',
  secret = SIGNING_SECRET,
  timestamp = Math.floor(Date.now() / 1000),
}: {
  body: string;
  contentType?: string;
  secret?: string;
  timestamp?: number;
}) {
  return {
    'content-type': contentType,
    'x-slack-request-timestamp': String(timestamp),
    'x-slack-signature': await signature({ body, secret, timestamp }),
  };
}

function post({
  body,
  contentType = 'application/json',
  headers = {},
  url,
}: {
  body: string;
  contentType?: string;
  headers?: Record<string, string>;
  url: string;
}) {
  return fetch(`${url}/slack/kumo/events`, {
    method: 'POST',
    headers: { 'content-type': contentType, ...headers },
    body,
  });
}

const urlVerification = JSON.stringify({
  type: 'url_verification',
  challenge: 'challenge-value',
});

const eventPayload = JSON.stringify({
  type: 'event_callback',
  event_id: 'Ev1',
  team_id: 'T1',
  event: {
    type: 'message',
    channel: 'C1',
    channel_type: 'channel',
    text: 'hello',
    ts: '1700000000.000100',
    user: 'U1',
    team: 'T1',
  },
});

const interactivityPayload = new URLSearchParams({
  payload: JSON.stringify({
    type: 'block_actions',
    user: { id: 'U1', name: 'user', username: 'user' },
    channel: { id: 'C1' },
    message: { ts: '1700000000.000200' },
    trigger_id: 'trig1',
    actions: [{ action_id: 'act1', value: 'v1' }],
  }),
}).toString();

const slashCommandPayload = new URLSearchParams({
  command: '/kumo',
  text: 'help',
  user_id: 'U1',
  channel_id: 'C1',
  trigger_id: 'trig2',
  response_url: 'https://hooks.slack.com/commands/T1/B1/token',
}).toString();

describe('readiness', () => {
  test('healthz answers GET and HEAD with 503 before ready and 200 with the keyword once ready', async () => {
    const { listener, url } = startServer({ ready: false });
    for (const method of ['GET', 'HEAD'] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: two methods
      const before = await fetch(`${url}/slack/kumo/healthz`, { method });
      expect(before.status).toBe(503);
      expect(before.headers.get('cache-control')).toBe('no-store');
      expect(await before.text()).toBe('');
    }

    listener.markReady();

    for (const method of ['GET', 'HEAD'] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: two methods
      const after = await fetch(`${url}/slack/kumo/healthz`, { method });
      expect(after.status).toBe(200);
      expect(after.headers.get('cache-control')).toBe('no-store');
      expect(after.headers.get('content-type')).toBe(
        'text/plain; charset=utf-8'
      );
      expect(await after.text()).toBe(method === 'GET' ? 'kumo ok' : '');
    }
  });

  test('the old healthz path answers 404', async () => {
    const { url } = startServer();
    for (const method of ['GET', 'HEAD'] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: two methods
      const response = await fetch(`${url}/healthz`, { method });
      expect(response.status).toBe(404);
    }
  });

  test('other methods on the healthz path answer 404', async () => {
    const { url } = startServer();
    for (const method of ['POST', 'PUT'] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: two methods
      const response = await fetch(`${url}/slack/kumo/healthz`, { method });
      expect(response.status).toBe(404);
    }
  });

  test('POST answers 503 before ready so Slack retries, and dispatches nothing', async () => {
    const { dispatches, listener, url } = startServer({ ready: false });
    const headers = await signedHeaders({ body: eventPayload });
    const early = await post({ body: eventPayload, headers, url });
    expect(early.status).toBe(503);
    expect(dispatches).toEqual([]);

    listener.markReady();

    const ready = await post({ body: eventPayload, headers, url });
    expect(ready.status).toBe(200);
    expect(dispatches).toHaveLength(1);
  });
});

describe('signature verification', () => {
  test('a signed url_verification returns the challenge and dispatches nothing', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({ body: urlVerification });
    const response = await post({ body: urlVerification, headers, url });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: 'challenge-value' });
    expect(dispatches).toEqual([]);
  });

  test('a bad signature is rejected and dispatches nothing', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({
      body: eventPayload,
      secret: 'wrong-secret',
    });
    const response = await post({ body: eventPayload, headers, url });
    expect(response.status).toBe(401);
    expect(dispatches).toEqual([]);
  });

  test('a missing signature is rejected and dispatches nothing', async () => {
    const { dispatches, url } = startServer();
    const response = await post({
      body: eventPayload,
      headers: {
        'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)),
      },
      url,
    });
    expect(response.status).toBe(401);
    expect(dispatches).toEqual([]);
  });

  test('a stale timestamp is rejected and dispatches nothing', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({
      body: eventPayload,
      timestamp: Math.floor(Date.now() / 1000) - 600,
    });
    const response = await post({ body: eventPayload, headers, url });
    expect(response.status).toBe(401);
    expect(dispatches).toEqual([]);
  });

  test('the socket forwarding token cannot bypass signature verification', async () => {
    const { dispatches, url } = startServer();
    const unsigned = await post({
      body: eventPayload,
      headers: { 'x-slack-socket-token': 'forwarded-token' },
      url,
    });
    expect(unsigned.status).toBe(401);

    const headers = {
      ...(await signedHeaders({ body: eventPayload })),
      'x-slack-socket-token': 'forwarded-token',
    };
    const signed = await post({ body: eventPayload, headers, url });
    expect(signed.status).toBe(401);
    expect(dispatches).toEqual([]);
  });
});

describe('dispatch after verification', () => {
  test('a signed event reaches the message handler and retries are deduplicated', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({ body: eventPayload });

    const first = await post({ body: eventPayload, headers, url });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('ok');
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.kind).toBe('message');

    const retry = await post({
      body: eventPayload,
      headers: { ...headers, 'x-slack-retry-num': '1' },
      url,
    });
    expect(retry.status).toBe(200);
    expect(dispatches).toHaveLength(1);
  });

  test('a signed interactivity payload reaches the action handler', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({
      body: interactivityPayload,
      contentType: 'application/x-www-form-urlencoded',
    });
    const response = await post({
      body: interactivityPayload,
      contentType: 'application/x-www-form-urlencoded',
      headers,
      url,
    });
    expect(response.status).toBe(200);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      kind: 'action',
      event: { actionId: 'act1', value: 'v1' },
    });
  });

  test('a signed slash command reaches the slash command handler', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({
      body: slashCommandPayload,
      contentType: 'application/x-www-form-urlencoded',
    });
    const response = await post({
      body: slashCommandPayload,
      contentType: 'application/x-www-form-urlencoded',
      headers,
      url,
    });
    expect(response.status).toBe(200);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      kind: 'slash',
      event: { command: '/kumo', text: 'help' },
    });
  });
});

describe('routing', () => {
  test('everything else is 404 and never proxied', async () => {
    const { dispatches, url } = startServer();
    const headers = await signedHeaders({ body: eventPayload });
    const cases: [string, string][] = [
      ['GET', '/'],
      ['POST', '/slack/events'],
      ['GET', '/slack/events'],
      ['GET', '/slack/kumo/events'],
      ['GET', '/healthz'],
      ['HEAD', '/healthz'],
      ['POST', '/slack/kumo/healthz'],
      ['PUT', '/slack/kumo/healthz'],
      ['GET', '/slack/kumo/healthz/extra'],
      ['GET', '/api'],
      ['GET', '/api/agents'],
      ['POST', '/api/agents/orchestrator/channels/slack/webhook'],
      ['GET', '/slack/kumo/events/extra'],
    ];
    for (const [method, path] of cases) {
      // biome-ignore lint/performance/noAwaitInLoops: independent routes
      const response = await fetch(`${url}${path}`, {
        method,
        headers,
        body: method === 'POST' ? eventPayload : undefined,
      });
      expect(response.status).toBe(404);
    }
    expect(dispatches).toEqual([]);
  });

  test('an oversized body is refused', async () => {
    const { dispatches, url } = startServer();
    const response = await post({
      body: 'x'.repeat(webhookConfig.maxBodyBytes + 1),
      url,
    });
    expect(response.status).toBe(413);
    expect(dispatches).toEqual([]);
  });
});

describe('shutdown', () => {
  test('stop lets an in-flight request finish and refuses new ones', async () => {
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listener = startWebhookListener({
      port: 0,
      handleWebhook: async () => {
        markStarted?.();
        await gate;
        return new Response('ok');
      },
    });
    listeners.push(listener);
    listener.markReady();
    const url = `http://127.0.0.1:${listener.port}/slack/kumo/events`;

    const inFlight = fetch(url, { method: 'POST', body: '{}' });
    await started;
    const stopping = listener.stop();
    release?.();

    const response = await inFlight;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    await stopping;
    await expect(fetch(url, { method: 'POST', body: '{}' })).rejects.toThrow();
  });

  test('tracks waitUntil tasks until they settle', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listener = startWebhookListener({
      port: 0,
      handleWebhook: (_request, waitUntil) => {
        waitUntil(gate);
        return Promise.resolve(new Response('ok'));
      },
    });
    listeners.push(listener);
    listener.markReady();
    const response = await fetch(
      `http://127.0.0.1:${listener.port}/slack/kumo/events`,
      { method: 'POST', body: '{}' }
    );
    expect(response.status).toBe(200);
    expect(listener.pending()).toBe(1);
    release?.();
    await Bun.sleep(0);
    expect(listener.pending()).toBe(0);
  });
});

test('answers after a Hono server has replaced the global Response', async () => {
  const native = { Request, Response };
  const { url } = startServer();
  const other = serve({ fetch: () => new Response('ok'), port: 0 });
  try {
    expect(Response).not.toBe(native.Response);
    const health = await fetch(`${url}/slack/kumo/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('kumo ok');
    const missing = await fetch(`${url}/api/agents`);
    expect(missing.status).toBe(404);
    const unsigned = await fetch(`${url}/slack/kumo/events`, {
      body: '{}',
      method: 'POST',
    });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.text()).toBe('Invalid signature');
  } finally {
    other.close();
    for (const [name, value] of Object.entries(native)) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value,
        writable: true,
      });
    }
  }
});
