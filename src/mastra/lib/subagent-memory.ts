import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { subagent as config } from '../config';
import { logger } from './logger';

export async function evictIdleThreads({
  idleMs,
  memory,
}: {
  idleMs: number;
  memory: Memory;
}): Promise<void> {
  const { threads } = await memory.listThreads({ perPage: false });
  await Promise.all(
    threads
      .filter(({ updatedAt }) => Date.now() - updatedAt.getTime() >= idleMs)
      .map(({ id }) => memory.deleteThread(id))
  );
}

// Every delegation starts a new thread that nothing reads once the run ends,
// and InMemoryStore never drops one, tool output included.
export function subagentMemory(): Memory {
  const memory = new Memory({ storage: new InMemoryStore() });
  setInterval(() => {
    evictIdleThreads({ idleMs: config.memoryIdleMs, memory }).catch(
      (error: unknown) =>
        logger.warn('[subagent] failed to evict idle threads', { error })
    );
  }, config.memorySweepMs).unref();
  return memory;
}
