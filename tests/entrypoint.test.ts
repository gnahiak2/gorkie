import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = readFileSync(
  `${import.meta.dir}/../docker-entrypoint.sh`,
  'utf8'
);
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

const full = '000001ffffffffff';
const withoutSetpcap = '000001fffffffeff';

// The script runs for real, with its three fixed paths pointed at fixtures and
// the commands that need root replaced by stubs that log what they were given.
function entrypoint({
  capEff = full,
  cgroupFiles = 'writable',
  mountFails = false,
  sandboxOwner = 'bun',
}: {
  capEff?: string;
  cgroupFiles?: 'blocked' | 'missing' | 'writable';
  mountFails?: boolean;
  sandboxOwner?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), 'entrypoint-'));
  dirs.push(root);
  const bin = join(root, 'bin');
  const log = join(root, 'calls.log');
  mkdirSync(bin);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'mount',
    `echo "mount $*" >> "${log}"\n${mountFails ? 'echo "mount: permission denied" >&2; exit 32' : 'exit 0'}`
  );
  stub('chown', `echo "chown $*" >> "${log}"`);
  stub('stat', `echo ${sandboxOwner}`);
  stub('setpriv', `echo "setpriv $*" >> "${log}"; echo "pid=$$" >> "${log}"`);

  const cgroup = join(root, 'cgroup');
  if (cgroupFiles !== 'missing') {
    mkdirSync(cgroup);
    writeFileSync(join(cgroup, 'cgroup.procs'), '1\n2\n');
    writeFileSync(join(cgroup, 'cgroup.subtree_control'), '');
  }
  if (cgroupFiles === 'blocked') {
    // Writing the file fails, which is how a controller the kernel refuses
    // shows up half way through the setup.
    rmSync(join(cgroup, 'cgroup.subtree_control'));
    mkdirSync(join(cgroup, 'cgroup.subtree_control'));
  }
  const status = join(root, 'status');
  writeFileSync(status, `Name:\tsh\nCapEff:\t${capEff}\n`);
  const sandbox = join(root, 'sandbox');
  mkdirSync(sandbox);

  const patched = script
    .replace('cgroup=/sys/fs/cgroup', `cgroup=${cgroup}`)
    .replace('status=/proc/self/status', `status=${status}`)
    .replace('sandbox=/sandbox', `sandbox=${sandbox}`);
  const file = join(root, 'entrypoint.sh');
  writeFileSync(file, patched);
  const run = Bun.spawnSync(['sh', file, 'bun', 'start'], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const calls = (() => {
    try {
      return readFileSync(log, 'utf8');
    } catch {
      return '';
    }
  })();
  return {
    calls,
    cgroup,
    code: run.exitCode,
    sandbox,
    stderr: run.stderr.toString(),
  };
}

describe('when the cgroup filesystem cannot be made writable', () => {
  const result = entrypoint({ cgroupFiles: 'missing', mountFails: true });

  test('it warns on stderr, with the reason, and goes on', () => {
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('cannot be made writable');
    expect(result.stderr).toContain('permission denied');
  });

  test('it still drops to bun with no capabilities', () => {
    expect(result.calls).toContain(
      'setpriv --reuid=bun --regid=bun --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- bun start'
    );
  });

  test('it builds no cgroup tree', () => {
    expect(result.calls).not.toContain('chown -R');
  });
});

describe('when it is writable', () => {
  test('it builds the tree as before and enters the bot leaf', () => {
    const result = entrypoint({});
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const { cgroup } = result;
    expect(readFileSync(join(cgroup, 'init/cgroup.procs'), 'utf8')).toContain(
      '2'
    );
    expect(
      readFileSync(join(cgroup, 'cgroup.subtree_control'), 'utf8')
    ).toContain('+cpu +memory +pids');
    expect(
      readFileSync(join(cgroup, 'gorkie/cgroup.subtree_control'), 'utf8')
    ).toContain('+cpu +memory +pids');
    const shell = /pid=(\d+)/.exec(result.calls)?.[1] ?? 'no pid logged';
    expect(
      readFileSync(join(cgroup, 'gorkie/bot/cgroup.procs'), 'utf8').trim()
    ).toBe(shell);
    expect(result.calls).toContain(`chown -R bun:bun ${cgroup}/gorkie`);
    expect(result.calls).toContain('mount -o remount,rw');
  });

  test('a failure part way through stops the container instead of starting the bot', () => {
    const result = entrypoint({ cgroupFiles: 'blocked' });
    expect(result.code).not.toBe(0);
    expect(result.calls).not.toContain('setpriv');
  });
});

describe('the bounding set', () => {
  test('is dropped when CAP_SETPCAP is present', () => {
    const result = entrypoint({ capEff: full });
    expect(result.calls).toContain('--bounding-set=-all');
    expect(result.stderr).not.toContain('CAP_SETPCAP');
  });

  test('is the only flag skipped when CAP_SETPCAP is missing, and it says so', () => {
    const result = entrypoint({ capEff: withoutSetpcap });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('CAP_SETPCAP is missing');
    expect(result.calls).toContain(
      'setpriv --reuid=bun --regid=bun --init-groups --inh-caps=-all --no-new-privs -- bun start'
    );
    expect(result.calls).not.toContain('bounding');
  });
});

describe('/sandbox ownership', () => {
  test('is left alone when bun already owns it', () => {
    expect(entrypoint({ sandboxOwner: 'bun' }).calls).not.toMatch(
      /chown bun:bun \S*sandbox$/m
    );
  });

  test('is taken over, the directory only, when root owns it', () => {
    const result = entrypoint({ sandboxOwner: 'root' });
    expect(result.calls).toContain(`chown bun:bun ${result.sandbox}\n`);
    expect(result.calls).not.toContain(`chown -R bun:bun ${result.sandbox}`);
  });
});
