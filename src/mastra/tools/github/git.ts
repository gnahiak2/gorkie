import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sandbox as sandboxConfig } from '../../config';
import { githubAccessToken } from '../../lib/github';
import type { GorkieSandbox } from '../../workspace/sandbox';

const run = promisify(execFile);

// GitHub names are case-insensitive, so a checkout and a push that spell the
// owner differently must still land in the same directory.
export const clonePath = ({
  repository,
  sandbox,
}: {
  repository: string;
  sandbox: GorkieSandbox;
}): string =>
  join(sandbox.workingDirectory, repository.toLowerCase().replace('/', '__'));

// Local git, inside the sandbox. Anything that needs the network runs on the
// host instead (hostGit), so the sandbox never sees a credential.
export const sandboxGit = async ({
  args,
  cwd,
  sandbox,
}: {
  args: string[];
  cwd?: string;
  sandbox: GorkieSandbox;
}): Promise<string> => {
  if (!sandbox.executeCommand) {
    throw new Error('The sandbox cannot run commands.');
  }
  const result = await sandbox.executeCommand('git', args, {
    cwd,
    timeout: sandboxConfig.gitTimeout,
  });
  if (!result.success) {
    throw new Error(
      `git exited ${result.exitCode}: ${(result.stderr || result.stdout).trim()}`
    );
  }
  return result.stdout.trim();
};

export const requireToken = async (userId: string): Promise<string> => {
  const token = await githubAccessToken(userId);
  if (!token) {
    throw new Error('GitHub is not connected. Ask them to sign in again.');
  }
  return token;
};

// Runs git on the host, so nothing the sandbox controls may configure it: the
// environment is rebuilt from nothing, global and system config are off, hooks
// are off, and every repository handed to it is a scratch one made here. The
// token travels only in this process's environment, scoped to github.com.
export const hostGit = async ({
  args,
  cwd,
  token,
}: {
  args: string[];
  cwd: string;
  token?: string;
}): Promise<string> => {
  const config = [
    ['core.hooksPath', '/dev/null'],
    ...(token
      ? [
          [
            'http.https://github.com/.extraheader',
            `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
          ],
        ]
      : []),
  ];
  try {
    const { stdout } = await run('git', args, {
      cwd,
      timeout: sandboxConfig.gitTimeout,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: cwd,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_CONFIG_COUNT: String(config.length),
        ...Object.fromEntries(
          config.flatMap(([key, value], index) => [
            [`GIT_CONFIG_KEY_${index}`, key],
            [`GIT_CONFIG_VALUE_${index}`, value],
          ])
        ),
      },
    });
    return stdout.trim();
  } catch (error) {
    const detail =
      error instanceof Error && 'stderr' in error
        ? String(error.stderr).trim()
        : String(error);
    // biome-ignore lint/style/useErrorCause: the cause carries the command's environment handling; only git's own message is kept
    throw new Error(`git failed: ${detail}`);
  }
};

// Scratch space shares a filesystem with the thread directories, so a finished
// repository can be renamed into one without copying, and sits outside every
// directory a sandbox can see.
export const withScratch = async <T>(
  work: (scratch: string) => Promise<T>
): Promise<T> => {
  const parent = join(sandboxConfig.root, '.tmp');
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, 'git-'));
  try {
    return await work(scratch);
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
};

export const uniqueName = (prefix: string): string =>
  `${prefix}${randomBytes(4).toString('hex')}`;

// One network git operation per sandbox at a time: two would fight over the
// same checkout.
const queues = new Map<string, Promise<unknown>>();

export const serialize = async <T>({
  key,
  work,
}: {
  key: string;
  work: () => Promise<T>;
}): Promise<T> => {
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  queues.set(key, settled);
  try {
    return await next;
  } finally {
    if (queues.get(key) === settled) {
      queues.delete(key);
    }
  }
};
