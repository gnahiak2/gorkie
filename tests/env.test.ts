import { describe, expect, test } from 'bun:test';

async function evaluate({
  overrides,
  script,
}: {
  overrides: Record<string, string>;
  script: string;
}) {
  const child = Bun.spawn(['bun', '-e', script], {
    cwd: `${import.meta.dir}/..`,
    // CI forces colour, which would wrap a logged number in escape codes.
    env: { ...process.env, FORCE_COLOR: '0', ...overrides },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stderr, stdout: stdout.trim() };
}

const read =
  "import('@/env').then(({ env }) => console.log(JSON.stringify([env.SANDBOX_WITHOUT_CGROUPS, env.SHUTDOWN_DRAIN_MS ?? null, env.WEBHOOK_PORT])))";
const drain =
  "import('@/mastra/config').then(({ shutdown }) => console.log(shutdown.drainTimeoutMs))";

describe('SANDBOX_WITHOUT_CGROUPS', () => {
  test('defaults to refuse', async () => {
    const { stdout } = await evaluate({
      overrides: { SANDBOX_WITHOUT_CGROUPS: '' },
      script: read,
    });
    expect(JSON.parse(stdout)[0]).toBe('refuse');
  });

  test('accepts fallback', async () => {
    const { stdout } = await evaluate({
      overrides: { SANDBOX_WITHOUT_CGROUPS: 'fallback' },
      script: read,
    });
    expect(JSON.parse(stdout)[0]).toBe('fallback');
  });

  test('rejects anything else, so a typo cannot silently relax the limits', async () => {
    const { code, stderr } = await evaluate({
      overrides: { SANDBOX_WITHOUT_CGROUPS: 'allow' },
      script: read,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('SANDBOX_WITHOUT_CGROUPS');
  });
});

describe('WEBHOOK_PORT', () => {
  test('defaults to 3000', async () => {
    const { stdout } = await evaluate({
      overrides: { PORT: '', WEBHOOK_PORT: '' },
      script: read,
    });
    expect(JSON.parse(stdout)[2]).toBe(3000);
  });

  test('rejects the Mastra server port, so the public listener cannot collide', async () => {
    const { code, stderr } = await evaluate({
      overrides: { PORT: '', WEBHOOK_PORT: '4111' },
      script: read,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('WEBHOOK_PORT');
  });

  test('rejects the configured PORT', async () => {
    const { code, stderr } = await evaluate({
      overrides: { PORT: '4000', WEBHOOK_PORT: '4000' },
      script: read,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('WEBHOOK_PORT');
  });

  for (const bad of ['0', '-5', '1.5', '65536', 'soon']) {
    test(`rejects ${bad}`, async () => {
      const { code, stderr } = await evaluate({
        overrides: { WEBHOOK_PORT: bad },
        script: read,
      });
      expect(code).not.toBe(0);
      expect(stderr).toContain('WEBHOOK_PORT');
    });
  }
});

describe('SLACK_SIGNING_SECRET', () => {
  test('is required', async () => {
    const { code, stderr } = await evaluate({
      overrides: { SLACK_SIGNING_SECRET: '' },
      script: read,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('SLACK_SIGNING_SECRET');
  });
});

describe('SHUTDOWN_DRAIN_MS', () => {
  test('is optional', async () => {
    const { stdout } = await evaluate({
      overrides: { SHUTDOWN_DRAIN_MS: '' },
      script: read,
    });
    expect(JSON.parse(stdout)[1]).toBeNull();
  });

  test('parses a positive integer', async () => {
    const { stdout } = await evaluate({
      overrides: { SHUTDOWN_DRAIN_MS: '10000' },
      script: read,
    });
    expect(JSON.parse(stdout)[1]).toBe(10_000);
  });

  for (const bad of ['0', '-5', '1.5', 'soon']) {
    test(`rejects ${bad}`, async () => {
      const { code, stderr } = await evaluate({
        overrides: { SHUTDOWN_DRAIN_MS: bad },
        script: read,
      });
      expect(code).not.toBe(0);
      expect(stderr).toContain('SHUTDOWN_DRAIN_MS');
    });
  }

  test('sets the drain when present', async () => {
    const { stdout } = await evaluate({
      overrides: { NODE_ENV: 'production', SHUTDOWN_DRAIN_MS: '10000' },
      script: drain,
    });
    expect(stdout).toBe('10000');
  });

  test("keeps today's drain when absent", async () => {
    for (const [nodeEnv, expected] of [
      ['production', '120000'],
      ['development', '10000'],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: two cases
      const { stdout } = await evaluate({
        overrides: { NODE_ENV: nodeEnv, SHUTDOWN_DRAIN_MS: '' },
        script: drain,
      });
      expect(stdout).toBe(expected);
    }
  });
});
