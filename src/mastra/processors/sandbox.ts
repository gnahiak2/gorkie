import type {
  ProcessOutputResultArgs,
  ProcessToolResultArgs,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { getMastra } from '../chat/mastra-instance';
import { channelContext } from '../lib/context';
import { logger } from '../lib/logger';
import { memoryThread } from '../lib/memory';
import { getSandbox, usedSandbox, workspaceToolNames } from '../workspace';
import { runningJobs } from '../workspace/jobs';

async function hasRunningBackgroundTask(
  requestContext: RequestContext
): Promise<boolean> {
  const { threadId } = channelContext(requestContext);
  const manager = getMastra().backgroundTaskManager;
  if (!(threadId && manager)) {
    return false;
  }
  try {
    const { default: orchestrator } = await import('../agents/orchestrator');
    const thread = await memoryThread({
      agent: orchestrator,
      externalThreadId: threadId,
    });
    if (!thread) {
      return false;
    }
    const { tasks } = await manager.listTasks({
      status: ['pending', 'running'],
      threadId: thread.id,
    });
    return tasks.length > 0;
  } catch (error) {
    logger.warn('[sandbox] could not check background tasks', { error });
    return true;
  }
}

// Mastra skips the `sandbox` output processor on an aborted or thrown turn, so
// `onAbort`/`onError` call this too. Stopping kills whatever the sandbox still
// runs, so it only happens once nothing is meant to keep running.
export async function releaseSandbox(
  requestContext: RequestContext
): Promise<void> {
  if (!usedSandbox(requestContext)) {
    return;
  }
  const { threadId } = channelContext(requestContext);
  if (
    runningJobs(threadId) > 0 ||
    (await hasRunningBackgroundTask(requestContext))
  ) {
    return;
  }
  try {
    await (await getSandbox(requestContext))?.release();
  } catch (error) {
    logger.debug('[sandbox] failed to release', { error });
  }
}

export const sandbox = {
  id: 'sandbox',
  name: 'Sandbox Lifecycle',
  description:
    'Records sandbox use during a turn, then stops its processes once the turn finishes and nothing is left running.',
  async processToolResult(args: ProcessToolResultArgs) {
    const { requestContext, toolName } = args;
    if (!requestContext) {
      return;
    }
    if (!(usedSandbox(requestContext) || workspaceToolNames.has(toolName))) {
      return;
    }
    try {
      const sandbox = await getSandbox(requestContext);
      if (sandbox) {
        sandbox.lastUsedAt = Date.now();
      }
    } catch (error) {
      logger.debug('[sandbox] failed to record use', { error });
    }
  },
  async processOutputResult(args: ProcessOutputResultArgs) {
    const { requestContext, messages } = args;
    if (requestContext) {
      await releaseSandbox(requestContext);
    }
    return messages;
  },
};
