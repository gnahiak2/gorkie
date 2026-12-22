import { expect, test } from 'bun:test';
import { MastraStateAdapter } from '@mastra/core/channels';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { evictIdleThreads } from '@/mastra/lib/subagent-memory';

test('idle subagent threads are evicted with their messages', async () => {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  await memory.createThread({ resourceId: 'r', threadId: 'old' });
  await memory.saveMessages({
    messages: [
      {
        content: { format: 2, parts: [{ text: 'hi', type: 'text' }] },
        createdAt: new Date(),
        id: 'm1',
        resourceId: 'r',
        role: 'user',
        threadId: 'old',
      },
    ],
  });
  await Bun.sleep(60);
  await memory.createThread({ resourceId: 'r', threadId: 'fresh' });

  await evictIdleThreads({ idleMs: 50, memory });

  const { threads } = await memory.listThreads({ perPage: false });
  expect(threads.map(({ id }) => id)).toEqual(['fresh']);
  const store = await storage.getStore('memory');
  const left = await store?.listMessages({ threadId: 'old' });
  expect(left?.messages).toEqual([]);
});

test('expired channel state is dropped without being read again', async () => {
  const store = await new InMemoryStore().getStore('memory');
  if (!store) {
    throw new Error('InMemoryStore has no memory domain.');
  }
  const state = new MastraStateAdapter(store);
  await state.set('dedupe', true, 1);
  await state.set('kept', true);
  await state.appendToList('list', 'x', { ttlMs: 1 });
  await Bun.sleep(10);
  await state.acquireLock('thread', 1000);

  expect([...Reflect.get(state, 'cache').keys()]).toEqual(['kept']);
  expect(Reflect.get(state, 'lists').size).toBe(0);
});
