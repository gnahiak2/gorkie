import { expect, test } from 'bun:test';
import { slack } from '@/mastra/chat/client';
import { startUptimePings } from '@/mastra/lib/uptime';

async function pingsWhile({ connected }: { connected: boolean }) {
  let pings = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      pings++;
      return new Response('ok');
    },
  });
  const timer = startUptimePings({
    isConnected: () => connected,
    url: server.url.href,
  });
  await Bun.sleep(200);
  clearInterval(timer);
  await server.stop(true);
  return pings;
}

test('pings while Slack is connected and stays silent otherwise', async () => {
  expect(await pingsWhile({ connected: true })).toBe(1);
  expect(await pingsWhile({ connected: false })).toBe(0);
});

test('an unreachable monitor does not throw', async () => {
  const timer = startUptimePings({
    isConnected: () => true,
    url: 'http://127.0.0.1:1/',
  });
  await Bun.sleep(100);
  clearInterval(timer);
});

test('reads the connection state off the socket client', () => {
  expect(slack.isConnected()).toBe(false);
  const socket = (state: number) => ({
    websocket: new (class {
      get readyState() {
        return state;
      }
    })(),
  });
  Reflect.set(slack, 'socketClient', socket(1));
  expect(slack.isConnected()).toBe(true);
  Reflect.set(slack, 'socketClient', socket(3));
  expect(slack.isConnected()).toBe(false);
  Reflect.set(slack, 'socketClient', null);
});
