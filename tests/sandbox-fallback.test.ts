import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { RequestContext } from '@mastra/core/request-context';
import { sandbox as config } from '../src/mastra/config';
import { runWithLimits } from '../src/mastra/workspace/limits';
import { GorkieSandbox } from '../src/mastra/workspace/sandbox';

const bwrap = spawnSync('bwrap', [
  '--unshare-pid',
  '--proc',
  '/proc',
  '--ro-bind',
  '/',
  '/',
  'true',
]);
const python = spawnSync('python3', ['--version']);
const noBwrap =
  bwrap.status === 0
    ? ''
    : `bwrap cannot run here: ${bwrap.error?.message ?? bwrap.stderr.toString().trim()}`;
const noPython = python.status === 0 ? '' : 'python3 is not installed';
if (noBwrap || noPython) {
  console.warn(`SKIPPED real sandbox tests: ${noBwrap || noPython}`);
}
const real = noBwrap ? test.skip : test;
const withPython = noBwrap || noPython ? test.skip : test;

function running(marker: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(marker);
      } catch {
        return false;
      }
    })
    .map(Number);
}

async function settled(marker: string): Promise<number[]> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (running(marker).length === 0) {
      break;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polling
    await Bun.sleep(50);
  }
  return running(marker);
}

const original = { ...config.limits };
let sandbox: GorkieSandbox;

beforeAll(async () => {
  if (noBwrap) {
    return;
  }
  config.limits.memoryBytes = 150 * 1024 ** 2;
  config.limits.pids = 40;
  sandbox = new GorkieSandbox({ policy: 'fallback', threadId: 'e2e' });
  await sandbox.start();
});

afterAll(async () => {
  Object.assign(config.limits, original);
  await sandbox?.destroy();
});

async function run({
  command,
  timeout,
}: {
  command: string;
  timeout?: number;
}) {
  const handle = await sandbox.processes.spawn(command, { timeout });
  return handle.wait();
}

describe(`the fallback limits on a real command${noBwrap ? ` (SKIPPED: ${noBwrap})` : ''}`, () => {
  real('runs a normal command and leaves nothing behind', async () => {
    const result = await run({
      command:
        "echo out; echo err >&2; nice; grep -E 'core file|processes|cpu time' /proc/self/limits",
    });
    expect(result.success).toBe(true);
    expect(result.stdout).toContain('out');
    expect(result.stdout).toContain(`${config.fallback.niceness}`);
    expect(result.stdout).toMatch(/core file size\s+0\s+0/);
    expect(result.stdout).toMatch(
      new RegExp(
        `processes\\s+${config.fallback.nprocCeiling}\\s+${config.fallback.nprocCeiling}`
      )
    );
    expect(result.stdout).toMatch(
      new RegExp(
        `cpu time\\s+${config.executionTimeout / 1000}\\s+${config.executionTimeout / 1000}`
      )
    );
    expect(result.stderr).toContain('err');
    expect(result.stderr).not.toContain('[sandbox] killed');
  });

  real('caps /tmp at the configured size', async () => {
    const result = await run({
      command:
        'df -k /tmp | tail -1; head -c 300000000 /dev/zero > /tmp/x; echo rc=$?',
    });
    expect(result.stdout).toContain(`${config.fallback.tmpBytes / 1024}`);
    expect(result.stdout).not.toContain('rc=0');
    expect(result.stderr).toMatch(/No space left/i);
  });

  withPython(
    'kills a command, with its descendants, over the memory limit',
    async () => {
      const result = await run({
        command:
          'python3 -c "import time; x = b\'x\' * (400 * 2**20); time.sleep(60)" 31411 & wait',
      });
      expect(result.killed).toBe(true);
      expect(result.success).toBe(false);
      expect(result.stderr).toContain('[sandbox] killed:');
      expect(result.stderr).toContain('memory');
      expect(await settled('31411')).toEqual([]);
    }
  );

  real(
    'kills a command, with its descendants, over the process limit',
    async () => {
      const result = await run({
        command: 'for i in $(seq 1 80); do sleep 31412 & done; wait',
      });
      expect(result.killed).toBe(true);
      expect(result.stderr).toContain('[sandbox] killed:');
      expect(result.stderr).toContain('processes and threads');
      expect(await settled('31412')).toEqual([]);
    }
  );

  real(
    'stops a daemon that escaped with setsid and a double fork',
    async () => {
      const result = await run({
        command:
          '(setsid sleep 31413 &); (sleep 31414 & ) & nohup sleep 31415 >/dev/null 2>&1 & echo started',
      });
      expect(result.success).toBe(true);
      expect(await settled('3141')).toEqual([]);
    }
  );

  real('enforces the execution timeout and kills the whole group', async () => {
    const result = await run({
      command: 'sleep 31416 & sleep 31417',
      timeout: 600,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(await settled('3141')).toEqual([]);
  });

  real('keeps a background command killable by its handle', async () => {
    const handle = await sandbox.processes.spawn('sleep 31418');
    expect(running('31418').length).toBeGreaterThan(0);
    await handle.kill();
    await handle.wait();
    expect(await settled('31418')).toEqual([]);
  });

  withPython(
    'leaves a moderator command alone at the same memory',
    async () => {
      const requestContext = new RequestContext();
      requestContext.set('channel', { userId: 'U0MODERATOR' });
      const handle = await runWithLimits({
        requestContext,
        work: () =>
          sandbox.processes.spawn(
            'python3 -c "import time; x = b\'x\' * (400 * 2**20); time.sleep(1.5)" 31419'
          ),
      });
      const result = await handle.wait();
      expect(result.success).toBe(true);
      expect(result.stderr).not.toContain('[sandbox] killed');
    }
  );
});
