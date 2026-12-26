import { describe, expect, test } from 'bun:test';
import { RequestContext } from '@mastra/core/request-context';
import { sandbox as config } from '../src/mastra/config';
import { runWithLimits } from '../src/mastra/workspace/limits';
import { GorkieSandbox } from '../src/mastra/workspace/sandbox';

function sandboxFor({
  cgroup,
  policy,
}: {
  cgroup?: string;
  policy: 'fallback' | 'refuse';
}) {
  const sandbox = new GorkieSandbox({ policy, threadId: `policy-${policy}` });
  if (cgroup) {
    Reflect.set(sandbox, 'cgroup', cgroup);
  }
  return sandbox;
}

function asUser(userId: string) {
  const requestContext = new RequestContext();
  requestContext.set('channel', { userId });
  return requestContext;
}

describe('without a cgroup', () => {
  test('refuse fails a limited command and names the cause', () => {
    const sandbox = sandboxFor({ policy: 'refuse' });
    expect(() => sandbox.wrapCommandForIsolation('echo hi')).toThrow(
      'Resource limits are unavailable'
    );
  });

  test('fallback runs it under nice and prlimit around the same bwrap', () => {
    const { args, command } = sandboxFor({
      policy: 'fallback',
    }).wrapCommandForIsolation('echo hi');
    expect(command).toBe('nice');
    expect(args.slice(0, 2)).toEqual(['-n', String(config.fallback.niceness)]);
    expect(args).toContain('prlimit');
    expect(args).toContain('--core=0');
    expect(args).toContain(`--nproc=${config.fallback.nprocCeiling}`);
    expect(args).toContain(`--cpu=${config.executionTimeout / 1000}`);
    const bwrap = args.indexOf('bwrap');
    expect(args[bwrap - 1]).toBe('--');
    expect(args.slice(bwrap)).toContain('--unshare-pid');
    expect(args.slice(bwrap)).toContain('--proc');
    expect(args.slice(-3)).toEqual(['sh', '-c', 'echo hi']);
  });

  test('fallback sizes the tmpfs that /tmp is mounted from', () => {
    const { args } = sandboxFor({
      policy: 'fallback',
    }).wrapCommandForIsolation('true');
    const tmpfs = args.indexOf('--tmpfs');
    expect(args[tmpfs + 1]).toBe('/tmp');
    expect(args.slice(tmpfs - 2, tmpfs)).toEqual([
      '--size',
      String(config.fallback.tmpBytes),
    ]);
  });

  test('fallback sets no address-space limit', () => {
    const { args } = sandboxFor({
      policy: 'fallback',
    }).wrapCommandForIsolation('true');
    expect(args.some((arg) => arg.startsWith('--as'))).toBe(false);
  });
});

describe('with a cgroup', () => {
  for (const policy of ['refuse', 'fallback'] as const) {
    test(`${policy} moves the command into it and applies no fallback`, () => {
      const { args, command } = sandboxFor({
        cgroup: '/sys/fs/cgroup/gorkie/sbx-x',
        policy,
      }).wrapCommandForIsolation('echo hi');
      expect(command).toBe('sh');
      expect(args.slice(0, 4)).toEqual([
        '-c',
        'echo $$ > "$1/cgroup.procs" && shift && exec "$@"',
        'sh',
        '/sys/fs/cgroup/gorkie/sbx-x',
      ]);
      expect(args).not.toContain('prlimit');
      expect(args).not.toContain('--size');
    });
  }
});

describe('exempt commands', () => {
  const plain = (args: string[]) => args.at(-3) === 'sh';

  for (const policy of ['refuse', 'fallback'] as const) {
    test(`a moderator's command runs bare bwrap under ${policy}, with no limits`, () => {
      const sandbox = sandboxFor({ policy });
      const { args, command } = runWithLimits({
        requestContext: asUser('U0MODERATOR'),
        work: () => sandbox.wrapCommandForIsolation('echo hi'),
      });
      expect(command).toBe('bwrap');
      expect(plain(args)).toBe(true);
      expect(args).not.toContain('--size');
    });
  }

  test('an ordinary user is limited', () => {
    const sandbox = sandboxFor({ policy: 'refuse' });
    expect(() =>
      runWithLimits({
        requestContext: asUser('U0ORDINARY'),
        work: () => sandbox.wrapCommandForIsolation('echo hi'),
      })
    ).toThrow('Resource limits are unavailable');
  });

  test('an unknown user is limited', () => {
    const sandbox = sandboxFor({ policy: 'refuse' });
    expect(() =>
      runWithLimits({
        requestContext: undefined,
        work: () => sandbox.wrapCommandForIsolation('echo hi'),
      })
    ).toThrow('Resource limits are unavailable');
  });
});
