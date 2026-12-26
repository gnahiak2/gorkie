import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestContext } from '@mastra/core/request-context';
import {
  LocalSkillSource,
  WORKSPACE_TOOLS,
  Workspace,
} from '@mastra/core/workspace';
import { sandbox as config } from '../config';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { evictDisk } from './disk';
import { runningJobs } from './jobs';
import { GorkieSandbox } from './sandbox';
import {
  DELETE_FILE,
  EDIT_FILE,
  EXECUTE_COMMAND,
  FILE_STAT,
  GET_PROCESS_OUTPUT,
  GREP,
  KILL_PROCESS,
  LIST_FILES,
  READ_FILE,
  WRITE_FILE,
} from './tool-names';

const reached = new WeakSet<RequestContext>();
const live = new Map<string, GorkieSandbox>();
let sweeping = false;

export function usedSandbox(requestContext: RequestContext): boolean {
  return reached.has(requestContext);
}

export async function requireSandbox(
  requestContext: RequestContext
): Promise<GorkieSandbox> {
  // Without a thread the `sandbox` resolver hands back the shared
  // `__unscoped__` scratch sandbox, which a tool must never run commands in.
  if (!channelContext(requestContext).threadId) {
    throw new Error(
      'No Slack thread bound for this run, so a sandbox tool cannot run here.'
    );
  }
  const sandbox = await getSandbox(requestContext);
  if (!sandbox) {
    throw new Error('No sandbox available.');
  }
  await sandbox.ensureRunning();
  sandbox.lastUsedAt = Date.now();
  return sandbox;
}

export async function getSandbox(
  requestContext: RequestContext
): Promise<GorkieSandbox | undefined> {
  const sandbox = await workspace.resolveSandbox({ requestContext });
  if (!(sandbox instanceof GorkieSandbox)) {
    return;
  }
  reached.add(requestContext);
  return sandbox;
}

export function forgetSandbox(threadId: string): void {
  live.delete(threadId);
  workspace.clearSandboxCache(threadId);
}

async function sweep(): Promise<void> {
  const idle = [...live].filter(
    ([threadId, sandbox]) =>
      Date.now() - sandbox.lastUsedAt > config.idleMs &&
      runningJobs(threadId) === 0
  );
  for (const [threadId, sandbox] of idle) {
    forgetSandbox(threadId);
    // biome-ignore lint/performance/noAwaitInLoops: one sandbox at a time
    await sandbox._destroy();
  }
  await evictDisk(
    new Set([...live.values()].map(({ workingDirectory }) => workingDirectory))
  );
}

export { codeModeToolNames, workspaceToolNames } from './tool-names';

export const workspace: Workspace = new Workspace({
  id: 'main-workspace',
  name: 'Workspace',
  sandbox: ({ requestContext }) => {
    const { threadId } = channelContext(requestContext);
    // Mastra can resolve workspace instructions before a thread is bound, and
    // a scheduled or idle wake may arrive without channel context. Throwing
    // here fails the turn on every fallback model.
    const key = threadId ?? '__unscoped__';
    const sandbox = new GorkieSandbox({ threadId: key });
    live.set(key, sandbox);
    if (!sweeping) {
      sweeping = true;
      setInterval(() => {
        sweep().catch((error: unknown) =>
          logger.warn('[sandbox] sweep failed', { error })
        );
      }, config.sweepMs).unref();
    }
    return sandbox;
  },
  filesystem: async ({ requestContext }) => {
    const sandbox = await getSandbox(requestContext);
    if (!sandbox) {
      throw new Error('No sandbox available for filesystem.');
    }
    return sandbox.filesystem;
  },
  sandboxCacheKey: ({ requestContext }) =>
    channelContext(requestContext).threadId ?? '__unscoped__',
  skillSource: new LocalSkillSource({
    basePath:
      [
        resolve(process.cwd(), 'workspace/skills'),
        resolve(process.cwd(), '../../../workspace/skills'),
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../workspace/skills'
        ),
      ].find(existsSync) ?? resolve(process.cwd(), 'workspace/skills'),
  }),
  skills: ['.'],
  tools: {
    [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: {
      name: READ_FILE,
      // read_file types media by extension, so a mislabeled file becomes a bad
      // image part. Images go through view_image, which types by bytes.
      mediaTypes: ['application/pdf'],
    },
    [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: {
      name: WRITE_FILE,
      requireReadBeforeWrite: true,
    },
    [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: {
      name: EDIT_FILE,
      requireReadBeforeWrite: true,
    },
    [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: { name: LIST_FILES },
    [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: { name: DELETE_FILE },
    [WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT]: { name: FILE_STAT },
    [WORKSPACE_TOOLS.FILESYSTEM.MKDIR]: { enabled: false },
    [WORKSPACE_TOOLS.FILESYSTEM.GREP]: { name: GREP },
    [WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT]: { enabled: false },
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
      name: EXECUTE_COMMAND,
      // Mastra defaults this to the agent's abort signal, which kills every
      // `background: true` process when the turn ends.
      backgroundProcesses: { abortSignal: false },
      requireDescription: true,
    },
    [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: {
      name: GET_PROCESS_OUTPUT,
    },
    [WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS]: { name: KILL_PROCESS },
    [WORKSPACE_TOOLS.LSP.LSP_INSPECT]: { enabled: false },
  },
});
