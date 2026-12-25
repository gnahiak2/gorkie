import 'dotenv/config';
import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';
import { slackUserIdSchema } from './mastra/types/user';

const idList = z
  .string()
  .optional()
  .transform(
    (value) =>
      value
        ?.split(',')
        .map((id) => id.trim())
        .filter(Boolean) ?? []
  );

export const env = createEnv({
  server: {
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development'),

    // Injected by the Mastra CLI. `mastra dev` and `mastra start` each run with
    // a cwd that is not the repo root. Not `MASTRA_PROJECT_ROOT`: the CLI sets
    // that after .env loads and points it at `.mastra`.
    PROJECT_ROOT: z.string().default(process.cwd()),

    HOST: z.string().default('127.0.0.1'),
    // Slack's webhook listener binds 0.0.0.0 because Slack connects from
    // outside; the Mastra API stays on HOST. Must differ from the Mastra port.
    WEBHOOK_PORT: z.coerce
      .number()
      .int()
      .min(1)
      .max(65_535)
      .default(3000)
      .refine(
        (port) => port !== (Number(process.env.PORT) || 4111),
        'WEBHOOK_PORT must differ from the Mastra server port'
      ),
    SLACK_BOT_TOKEN: z.string().min(1),
    SLACK_SIGNING_SECRET: z.string().min(1),
    SLACK_USER_TOKEN: z.string().min(1),
    OPT_IN_CHANNEL: z.string().optional(),
    LOGS_CHANNEL: z
      .string()
      .regex(/^[CG][A-Z0-9]+$/, 'must be a Slack channel id')
      .optional(),
    MODERATORS: idList.pipe(z.array(slackUserIdSchema)),

    CMD_API_KEY: z.string().min(1),
    // Adds DeepSeek's own API as the last model rung. Unset, CommandCode is the
    // only provider.
    DEEPSEEK_API_KEY: z.string().min(1).optional(),

    DATABASE_URL: z.url(),

    // Parent directory of every per-thread sandbox directory. Defaults to
    // `<PROJECT_ROOT>/.sandbox`; in Docker it is a dedicated volume.
    SANDBOX_ROOT: z.string().min(1).optional(),
    // cgroup v2 directory with the cpu, memory and pids controllers enabled for
    // children. Unset, the bot bootstraps one beside its own cgroup.
    SANDBOX_CGROUP_ROOT: z.string().min(1).optional(),
    // What a limited command does when no cgroup can be created. `refuse`
    // fails it; `fallback` runs it under the host-side watchdog and rlimits.
    SANDBOX_WITHOUT_CGROUPS: z.enum(['refuse', 'fallback']).default('refuse'),

    // Overrides the shutdown drain, for a platform whose stop window is shorter
    // than the production default.
    SHUTDOWN_DRAIN_MS: z.coerce.number().int().positive().optional(),

    CREDENTIALS_KEY: z
      .base64()
      .refine((value) => Buffer.from(value, 'base64').length === 32, {
        message:
          'CREDENTIALS_KEY must be 32 bytes, base64 encoded. Generate one with: openssl rand -base64 32',
      }),

    EXA_API_KEY: z.string().min(1),

    EMOJI_PROXY_TOKEN: z.string().min(1).optional(),

    // A secret: whoever holds it can report the bot as up.
    UPPIES_PUSH_URL: z.url({ protocol: /^https?$/ }).optional(),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});
