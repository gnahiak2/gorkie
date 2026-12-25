import { webhook as webhookConfig } from '../config';
import { logger } from '../lib/logger';
import type { WebhookHandler, WebhookListener } from '../types/webhook';

// Mastra's server replaces the global Response with @hono/node-server's when it
// starts, and Bun.serve refuses that class. This module loads before then.
const NativeResponse = Response;

export function startWebhookListener({
  port,
  handleWebhook,
}: {
  port: number;
  handleWebhook: WebhookHandler;
}): WebhookListener {
  let ready = false;
  let stopping = false;
  const pending = new Set<Promise<unknown>>();

  const waitUntil = (task: Promise<unknown>) => {
    pending.add(task);
    const settle = () => {
      pending.delete(task);
    };
    task.then(settle, settle);
  };

  const respond = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (
      pathname === '/slack/kumo/healthz' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      const up = ready && !stopping;
      return new Response(up ? 'kumo ok' : null, {
        status: up ? 200 : 503,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'text/plain; charset=utf-8',
        },
      });
    }
    if (pathname !== '/slack/kumo/events' || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    const contentLength = Number(request.headers.get('content-length') ?? 0);
    if (contentLength > webhookConfig.maxBodyBytes) {
      return new Response(null, { status: 413 });
    }
    if (!ready || stopping) {
      return new Response(null, { status: 503 });
    }
    try {
      return await handleWebhook(request, waitUntil);
    } catch (error) {
      logger.error('[webhook] handler failed', { error });
      return new Response(null, { status: 500 });
    }
  };

  const server = Bun.serve({
    port,
    hostname: '0.0.0.0',
    maxRequestBodySize: webhookConfig.maxBodyBytes,
    async fetch(request) {
      const response = await respond(request);
      return new NativeResponse(response.body, response);
    },
  });

  const listeningPort = server.port ?? port;
  logger.info('[webhook] listener started', { port: listeningPort });

  return {
    port: listeningPort,
    markReady: () => {
      ready = true;
    },
    pending: () => pending.size,
    stop: async () => {
      if (stopping) {
        return;
      }
      stopping = true;
      ready = false;
      await server.stop();
      logger.info('[webhook] listener stopped');
    },
  };
}
