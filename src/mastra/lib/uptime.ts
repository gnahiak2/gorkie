import { uptime } from '../config';
import { logger } from './logger';

export function startUptimePings({
  isConnected,
  url,
}: {
  isConnected: () => boolean;
  url: string;
}) {
  const ping = async () => {
    if (!isConnected()) {
      logger.warn('[uptime] Slack is disconnected, ping skipped');
      return;
    }
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(uptime.timeoutMs),
      });
      await response.body?.cancel();
      if (!response.ok) {
        logger.warn('[uptime] ping rejected', { status: response.status });
      }
    } catch (error) {
      // Only the name: the error itself can carry the secret URL.
      logger.warn('[uptime] ping failed', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
  ping();
  return setInterval(ping, uptime.pingMs);
}
