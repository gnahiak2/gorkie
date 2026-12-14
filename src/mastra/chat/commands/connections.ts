import { listMCPServers } from '../../db/queries/mcps';
import { logger } from '../../lib/logger';
import type { SharedCommand } from '../../types';

export const connections: SharedCommand = async ({ userId }) => {
  const items = ['• context7 (built in)'];

  try {
    for (const server of await listMCPServers(userId)) {
      items.push(
        `• ${server.name}: ${server.lastError ? `failed (${server.lastError})` : 'connected'}`
      );
    }
  } catch (error) {
    logger.warn('[commands] failed to list mcp servers', { error, userId });
    items.push('• mcp servers: could not read them right now');
  }

  return [
    '*your connections*',
    ...items,
    '',
    'manage these from the *home* tab.',
  ].join('\n');
};
