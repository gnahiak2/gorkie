import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalSandbox } from '@mastra/core/workspace';
import { sandbox as config } from '../config';
import { logger } from '../lib/logger';
import { sandboxPrompt } from '../prompts/features/sandbox';
import { SandboxFilesystem } from './filesystem';
import {
  commandsExempt,
  createCgroup,
  killCgroup,
  removeCgroup,
} from './limits';

export function threadHash(threadId: string): string {
  return createHash('sha256').update(threadId).digest('hex').slice(0, 32);
}

export class GorkieSandbox extends LocalSandbox {
  readonly filesystem: SandboxFilesystem;
  lastUsedAt = Date.now();
  private readonly cgroupName: string;
  private cgroup: string | undefined;
  private cgroupError: unknown;

  constructor(threadId: string) {
    const hash = threadHash(threadId);
    const workdir = join(config.root, hash);
    super({
      id: `gorkie-${hash}`,
      workingDirectory: workdir,
      isolation: 'bwrap',
      timeout: config.executionTimeout,
      // Nothing from the host environment reaches the sandbox: the bot's own
      // variables hold model keys and tokens. PATH is spelled out because the
      // default would copy the host's.
      env: {
        PATH: `${workdir}/.local/bin:${workdir}/.npm-global/bin:/usr/local/bin:/usr/bin:/bin`,
        HOME: workdir,
        LANG: 'C.UTF-8',
        SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'gorkie-agent',
        GIT_AUTHOR_EMAIL: 'gorkie@agentmail.to',
        GIT_COMMITTER_NAME: 'gorkie-agent',
        GIT_COMMITTER_EMAIL: 'gorkie@agentmail.to',
        PIP_USER: '1',
        PIP_BREAK_SYSTEM_PACKAGES: '1',
        PYTHONUSERBASE: `${workdir}/.local`,
        NPM_CONFIG_PREFIX: `${workdir}/.npm-global`,
        CLOAKBROWSER_CACHE_DIR: '/opt/cloakbrowser',
        CLOAKBROWSER_AUTO_UPDATE: 'false',
      },
      nativeSandbox: {
        // Accepted for now: the sandbox shares the host network, so it can
        // reach loopback and the Docker network. See TODO.md.
        allowNetwork: true,
        readOnlyPaths: [
          '/etc/gitconfig',
          '/etc/git',
          '/etc/fonts',
          '/etc/ImageMagick-6',
          '/etc/ImageMagick-7',
        ].filter((path) => existsSync(path)),
      },
      instructions: sandboxPrompt({ workdir }),
    });
    this.cgroupName = `sbx-${hash}`;
    this.filesystem = new SandboxFilesystem(workdir);
    this.setOnStart(() => async () => {
      try {
        this.cgroup = await createCgroup(this.cgroupName);
        this.cgroupError = undefined;
      } catch (error) {
        this.cgroup = undefined;
        this.cgroupError = error;
        logger.warn('[sandbox] resource limits are unavailable', { error });
      }
    });
  }

  // bwrap fails the command if it cannot mount a fresh /proc, which is the
  // only thing hiding the bot's own environment, so there is no fallback.
  override wrapCommandForIsolation(command: string): {
    args: string[];
    command: string;
  } {
    const wrapped = super.wrapCommandForIsolation(command);
    if (commandsExempt()) {
      return wrapped;
    }
    if (!this.cgroup) {
      throw new Error(
        `Resource limits are unavailable, so the command was not run: ${this.cgroupError instanceof Error ? this.cgroupError.message : 'the cgroup was not set up'}`
      );
    }
    // exec keeps the pid, so the process group the manager kills is the
    // sandbox's own.
    return {
      command: 'sh',
      args: [
        '-c',
        'echo $$ > "$1/cgroup.procs" && shift && exec "$@"',
        'sh',
        this.cgroup,
        wrapped.command,
        ...wrapped.args,
      ],
    };
  }

  override async stop(): Promise<void> {
    await super.stop();
    if (this.cgroup) {
      await killCgroup(this.cgroup);
    }
  }

  override async destroy(): Promise<void> {
    await super.destroy();
    if (this.cgroup) {
      await killCgroup(this.cgroup);
      await removeCgroup(this.cgroup);
      this.cgroup = undefined;
    }
  }

  async release(): Promise<void> {
    await this._stop();
    const now = new Date();
    this.lastUsedAt = now.getTime();
    // The directory's mtime is what the disk sweep reads as last use.
    await utimes(this.workingDirectory, now, now);
  }

  async wipe(): Promise<void> {
    await this._destroy();
    await rm(this.workingDirectory, { force: true, recursive: true });
  }
}
