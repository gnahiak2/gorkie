import { expect, test } from 'bun:test';
import { startUptimePings } from '@/mastra/lib/uptime';

async function pingsWhile({ ready }: { ready: boolean }) {
  let pings = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      pings++;
      return new Response('ok');
    },
  });
  const timer = startUptimePings({
    isReady: () => ready,
    url: server.url.href,
  });
  await Bun.sleep(200);
  clearInterval(timer);
  await server.stop(true);
  return pings;
}

test('pings while the webhook listener is ready and stays silent otherwise', async () => {
  expect(await pingsWhile({ ready: true })).toBe(1);
  expect(await pingsWhile({ ready: false })).toBe(0);
});

test('an unreachable monitor does not throw', async () => {
  const timer = startUptimePings({
    isReady: () => true,
    url: 'http://127.0.0.1:1/',
  });
  await Bun.sleep(100);
  clearInterval(timer);
});
