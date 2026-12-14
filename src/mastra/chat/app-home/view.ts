import { cardToBlockKit } from '@chat-adapter/slack';
import { Card, Section } from 'chat';
import { listMCPServers } from '../../db/queries/mcps';
import { getInstructions } from '../../db/queries/settings';
import { usage } from '../../lib/limits';
import { logger } from '../../lib/logger';
import { slack } from '../client';
import { banNotice } from '../moderation/cards';
import { banStatus } from '../moderation/gate';
import { heading, note } from './blocks';
import { customInstructionsBlocks } from './instructions';
import { fitHome, type HomeSection } from './limit';
import { mcpServersBlocks } from './mcp';
import { scheduledTasksBlocks } from './scheduled-tasks';
import { usageBlocks } from './usage';

async function settled<T>({
  label,
  userId,
  work,
}: {
  label: string;
  userId: string;
  work: Promise<T>;
}): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    logger.error('[app-home] section failed to load', { error, label, userId });
  }
}

async function buildHomeView(userId: string): Promise<Record<string, unknown>> {
  const ban = await banStatus(userId);
  if (ban.status === 'banned') {
    return {
      type: 'home',
      blocks: [heading('Banned From Kumo'), note(banNotice(ban.ban.expiresAt))],
    };
  }
  const [instructions, mcpServers, scheduled, usageRows] = await Promise.all([
    settled({ label: 'instructions', userId, work: getInstructions(userId) }),
    settled({ label: 'mcp', userId, work: listMCPServers(userId) }),
    settled({
      label: 'scheduled',
      userId,
      work: scheduledTasksBlocks(userId),
    }),
    settled({ label: 'usage', userId, work: usage(userId) }),
  ]);

  const sections: HomeSection[] = [
    {
      fixed: [
        ...cardToBlockKit(
          Card({
            title: "I'm Kumo",
            children: [
              Section([
                {
                  type: 'text',
                  content:
                    'I can search Slack and the web, read pages, write and run code, keep scheduled tasks, and work with canvases and files.',
                },
              ]),
            ],
          })
        ),
        { type: 'divider' },
      ],
    },
    ...(usageRows ? [usageBlocks(usageRows)] : []),
    customInstructionsBlocks(instructions),
    mcpServersBlocks(mcpServers ?? []),
    ...(scheduled ? [scheduled] : []),
  ];

  return { type: 'home', blocks: fitHome(sections) };
}

export async function publishHome(userId: string): Promise<void> {
  await slack.publishHomeView(userId, await buildHomeView(userId));
}
