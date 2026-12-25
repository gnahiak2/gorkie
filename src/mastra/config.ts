import { join } from 'node:path';
import { env } from '@/env';
export const sandbox = {
  root: env.SANDBOX_ROOT ?? join(env.PROJECT_ROOT, '.sandbox'),
  executionTimeout: 15 * 60 * 1000,
  autoBackgroundMs: 2 * 60 * 1000,
  maxJobs: 3,
  gitTimeout: 5 * 60 * 1000,
  // Applies to every command of a thread's sandbox, background ones included.
  // Users in MODERATORS are exempt.
  limits: { cpuQuotaPercent: 50, memoryBytes: 1024 ** 3, pids: 512 },
  // Used only when no cgroup can be created and SANDBOX_WITHOUT_CGROUPS is
  // `fallback`. A thread's limits above are enforced by a host-side watchdog
  // that polls /proc; the rest are kernel backstops for the gaps between polls.
  fallback: {
    pollMs: 250,
    niceness: 10,
    // RLIMIT_NPROC counts every process of the uid across all threads, so this
    // only stops a runaway between polls. It sits above maxJobs x pids for a
    // few busy threads; the per-thread count is the watchdog's.
    nprocCeiling: 4096,
    // Each command gets its own tmpfs /tmp, which is container memory the
    // watchdog cannot see in any process's RSS.
    tmpBytes: 256 * 1024 ** 2,
  },
  // An in-memory sandbox idle this long is destroyed; its files stay on disk.
  idleMs: 30 * 60 * 1000,
  sweepMs: 5 * 60 * 1000,
  // Thread directories unused this long are deleted, oldest first once the
  // total passes maxDiskBytes. There is no hard per-thread disk quota.
  retainMs: 7 * 24 * 60 * 60 * 1000,
  maxDiskBytes: 50 * 1024 ** 3,
};

export const upload = {
  maxBytes: 1_000_000_000,
};

export const file = {
  // Without a cap, `fallocate -l 8G x && read_file x` OOMs the host (reachable
  // from injected repo content).
  maxReadBytes: 10 * 1024 * 1024,
};

export const image = {
  // Matches Mastra read_file's 10MB media default.
  maxViewBytes: 10 * 1024 * 1024,
  // Vision models cap inline images per request (GLM: 8 images, 64 MiB total,
  // non-retryable 400 over that). Keep only the most recent within these bounds.
  maxContextImages: 8,
  maxContextBytes: 60 * 1024 * 1024,
};

export const agent = {
  id: 'orchestrator',
  maxTokens: { input: 1_000_000, output: 64_000 },
  maxProcessorRetries: 2,
  batchWindowMs: 500,
  maxSteps: 1000,
  modelTimeout: { firstChunkMs: 2 * 60 * 1000, stepMs: 5 * 60 * 1000 },
};

export const exa = {
  timeoutMs: 30_000,
  livecrawlTimeoutMs: 15_000,
};

export const gate = {
  // The model reasons before it answers, and that counts against this cap.
  maxTokens: { output: 2048 },
  contextMessages: 8,
  maxMessageChars: 1200,
  timeoutMs: 20_000,
};

export const summarizer = {
  id: 'summarizer',
  maxTokens: { output: 32_768 },
};

export const scheduledTasks = {
  minInterval: env.NODE_ENV === 'production' ? 30 * 60 * 1000 : 60 * 1000,
};

export const workingModel = {
  ttl: 30 * 60 * 1000,
};

export const send = {
  maxMemberPages: 20,
};

export const shutdown = {
  // Mastra can spend this twice on SIGTERM (the HTTP drain, then the workers),
  // plus 5s to close down, so the worst-case exit is 2 x drain + 5s and a
  // process manager's stop timeout must exceed that.
  drainTimeoutMs:
    env.SHUTDOWN_DRAIN_MS ?? (env.NODE_ENV === 'production' ? 120_000 : 10_000),
  abortLeadMs: 10_000,
};

export const subagent = {
  maxSteps: 50,
  // Must exceed the 15-minute task timeout, or a running subagent's thread
  // could be evicted under it.
  memoryIdleMs: 30 * 60 * 1000,
  memorySweepMs: 5 * 60 * 1000,
};

export const wrapUp = {
  warnBeforeTimeoutMs: 3 * 60 * 1000,
  stopBeforeTimeoutMs: 2 * 60 * 1000,
};

const taskTimeoutMs = 15 * 60 * 1000;

export const backgroundTasks = {
  globalConcurrency: 10,
  perAgentConcurrency: 5,
  timeoutMs: taskTimeoutMs,
  untilIdleMaxIdleMs: taskTimeoutMs + 5 * 60 * 1000,
  cleanupIntervalMs: 60 * 60 * 1000,
};

export const threadReads = {
  maxMessages: 2000,
  maxTranscriptChars: 400_000,
};

export const emoji = {
  listTtl: 5 * 60 * 1000,
  searchUrl: 'https://emojis.raygen.dev',
  searchResults: 8,
  searchTimeoutMs: 3000,
};

export const activity = {
  // Slack refuses the bot past about 50 chat.update calls a minute across
  // every thread.
  editIntervalMs: 2000,
  maxPhases: 8,
  maxTools: 32,
  taskPollMs: 5000,
  // Slack rejects markdown_text past 12,000 characters, so a long answer moves
  // to a new message at the first line break past answerSplitChars.
  answerSplitChars: 10_000,
  maxMessageChars: 11_500,
  maxTitleChars: 48,
  channelLookupMs: 1000,
};

export const webhook = {
  // Slack caps event payloads at about 3 MB; 4 MiB leaves headroom for
  // form-encoded interactivity payloads.
  maxBodyBytes: 4 * 1024 * 1024,
};

export const uptime = {
  // The monitor's interval should be at least twice this, so that one missed
  // ping or a listener restart does not read as downtime.
  pingMs: 60 * 1000,
  timeoutMs: 10_000,
};

export const optIn = {
  refreshMs: 10 * 60 * 1000,
};

export const database = {
  connectAttemptTimeoutMs: 2000,
};
