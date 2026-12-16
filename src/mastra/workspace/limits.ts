import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RequestContext } from '@mastra/core/request-context';
import { env } from '@/env';
import { sandbox as config } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';

const exemption = new AsyncLocalStorage<boolean>();

// The bot and the sandboxes are processes of one UID, so the limit is decided
// per command by the Slack user whose turn spawns it. No context means limited.
export function runWithLimits<T>({
  requestContext,
  work,
}: {
  requestContext: RequestContext | undefined;
  work: () => T;
}): T {
  const { userId } = channelContext(requestContext);
  return exemption.run(
    Boolean(userId && env.MODERATORS.includes(userId)),
    work
  );
}

export function commandsExempt(): boolean {
  return exemption.getStore() === true;
}

async function resolveRoot(): Promise<string> {
  if (env.SANDBOX_CGROUP_ROOT) {
    return env.SANDBOX_CGROUP_ROOT;
  }
  const own = /^0::(.+)$/m.exec(
    await readFile('/proc/self/cgroup', 'utf8')
  )?.[1];
  if (!own || own === '/') {
    throw new Error('this process is not in a delegated cgroup v2 subtree');
  }
  const dir = join('/sys/fs/cgroup', own);
  // A cgroup that enables controllers for children cannot hold processes
  // itself, so the bot steps into a leaf first.
  try {
    await mkdir(join(dir, 'bot'), { recursive: true });
    await writeFile(join(dir, 'bot', 'cgroup.procs'), String(process.pid));
    await writeFile(join(dir, 'cgroup.subtree_control'), '+cpu +memory +pids');
  } catch (error) {
    throw new Error(
      `could not set up cgroups under ${dir}: ${error instanceof Error ? error.message : error}. Run the bot in a delegated cgroup of its own (systemd-run --user --scope -p Delegate=yes) or set SANDBOX_CGROUP_ROOT`,
      { cause: error }
    );
  }
  return dir;
}

let root: Promise<string> | undefined;

function cgroupRoot(): Promise<string> {
  if (!root) {
    root = resolveRoot();
    root.catch(() => {
      root = undefined;
    });
  }
  return root;
}

export async function createCgroup(name: string): Promise<string> {
  const dir = join(await cgroupRoot(), name);
  const { cpuQuotaPercent, memoryBytes, pids } = config.limits;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'cpu.max'), `${cpuQuotaPercent * 1000} 100000`);
    await writeFile(join(dir, 'memory.max'), String(memoryBytes));
    await writeFile(join(dir, 'memory.swap.max'), '0');
    await writeFile(join(dir, 'memory.oom.group'), '1');
    await writeFile(join(dir, 'pids.max'), String(pids));
  } catch (error) {
    // A cgroup missing a limit is worse than none, since the caller would
    // treat it as limited.
    await rmdir(dir).catch(() => undefined);
    throw error;
  }
  return dir;
}

let cgroupsMissing = false;

export function cgroupsKnownMissing(): boolean {
  return cgroupsMissing;
}

// A throwaway cgroup exercises every step a thread's cgroup needs.
export async function probeCgroups(): Promise<Error | undefined> {
  try {
    await removeCgroup(await createCgroup(`probe-${process.pid}`));
    cgroupsMissing = false;
  } catch (error) {
    cgroupsMissing = true;
    return error instanceof Error ? error : new Error(String(error));
  }
}

export async function killCgroup(dir: string): Promise<void> {
  try {
    await writeFile(join(dir, 'cgroup.kill'), '1');
  } catch (error) {
    logger.warn('[sandbox] failed to kill the cgroup', { dir, error });
  }
}

export async function removeCgroup(dir: string): Promise<void> {
  // Killed processes leave the cgroup asynchronously, and rmdir refuses a
  // cgroup that still holds one.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential
      await rmdir(dir);
      return;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return;
      }
      await delay(100);
    }
  }
  logger.warn('[sandbox] failed to remove the cgroup', { dir });
}
