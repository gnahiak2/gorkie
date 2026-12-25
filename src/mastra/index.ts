import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import { MastraStorageExporter, Observability } from '@mastra/observability';
import { env } from '@/env';
import { exploreAgent as explore } from './agents/explore';
import orchestrator from './agents/orchestrator';
import { researchAgent as research } from './agents/research';
import { summarizer } from './agents/summarizer';
import { registerEvents } from './chat/events';
import { setChat } from './chat/instance';
import { setMastra } from './chat/mastra-instance';
import { TurnDrainWorker } from './chat/turn-drain';
import { backgroundTasks as backgroundTaskConfig, shutdown } from './config';
import { postgresStore, runMigrations } from './db';
import { buildAllowlist } from './lib/allowed-users';
import { logger } from './lib/logger';
import { startUptimePings } from './lib/uptime';
import { slackIdentity } from './observability/slack-identity';
import { prepareScheduledFire } from './schedule-hooks';
import { startWebhookListener } from './webhook/listener';
import { WebhookWorker } from './webhook/worker';
import { checkSandbox } from './workspace/startup';

process.on('unhandledRejection', (err: unknown) => {
  logger.error('[process] unhandled rejection', { err });
});
process.on('uncaughtException', (err: Error) => {
  logger.error('[process] uncaught exception', { err });
});

const channels = orchestrator.getChannels();
if (!channels) {
  throw new Error('The orchestrator has no Slack channels configured.');
}

const webhookListener = startWebhookListener({
  port: env.WEBHOOK_PORT,
  handleWebhook: (request, waitUntil) =>
    channels.handleWebhookEvent('slack', request, { waitUntil }),
});

export const mastra = new Mastra({
  agents: { orchestrator, summarizer, research, explore },
  // Workers stop in reverse order, so the webhook listener closes before the
  // turn drain starts.
  workers: [
    new TurnDrainWorker({ pendingTasks: webhookListener.pending }),
    new WebhookWorker({ listener: webhookListener }),
  ],
  // The Mastra API has no auth of its own, so it stays on loopback; Slack
  // traffic arrives on the separate signed listener.
  server: { drainTimeout: shutdown.drainTimeoutMs, host: env.HOST },
  backgroundTasks: {
    enabled: true,
    backpressure: 'queue',
    globalConcurrency: backgroundTaskConfig.globalConcurrency,
    perAgentConcurrency: backgroundTaskConfig.perAgentConcurrency,
    defaultTimeoutMs: backgroundTaskConfig.timeoutMs,
    untilIdleMaxIdleMs: backgroundTaskConfig.untilIdleMaxIdleMs,
    cleanup: { cleanupIntervalMs: backgroundTaskConfig.cleanupIntervalMs },
  },
  schedules: { prepare: prepareScheduledFire },
  // Polls every 10s. Left to sleep until the next known fire, a schedule
  // created while the server runs is missed until a restart, because the
  // wake that create() publishes never reaches the running scheduler.
  scheduler: { enabled: true },
  storage: postgresStore,
  observability: new Observability({
    configs: {
      default: {
        excludeSpanTypes: [
          SpanType.MAPPING,
          SpanType.MEMORY_OPERATION,
          SpanType.MODEL_STEP,
          SpanType.PROCESSOR_RUN,
          SpanType.SKILL_ACTION,
          SpanType.WORKSPACE_ACTION,
        ],
        serviceName: 'orchestrator',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [slackIdentity],
      },
    },
  }),
  logger,
});

await runMigrations();
await checkSandbox();
setMastra(mastra);

channels
  .initialize(mastra)
  .then(async () => {
    const { sdk } = channels;
    if (!sdk) {
      throw new Error('Channels initialized without a chat instance.');
    }
    setChat(sdk);
    registerEvents();
    await buildAllowlist();
    await mastra.startWorkers();
    webhookListener.markReady();
    logger.info('[agent] online');
    if (env.UPPIES_PUSH_URL) {
      startUptimePings({
        isReady: () => webhookListener.isReady(),
        url: env.UPPIES_PUSH_URL,
      });
    }
  })
  .catch((err: unknown) => {
    logger.error('[agent] initialization failed', { err });
    process.exit(1);
  });
