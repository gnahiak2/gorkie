import { execFile } from 'node:child_process';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sandbox as config } from '../config';
import { logger } from '../lib/logger';

const run = promisify(execFile);
const hourMs = 60 * 60 * 1000;
let lastRun = 0;

async function usedBytes(dir: string): Promise<number> {
  const { stdout } = await run('du', ['-sk', '--', dir], {
    env: { PATH: '/usr/bin:/bin' },
    timeout: 5 * 60 * 1000,
  });
  return Number.parseInt(stdout, 10) * 1024;
}

// Thread directories are only ever removed here or by kill_sandbox; a live one
// is never touched. rm does not follow symlinks, so a link planted in a
// directory is unlinked, not followed.
export async function evictDisk(liveDirs: Set<string>): Promise<void> {
  if (Date.now() - lastRun < hourMs) {
    return;
  }
  lastRun = Date.now();
  const names = await readdir(config.root).catch(() => []);
  const scratch = join(config.root, '.tmp');
  const stale = await stat(scratch).catch(() => undefined);
  if (stale && Date.now() - stale.mtimeMs > hourMs) {
    await rm(scratch, { force: true, recursive: true });
  }
  const candidates = await Promise.all(
    names
      .filter((name) => /^[0-9a-f]{32}$/.test(name))
      .map(async (name) => {
        const dir = join(config.root, name);
        return { dir, usedAt: (await stat(dir)).mtimeMs };
      })
  );
  const kept: typeof candidates = [];
  for (const entry of candidates.sort((a, b) => a.usedAt - b.usedAt)) {
    if (
      !liveDirs.has(entry.dir) &&
      Date.now() - entry.usedAt > config.retainMs
    ) {
      logger.info('[sandbox] removing an unused thread directory', {
        dir: entry.dir,
      });
      // biome-ignore lint/performance/noAwaitInLoops: one directory at a time
      await rm(entry.dir, { force: true, recursive: true });
    } else {
      kept.push(entry);
    }
  }
  const sizes = await Promise.all(kept.map(({ dir }) => usedBytes(dir)));
  let total = sizes.reduce((sum, size) => sum + size, 0);
  for (const [index, entry] of kept.entries()) {
    if (total <= config.maxDiskBytes) {
      return;
    }
    if (liveDirs.has(entry.dir)) {
      continue;
    }
    logger.info('[sandbox] over the disk cap, removing a thread directory', {
      dir: entry.dir,
    });
    // biome-ignore lint/performance/noAwaitInLoops: one directory at a time
    await rm(entry.dir, { force: true, recursive: true });
    total -= sizes[index] ?? 0;
  }
}
