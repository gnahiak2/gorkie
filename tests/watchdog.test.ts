import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult } from '@mastra/core/workspace';
import type { ProcStat, WatchedProcess } from '../src/mastra/types';
import {
  descendants,
  describeHit,
  parseStat,
  pssBytes,
  readProcesses,
  usageOf,
  Watchdog,
} from '../src/mastra/workspace/watchdog';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function statLine({
  comm = 'sh',
  ppid,
  pid,
  rssPages = 0,
  startTime = 100,
  threads = 1,
}: {
  comm?: string;
  pid: number;
  ppid: number;
  rssPages?: number;
  startTime?: number;
  threads?: number;
}): string {
  // Fields 1 to 52 of proc(5); only 4, 20, 22 and 24 matter here.
  const fields = new Array<string>(49).fill('0');
  fields[0] = 'S';
  fields[1] = String(ppid);
  fields[17] = String(threads);
  fields[19] = String(startTime);
  fields[21] = String(rssPages);
  return `${pid} (${comm}) ${fields.join(' ')}\n`;
}

function fakeProc({
  processes,
  pss = {},
}: {
  processes: Record<number, Omit<Parameters<typeof statLine>[0], 'pid'>>;
  pss?: Record<number, number>;
}): string {
  const root = mkdtempSync(join(tmpdir(), 'fake-proc-'));
  dirs.push(root);
  for (const [pid, stat] of Object.entries(processes)) {
    mkdirSync(join(root, pid));
    writeFileSync(
      join(root, pid, 'stat'),
      statLine({ ...stat, pid: Number(pid) })
    );
  }
  for (const [pid, kilobytes] of Object.entries(pss)) {
    writeFileSync(
      join(root, pid, 'smaps_rollup'),
      `00400000-ff 0 [rollup]\nRss:  999 kB\nPss:               ${kilobytes} kB\n`
    );
  }
  writeFileSync(join(root, 'cpuinfo'), 'not a pid');
  mkdirSync(join(root, 'sys'));
  return root;
}

function fakeProcess({ pid }: { pid: number }) {
  let finish: () => void = () => undefined;
  const done = new Promise<CommandResult>((resolve) => {
    finish = () =>
      resolve({
        executionTimeMs: 0,
        exitCode: 0,
        stderr: '',
        stdout: '',
        success: true,
      });
  });
  const fake = {
    finish,
    killed: 0,
    stderr: '',
    pid: String(pid),
    emitStderr(data: string) {
      fake.stderr += data;
    },
    kill() {
      fake.killed += 1;
      return Promise.resolve(true);
    },
    wait: () => done,
  } satisfies WatchedProcess & Record<string, unknown>;
  return fake;
}

const mb = 1024 ** 2;

describe('parseStat', () => {
  test('reads ppid, threads, start time and resident size', () => {
    expect(
      parseStat(
        statLine({ pid: 5, ppid: 2, rssPages: 10, startTime: 77, threads: 4 })
      )
    ).toEqual({ ppid: 2, rssBytes: 40_960, startTime: 77, threads: 4 });
  });

  test('survives a command name with spaces and parentheses', () => {
    const line = statLine({
      comm: 'a) S 1 (b c',
      pid: 5,
      ppid: 9,
      rssPages: 1,
    });
    expect(parseStat(line).ppid).toBe(9);
  });

  test('rejects a truncated line instead of reading zeros', () => {
    expect(() => parseStat('5 (sh) S 1')).toThrow();
  });
});

describe('descendants', () => {
  const processes = new Map<number, ProcStat>([
    [10, { ppid: 1, rssBytes: 0, startTime: 100, threads: 1 }],
    [11, { ppid: 10, rssBytes: 0, startTime: 110, threads: 1 }],
    [12, { ppid: 11, rssBytes: 0, startTime: 120, threads: 1 }],
    [20, { ppid: 1, rssBytes: 0, startTime: 100, threads: 1 }],
    [21, { ppid: 20, rssBytes: 0, startTime: 100, threads: 1 }],
  ]);

  test('walks the whole subtree of every root, and nothing else', () => {
    expect(
      descendants({ processes, roots: [10] }).sort((a, b) => a - b)
    ).toEqual([10, 11, 12]);
    expect(
      descendants({ processes, roots: [10, 20] }).sort((a, b) => a - b)
    ).toEqual([10, 11, 12, 20, 21]);
  });

  test('does not count a root twice when one root sits under another', () => {
    expect(
      descendants({ processes, roots: [10, 11] }).sort((a, b) => a - b)
    ).toEqual([10, 11, 12]);
  });

  test('ignores a root that has gone', () => {
    expect(descendants({ processes, roots: [99] })).toEqual([]);
  });

  test('ignores a child that started before its parent (a recycled pid)', () => {
    const recycled = new Map(processes);
    recycled.set(12, { ppid: 11, rssBytes: 0, startTime: 50, threads: 1 });
    expect(
      descendants({ processes: recycled, roots: [10] }).sort((a, b) => a - b)
    ).toEqual([10, 11]);
  });

  test('terminates on a parent cycle', () => {
    const cyclic = new Map<number, ProcStat>([
      [1, { ppid: 2, rssBytes: 0, startTime: 1, threads: 1 }],
      [2, { ppid: 1, rssBytes: 0, startTime: 1, threads: 1 }],
    ]);
    expect(
      descendants({ processes: cyclic, roots: [1] }).sort((a, b) => a - b)
    ).toEqual([1, 2]);
  });
});

describe('usageOf', () => {
  test('sums memory and threads and counts processes', () => {
    const processes = new Map<number, ProcStat>([
      [1, { ppid: 0, rssBytes: 100, startTime: 1, threads: 3 }],
      [2, { ppid: 1, rssBytes: 50, startTime: 1, threads: 5 }],
    ]);
    expect(usageOf({ pids: [1, 2], processes })).toEqual({
      memoryBytes: 150,
      processes: 2,
      threads: 8,
    });
  });
});

describe('readProcesses', () => {
  test('reads numeric entries only and skips a process that vanished mid-scan', async () => {
    const procRoot = fakeProc({
      processes: { 10: { ppid: 1 }, 11: { ppid: 10 } },
    });
    // A directory without a stat file is a pid that exited after readdir.
    mkdirSync(join(procRoot, '12'));
    const processes = await readProcesses({ procRoot });
    expect([...processes.keys()].sort((a, b) => a - b)).toEqual([10, 11]);
  });

  test('throws on a stat it cannot read for any other reason', async () => {
    const procRoot = fakeProc({ processes: { 10: { ppid: 1 } } });
    writeFileSync(join(procRoot, '10', 'stat'), 'garbage');
    await expect(readProcesses({ procRoot })).rejects.toThrow();
  });
});

describe('pssBytes', () => {
  test('reads the proportional size, and is undefined when the file is absent', async () => {
    const procRoot = fakeProc({
      processes: { 10: { ppid: 1 }, 11: { ppid: 1 } },
      pss: { 10: 2048 },
    });
    expect(await pssBytes({ pid: 10, procRoot })).toBe(2048 * 1024);
    expect(await pssBytes({ pid: 11, procRoot })).toBeUndefined();
  });
});

describe('Watchdog.check', () => {
  const limits = { memoryBytes: 100 * mb, pids: 20 };
  const pages = (megabytes: number) => (megabytes * mb) / 4096;

  function watch({ procRoot }: { procRoot: string }) {
    return new Watchdog({ limits, pollMs: 60_000, procRoot });
  }

  test('passes a thread under both limits', async () => {
    const procRoot = fakeProc({
      processes: {
        10: { ppid: 1, rssPages: pages(40) },
        11: { ppid: 10, rssPages: pages(40), threads: 5 },
      },
    });
    const dog = watch({ procRoot });
    const root = fakeProcess({ pid: 10 });
    dog.track(root);
    expect(await dog.check()).toBeUndefined();
    await dog.stop();
  });

  test('counts descendants of every tracked command together', async () => {
    const procRoot = fakeProc({
      processes: {
        10: { ppid: 1, rssPages: pages(60) },
        20: { ppid: 1, rssPages: pages(60) },
        21: { ppid: 20, rssPages: pages(1) },
        30: { ppid: 1, rssPages: pages(500) },
      },
    });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toBeUndefined();
    dog.track(fakeProcess({ pid: 20 }));
    expect(await dog.check()).toMatchObject({ kind: 'memory' });
    await dog.stop();
  });

  test('uses the proportional size when the resident sum is over but shared pages explain it', async () => {
    const procRoot = fakeProc({
      pss: { 10: 30 * 1024, 11: 30 * 1024 },
      processes: {
        10: { ppid: 1, rssPages: pages(80) },
        11: { ppid: 10, rssPages: pages(80) },
      },
    });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toBeUndefined();
    await dog.stop();
  });

  test('falls back to the resident size when the proportional one is unreadable', async () => {
    const procRoot = fakeProc({
      processes: {
        10: { ppid: 1, rssPages: pages(80) },
        11: { ppid: 10, rssPages: pages(80) },
      },
    });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toMatchObject({
      kind: 'memory',
      limit: limits.memoryBytes,
    });
    await dog.stop();
  });

  test('counts threads, not just processes, against the pid limit', async () => {
    const procRoot = fakeProc({
      processes: { 10: { ppid: 1, threads: 15 }, 11: { ppid: 10, threads: 6 } },
    });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toEqual({ kind: 'pids', limit: 20, used: 21 });
    await dog.stop();
  });

  test('ignores a tracked pid that was recycled into a different process', async () => {
    const procRoot = fakeProc({
      processes: { 10: { ppid: 1, rssPages: pages(10), startTime: 100 } },
    });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toBeUndefined();
    writeFileSync(
      join(procRoot, '10', 'stat'),
      statLine({ pid: 10, ppid: 1, rssPages: pages(900), startTime: 999 })
    );
    expect(await dog.check()).toBeUndefined();
    await dog.stop();
  });

  test('ignores a tracked command that has already left /proc', async () => {
    const procRoot = fakeProc({ processes: { 11: { ppid: 1 } } });
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toBeUndefined();
    await dog.stop();
  });

  test('fails closed when /proc cannot be read', async () => {
    const dog = watch({ procRoot: join(tmpdir(), 'gorkie-no-such-proc') });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toMatchObject({ kind: 'unreadable' });
    await dog.stop();
  });

  test('fails closed when a stat cannot be parsed', async () => {
    const procRoot = fakeProc({ processes: { 10: { ppid: 1 } } });
    writeFileSync(join(procRoot, '10', 'stat'), 'garbage');
    const dog = watch({ procRoot });
    dog.track(fakeProcess({ pid: 10 }));
    expect(await dog.check()).toMatchObject({ kind: 'unreadable' });
    await dog.stop();
  });
});

describe('Watchdog kills', () => {
  test('kills every tracked command and tells each which limit was hit', async () => {
    const procRoot = fakeProc({
      processes: {
        10: { ppid: 1, rssPages: (200 * mb) / 4096 },
        20: { ppid: 1 },
      },
    });
    const dog = new Watchdog({
      limits: { memoryBytes: 100 * mb, pids: 20 },
      pollMs: 20,
      procRoot,
    });
    const first = fakeProcess({ pid: 10 });
    const second = fakeProcess({ pid: 20 });
    dog.track(first);
    dog.track(second);
    await Bun.sleep(150);
    expect(first.killed).toBeGreaterThan(0);
    expect(second.killed).toBeGreaterThan(0);
    expect(first.stderr).toContain('[sandbox] killed:');
    expect(first.stderr).toContain('memory');
    expect(first.stderr).toContain('100 MB');
    await dog.stop();
  });

  test('stops polling once the last command finishes', async () => {
    const procRoot = fakeProc({ processes: { 10: { ppid: 1 } } });
    const dog = new Watchdog({
      limits: { memoryBytes: mb, pids: 20 },
      pollMs: 20,
      procRoot,
    });
    const only = fakeProcess({ pid: 10 });
    dog.track(only);
    expect(dog.size).toBe(1);
    only.finish();
    await Bun.sleep(30);
    expect(dog.size).toBe(0);
  });

  test('describes each kind of hit', () => {
    expect(
      describeHit({ kind: 'memory', limit: 100 * mb, used: 300 * mb })
    ).toContain('300 MB');
    expect(describeHit({ kind: 'pids', limit: 20, used: 25 })).toContain('25');
    expect(describeHit({ kind: 'unreadable', reason: 'EIO' })).toContain('EIO');
  });
});
