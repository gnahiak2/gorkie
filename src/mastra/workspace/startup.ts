import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LocalSandbox } from '@mastra/core/workspace';
import { env } from '@/env';
import { sandbox as config } from '../config';
import { logger } from '../lib/logger';
import { probeCgroups } from './limits';
import { GorkieSandbox } from './sandbox';

const run = promisify(execFile);

async function tryCommand({
  args,
  command,
}: {
  args: string[];
  command: string;
}): Promise<string | undefined> {
  try {
    await run(command, args, {
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
      timeout: 15_000,
    });
  } catch (error) {
    const stderr =
      error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    return `${error instanceof Error ? error.message : error}${stderr ? `\n${stderr.trim()}` : ''}`;
  }
}

let started: Promise<void> | undefined;

// Never throws: a sandbox that cannot run is reported here, and each command
// then fails with its own error.
export function checkSandbox(): Promise<void> {
  started ??= check().catch((error: unknown) =>
    logger.error('[sandbox] startup check failed', { error })
  );
  return started;
}

async function check(): Promise<void> {
  const cgroupError = await probeCgroups();
  const fallback = env.SANDBOX_WITHOUT_CGROUPS === 'fallback' && !!cgroupError;
  if (cgroupError && fallback) {
    logger.warn(
      '[sandbox] cgroups are unavailable, so commands run under the fallback limits, which are weaker: memory and process count are checked by polling /proc every few hundred milliseconds instead of being enforced by the kernel, so a burst between polls can overshoot; CPU is only de-prioritised, with no cap; /tmp is capped per command, not per thread, and its contents are not counted as memory. Moderator commands stay unlimited.',
      { error: cgroupError.message }
    );
  }
  if (cgroupError && !fallback) {
    logger.warn(
      '[sandbox] cgroups are unavailable and SANDBOX_WITHOUT_CGROUPS is refuse, so every command for a user who is not in MODERATORS will fail. Set SANDBOX_WITHOUT_CGROUPS=fallback to run them under the weaker host-side limits instead.',
      { error: cgroupError.message }
    );
  }

  const dir = await mkdtemp(join(tmpdir(), 'sandbox-check-'));
  const plain = new LocalSandbox({
    isolation: 'bwrap',
    workingDirectory: dir,
  }).wrapCommandForIsolation('test -r /proc/self/status');
  const bwrapError = await tryCommand(plain);
  await rm(dir, { force: true, recursive: true });
  if (bwrapError) {
    logger.error(
      `[sandbox] bubblewrap cannot start a command as this user with --unshare-pid and a fresh /proc, so every sandbox command will fail: ${bwrapError}`
    );
    return;
  }

  if (!fallback) {
    logger.info('[sandbox] bubblewrap works');
    return;
  }
  // The same chain a limited command gets: nice, prlimit and the sized /tmp.
  const limited = new GorkieSandbox({
    policy: 'fallback',
    threadId: '__startup-check__',
  });
  await mkdir(limited.workingDirectory, { recursive: true });
  const limitedError = await tryCommand(
    limited.wrapCommandForIsolation('test -r /proc/self/status')
  );
  await rm(limited.workingDirectory, { force: true, recursive: true });
  if (limitedError) {
    logger.error(
      `[sandbox] bubblewrap works, but not under nice, prlimit and a sized /tmp, so every limited command will fail: ${limitedError}`
    );
    return;
  }
  logger.info(
    `[sandbox] bubblewrap works under the fallback limits (/tmp ${config.fallback.tmpBytes} bytes per command)`
  );
}
