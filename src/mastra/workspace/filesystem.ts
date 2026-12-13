import { constants } from 'node:fs';
import { type FileHandle, lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import {
  LocalFilesystem,
  PermissionError,
  type ReadOptions,
} from '@mastra/core/workspace';
import { file as fileLimits } from '../config';

// The flags are distinct bits, so adding them is the same as or-ing them.
const readFlags = constants.O_RDONLY + constants.O_NOFOLLOW;
const appendFlags =
  constants.O_WRONLY +
  constants.O_CREAT +
  constants.O_NOFOLLOW +
  constants.O_APPEND;
const truncateFlags =
  constants.O_WRONLY +
  constants.O_CREAT +
  constants.O_NOFOLLOW +
  constants.O_TRUNC;

export class SandboxFilesystem extends LocalFilesystem {
  constructor(basePath: string) {
    super({ basePath, contained: true });
  }

  override async readFile(
    inputPath: string,
    options?: ReadOptions
  ): Promise<string | Buffer> {
    const { size } = await this.stat(inputPath);
    if (size > fileLimits.maxReadBytes) {
      throw new Error(
        `${inputPath} is ${Math.round(size / 1_000_000)}MB, over the ${Math.round(fileLimits.maxReadBytes / 1_000_000)}MB read limit. Read a slice with execute_command (head, sed, tail) instead.`
      );
    }
    return super.readFile(inputPath, options);
  }

  // The sandbox shares the directory and can swap a path for a symlink at any
  // moment, so every handle is opened on the canonical path with O_NOFOLLOW and
  // the path is resolved again afterwards.
  async openRead(inputPath: string): Promise<FileHandle> {
    const target = this.resolveAbsolutePath(inputPath);
    if (!target) {
      throw new PermissionError(inputPath, 'access');
    }
    const canonical = await this.canonicalInside({ inputPath, target });
    const handle = await open(canonical, readFlags);
    try {
      const [opened, current] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(canonical, { bigint: true }),
      ]);
      const again = await this.canonicalInside({ inputPath, target });
      if (
        again !== canonical ||
        opened.dev !== current.dev ||
        opened.ino !== current.ino
      ) {
        throw new PermissionError(inputPath, 'access');
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async openWrite({
    append,
    inputPath,
  }: {
    append: boolean;
    inputPath: string;
  }): Promise<FileHandle> {
    const target = this.resolveAbsolutePath(inputPath);
    if (!target) {
      throw new PermissionError(inputPath, 'access');
    }
    await this.mkdir(dirname(target));
    await this.canonicalInside({ inputPath, target: dirname(target) });
    return open(target, append ? appendFlags : truncateFlags, 0o644);
  }

  private async canonicalInside({
    inputPath,
    target,
  }: {
    inputPath: string;
    target: string;
  }): Promise<string> {
    const [base, canonical] = await Promise.all([
      realpath(this.basePath),
      realpath(target),
    ]);
    const path = relative(base, canonical);
    if (path === '..' || path.startsWith('../') || isAbsolute(path)) {
      throw new PermissionError(inputPath, 'access');
    }
    return canonical;
  }
}
