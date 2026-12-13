import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  buildProgramModule,
  buildRunner,
  type CodeModeToolResult,
  type CodeModeTransport,
  FRAME_PREFIX,
  sanitizeToolId,
} from '@mastra/core/tools';
import type { ProcessHandle } from '@mastra/core/workspace';
import { transformSync } from 'esbuild';
import { z } from 'zod';
import { GorkieSandbox } from './sandbox';

const errorSchema = z.looseObject({
  message: z.string(),
  name: z.string().optional(),
});

const frameSchema = z.discriminatedUnion('type', [
  z.looseObject({
    type: z.literal('rpc'),
    id: z.number(),
    tool: z.string(),
    args: z.unknown(),
  }),
  z.looseObject({ type: z.literal('log'), message: z.string() }),
  z.looseObject({
    type: z.literal('done'),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: errorSchema.optional(),
  }),
]);

// The core stdio transport writes the runner to the host tmpdir, which is not
// visible inside bwrap's own /tmp. The program and runner go into the thread's
// directory through the contained filesystem instead, and esbuild strips the
// types on the host so the sandbox's node version does not matter.
export class LocalCodeModeTransport implements CodeModeTransport {
  async run(
    opts: Parameters<CodeModeTransport['run']>[0]
  ): Promise<CodeModeToolResult> {
    const { sandbox, program, toolIds, dispatch, timeout, abortSignal } = opts;
    if (!(sandbox instanceof GorkieSandbox)) {
      throw new Error('LocalCodeModeTransport requires a GorkieSandbox');
    }
    await sandbox.ensureRunning();
    const { filesystem } = sandbox;
    const suffix = randomBytes(4).toString('hex');
    const relative = `.codemode/${suffix}`;
    const dir = join(sandbox.workingDirectory, relative);
    const programPath = join(dir, `program-${suffix}.mjs`);
    const runnerPath = join(dir, `runner-${suffix}.mjs`);
    const allowed = new Set(toolIds);
    const logs: string[] = [];
    let stderr = '';
    let done: CodeModeToolResult | undefined;
    let buffer = '';
    let resolveDone: () => void = () => undefined;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    try {
      await filesystem.writeFile(
        programPath,
        transformSync(buildProgramModule(program), {
          loader: 'ts',
          target: 'es2022',
        }).code
      );
      await filesystem.writeFile(
        runnerPath,
        buildRunner({
          programModule: `file://${programPath}`,
          externals: toolIds.map((toolId) => ({
            toolId,
            externalName: sanitizeToolId(toolId),
          })),
        })
      );
      let handle: ProcessHandle | undefined;
      const respond = async (response: {
        error?: { message: string; name?: string };
        id: number;
        ok: boolean;
        result?: unknown;
      }) => {
        await handle?.sendStdin(
          `${JSON.stringify({ type: 'rpc-result', ...response })}\n`
        );
      };
      const serve = async (frame: {
        args: unknown;
        id: number;
        tool: string;
      }) => {
        if (!allowed.has(frame.tool)) {
          await respond({
            id: frame.id,
            ok: false,
            error: {
              message: `Tool "${frame.tool}" is not available in Code Mode`,
              name: 'NotAllowedError',
            },
          });
          return;
        }
        try {
          await respond({
            id: frame.id,
            ok: true,
            result: await dispatch(frame.tool, frame.args),
          });
        } catch (error) {
          await respond({
            id: frame.id,
            ok: false,
            error: {
              message: error instanceof Error ? error.message : String(error),
              name: error instanceof Error ? error.name : undefined,
            },
          });
        }
      };
      handle = await sandbox.processes.spawn(`node ${runnerPath}`, {
        cwd: dir,
        abortSignal,
        onStderr: (chunk) => {
          stderr += chunk;
        },
        onStdout: (chunk) => {
          buffer += chunk;
          let index = buffer.indexOf('\n');
          while (index >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            index = buffer.indexOf('\n');
            if (!line.startsWith(FRAME_PREFIX)) {
              continue;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(line.slice(FRAME_PREFIX.length));
            } catch {
              // A line that merely starts with the prefix but is not JSON is
              // stray program output, not a frame.
              continue;
            }
            const frame = frameSchema.safeParse(raw);
            if (!frame.success) {
              continue;
            }
            if (frame.data.type === 'log') {
              logs.push(frame.data.message);
            } else if (frame.data.type === 'done') {
              done = frame.data.ok
                ? { success: true, result: frame.data.result, logs }
                : {
                    success: false,
                    error: frame.data.error ?? { message: 'Program failed' },
                    logs,
                  };
              resolveDone();
            } else {
              serve(frame.data).catch(() => undefined);
            }
          }
        },
      });
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeout);
      });
      const exited = handle.wait().then(
        () => 'exited' as const,
        () => 'exited' as const
      );
      const outcome = await Promise.race([
        donePromise.then(() => 'done' as const),
        exited,
        timedOut,
      ]);
      clearTimeout(timer);
      if (outcome === 'timeout') {
        await handle.kill().catch(() => undefined);
        return {
          success: false,
          logs,
          error: {
            message: `Code Mode execution timed out after ${timeout}ms${stderr ? `\nstderr: ${stderr}` : ''}`,
            name: 'TimeoutError',
          },
        };
      }
      await exited;
      return (
        done ?? {
          success: false,
          logs,
          error: {
            message: `Program exited without returning a result${stderr ? `\nstderr: ${stderr}` : ''}`,
            name: 'NoResultError',
          },
        }
      );
    } finally {
      await filesystem
        .rmdir(relative, { force: true, recursive: true })
        .catch(() => undefined);
    }
  }
}
