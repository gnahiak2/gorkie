import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// dotenv never overrides a variable that is already set, so every variable the
// tests depend on is pinned here, and a developer's own .env cannot leak in.
const dummy = {
  CMD_API_KEY: 'dummy',
  CREDENTIALS_KEY: Buffer.alloc(32, 1).toString('base64'),
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  DEEPSEEK_API_KEY: '',
  EXA_API_KEY: 'dummy',
  MODERATORS: 'U0MODERATOR',
  NODE_ENV: 'test',
  SANDBOX_CGROUP_ROOT: '/proc/gorkie-test-no-cgroup',
  SANDBOX_ROOT: mkdtempSync(join(tmpdir(), 'gorkie-test-sandbox-')),
  SANDBOX_WITHOUT_CGROUPS: 'refuse',
  SHUTDOWN_DRAIN_MS: '',
  SLACK_BOT_TOKEN: 'xoxb-dummy',
  SLACK_SIGNING_SECRET: 'dummy',
  SLACK_USER_TOKEN: 'xoxp-dummy',
  UPPIES_PUSH_URL: '',
  WEBHOOK_PORT: '',
};
Object.assign(process.env, dummy);
