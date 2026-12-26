import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '../lib/logger';
import type { LimitHit, ProcStat, ProcUsage, WatchedProcess } from '../types';

const pageBytes = 4096;

function vanished(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH')
  );
}

// comm is parenthesised and may hold spaces or parentheses, so the numbered
// fields are counted from the last ")". Fields 4, 20, 22 and 24 of proc(5).
export function parseStat(text: string): ProcStat {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  const [ppid, threads, startTime, rssPages] = [1, 17, 19, 21].map((index) =>
    Number(fields[index])
  );
  if (
    [ppid, threads, startTime, rssPages].some(
      (value) => value === undefined || !Number.isInteger(value)
    )
  ) {
    throw new Error(`unparseable /proc stat: ${text.slice(0, 80)}`);
  }
  return {
    ppid: ppid ?? 0,
    rssBytes: (rssPages ?? 0) * pageBytes,
    startTime: startTime ?? 0,
    threads: threads ?? 0,
  };
}

// A process that vanishes between readdir and the read is skipped; any other
// failure throws so the caller can fail closed.
export async function readProcesses({
  procRoot = '/proc',
}: {
  procRoot?: string;
}): Promise<Map<number, ProcStat>> {
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name));
  const stats = await Promise.all(
    pids.map(async (pid) => {
      try {
        return [
          Number(pid),
          parseStat(await readFile(join(procRoot, pid, 'stat'), 'utf8')),
        ] as const;
      } catch (error) {
        if (vanished(error)) {
          return;
        }
        throw error;
      }
    })
  );
  return new Map(stats.filter((entry) => entry !== undefined));
}

export function descendants({
  processes,
  roots,
}: {
  processes: Map<number, ProcStat>;
  roots: number[];
}): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, stat] of processes) {
    children.set(stat.ppid, [...(children.get(stat.ppid) ?? []), pid]);
  }
  const seen = new Set<number>();
  const queue = roots.filter((pid) => processes.has(pid));
  while (queue.length > 0) {
    const pid = queue.pop();
    const parent = pid === undefined ? undefined : processes.get(pid);
    if (pid === undefined || !parent || seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    for (const child of children.get(pid) ?? []) {
      // A child cannot have started before its parent, so an earlier start
      // time means the pid was recycled between two reads.
      if ((processes.get(child)?.startTime ?? 0) >= parent.startTime) {
        queue.push(child);
      }
    }
  }
  return [...seen];
}

export function usageOf({
  pids,
  processes,
}: {
  pids: number[];
  processes: Map<number, ProcStat>;
}): ProcUsage {
  let memoryBytes = 0;
  let threads = 0;
  for (const pid of pids) {
    const stat = processes.get(pid);
    memoryBytes += stat?.rssBytes ?? 0;
    threads += stat?.threads ?? 0;
  }
  return { memoryBytes, processes: pids.length, threads };
}

// Resident size counts a page once per process that maps it, so a browser's
// shared libraries inflate the sum. The proportional size does not, but reading
// it walks page tables, so it is only read once the cheap sum is over the limit.
export async function pssBytes({
  pid,
  procRoot = '/proc',
}: {
  pid: number;
  procRoot?: string;
}): Promise<number | undefined> {
  try {
    const rollup = await readFile(
      join(procRoot, String(pid), 'smaps_rollup'),
      'utf8'
    );
    const kilobytes = /^Pss:\s+(\d+) kB/m.exec(rollup)?.[1];
    return kilobytes === undefined ? undefined : Number(kilobytes) * 1024;
  } catch {
    // Absent under gVisor and unreadable across some user namespaces, in
    // which case the caller keeps the resident size.
  }
}

export function describeHit(hit: LimitHit): string {
  if (hit.kind === 'unreadable') {
    return `could not read the sandbox's resource usage (${hit.reason}), so its commands were stopped`;
  }
  if (hit.kind === 'memory') {
    return `the sandbox's commands used ${Math.round(hit.used / 1024 ** 2)} MB of memory together, over the ${Math.round(hit.limit / 1024 ** 2)} MB limit`;
  }
  return `the sandbox's commands ran ${hit.used} processes and threads together, over the limit of ${hit.limit}`;
}

interface Tracked {
  killed: boolean;
  process: WatchedProcess;
  startTime?: number;
}

export class Watchdog {
  readonly #limits: { memoryBytes: number; pids: number };
  readonly #pollMs: number;
  readonly #procRoot: string;
  readonly #tracked = new Map<number, Tracked>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #scan: Promise<void> | undefined;

  constructor({
    limits,
    pollMs,
    procRoot = '/proc',
  }: {
    limits: { memoryBytes: number; pids: number };
    pollMs: number;
    procRoot?: string;
  }) {
    this.#limits = limits;
    this.#pollMs = pollMs;
    this.#procRoot = procRoot;
  }

  get size(): number {
    return this.#tracked.size;
  }

  track(process: WatchedProcess): void {
    const pid = Number(process.pid);
    this.#tracked.set(pid, { killed: false, process });
    const untrack = () => {
      if (this.#tracked.get(pid)?.process === process) {
        this.#tracked.delete(pid);
      }
      if (this.#tracked.size === 0 && this.#timer) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
    };
    process.wait().then(untrack, untrack);
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        this.#poll().catch((error: unknown) =>
          logger.error('[sandbox] watchdog poll failed', { error })
        );
      }, this.#pollMs);
      this.#timer.unref();
    }
  }

  async check(): Promise<LimitHit | undefined> {
    let processes: Map<number, ProcStat>;
    try {
      processes = await readProcesses({ procRoot: this.#procRoot });
    } catch (error) {
      return {
        kind: 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const roots: number[] = [];
    for (const [pid, tracked] of this.#tracked) {
      const stat = processes.get(pid);
      if (!stat) {
        continue;
      }
      tracked.startTime ??= stat.startTime;
      // Same pid, different start time: the command exited and the number was
      // reused, so it is not ours any more.
      if (tracked.startTime === stat.startTime) {
        roots.push(pid);
      }
    }
    const pids = descendants({ processes, roots });
    const usage = usageOf({ pids, processes });
    if (usage.threads > this.#limits.pids) {
      return { kind: 'pids', limit: this.#limits.pids, used: usage.threads };
    }
    if (usage.memoryBytes <= this.#limits.memoryBytes) {
      return;
    }
    const proportional = await Promise.all(
      pids.map((pid) => pssBytes({ pid, procRoot: this.#procRoot }))
    );
    const memoryBytes = pids.reduce(
      (sum, pid, index) =>
        sum + (proportional[index] ?? processes.get(pid)?.rssBytes ?? 0),
      0
    );
    if (memoryBytes > this.#limits.memoryBytes) {
      return {
        kind: 'memory',
        limit: this.#limits.memoryBytes,
        used: memoryBytes,
      };
    }
  }

  async killAll(hit: LimitHit): Promise<void> {
    const message = `\n[sandbox] killed: ${describeHit(hit)}\n`;
    // A killed command stays tracked until its handle settles, which can lag
    // the kill, so it is not killed and reported again by the next poll.
    const doomed = [...this.#tracked.values()].filter(({ killed }) => !killed);
    if (doomed.length === 0) {
      return;
    }
    logger.warn('[sandbox] killing commands over the fallback limits', {
      hit,
      commands: doomed.length,
    });
    await Promise.allSettled(
      doomed.map(async (tracked) => {
        tracked.killed = true;
        tracked.process.emitStderr(message);
        await tracked.process.kill();
      })
    );
  }

  // A slow scan is not stacked on by the next tick.
  #poll(): Promise<void> {
    this.#scan ??= this.check()
      .then((hit) => hit && this.killAll(hit))
      .then(() => undefined)
      .finally(() => {
        this.#scan = undefined;
      });
    return this.#scan;
  }

  async stop(): Promise<void> {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    await Promise.allSettled(
      [...this.#tracked.values()].map(({ process }) => process.kill())
    );
    this.#tracked.clear();
  }
}
