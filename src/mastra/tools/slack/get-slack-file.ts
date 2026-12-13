import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fetchSlackFile } from '@chat-adapter/slack/api';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '@/env';
import { slack } from '../../chat/client';
import { channelContext } from '../../lib/context';
import { formatBytes } from '../../lib/media';
import { spendSlackCall } from '../../lib/slack-budget';
import { input, output } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { downloadEmoji } from './emoji';
import { assertReadableResource, assertSlackFileHost } from './utils';

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('File download aborted.');
  }
}

export const getSlackFileTool = createTool({
  id: 'get_slack_file',
  description:
    'Download a Slack file or custom emoji into the thread sandbox and return its saved path. Pass :emoji-name: for a custom emoji. Pass a Slack file id such as F0123ABCD, or a Slack file permalink containing one. Use fetch_url for web URLs and read_canvas for canvases. Use view_image with the saved path when you need to inspect an image.',
  inputSchema: input({
    file: z
      .string()
      .min(1)
      .describe(
        'Slack file id, file permalink, or custom emoji shortcode such as :party-parrot:.'
      ),
    filename: z.string().optional().describe('Optional name to save it as.'),
  }),
  outputSchema: output({
    path: z.string(),
    filename: z.string(),
    mimeType: z.string().optional(),
    size: z.number(),
  }),
  transform: {
    display: {
      input: () => ({ summary: 'downloading a Slack file' }),
      output: ({ output }) => ({
        summary: output?.filename ?? output?.path ?? 'file downloaded',
      }),
    },
  },
  execute: async ({ file, filename }, context) => {
    const sandbox = await requireSandbox(context.requestContext);
    const { filesystem } = sandbox;

    if (/^:[^:]+:(?::skin-tone-[2-6]:)?$/.test(file.trim())) {
      return downloadEmoji({
        shortcode: file,
        filename,
        sandbox,
        requestContext: context.requestContext,
        signal: context.abortSignal,
      });
    }

    const fileId = /(F[A-Z0-9]{6,})/.exec(file)?.[1];
    if (!fileId) {
      throw new Error(
        `Not a Slack file id: "${file}". Pass a Slack file id like F0123ABCD (or a Slack file permalink that contains one). get_slack_file only downloads Slack files; use fetch_url for arbitrary web URLs.`
      );
    }

    spendSlackCall(context.requestContext);

    const fileInfo = (await slack.webClient.files.info({ file: fileId })).file;
    await assertReadableResource({
      channelIds: [
        ...(fileInfo?.channels ?? []),
        ...(fileInfo?.groups ?? []),
        ...(fileInfo?.ims ?? []),
      ],
      currentThreadId: channelContext(context.requestContext).threadId,
    });
    const url = fileInfo?.url_private_download ?? fileInfo?.url_private;
    if (!url) {
      throw new Error(
        `Could not resolve a download URL for Slack file ${fileId}. It may have been deleted, or the bot may not have access to it.`
      );
    }
    const defaultName = fileInfo?.name ?? fileId;
    const sanitized = (filename ?? defaultName).replace(/[^\w.-]+/g, '_');
    const name =
      sanitized === '' || sanitized === '.' || sanitized === '..'
        ? 'slack-file'
        : sanitized;
    const path = join(sandbox.workingDirectory, 'downloads', name);
    const partPath = `${path}.part`;
    const formatResult = (size: number) => ({
      path,
      filename: name,
      mimeType: fileInfo?.mimetype,
      size,
    });
    const writeResponseBody = async ({
      append,
      body,
    }: {
      append: boolean;
      body: ReadableStream<Uint8Array>;
    }) => {
      let downloaded = 0;
      const handle = await filesystem.openWrite({
        append,
        inputPath: partPath,
      });
      try {
        await pipeline(
          async function* () {
            for await (const chunk of body) {
              throwIfAborted(context.abortSignal);
              downloaded += chunk.byteLength;
              yield chunk;
            }
          },
          handle.createWriteStream({ autoClose: false }),
          { signal: context.abortSignal }
        );
      } finally {
        await handle.close().catch(() => undefined);
      }
      throwIfAborted(context.abortSignal);
      return downloaded;
    };
    const commitDownload = async () => {
      await filesystem.moveFile(partPath, path);
    };
    const fetchResponse = (resumeOffset?: number) => {
      const fetchWithRange = Object.assign(
        (input: URL | RequestInfo, init?: RequestInit) => {
          const requestHeaders = new Headers(init?.headers);
          if (resumeOffset !== undefined) {
            requestHeaders.set('range', `bytes=${resumeOffset}-`);
          }
          return fetch(input, {
            ...init,
            headers: requestHeaders,
            signal: context.abortSignal,
          });
        },
        { preconnect: fetch.preconnect }
      );

      return fetchSlackFile({
        fetch: fetchWithRange,
        token: env.SLACK_BOT_TOKEN,
        url,
      });
    };
    assertSlackFileHost(url);
    const expectedSize =
      fileInfo?.size ??
      (await fetch(url, {
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
        method: 'HEAD',
        signal: context.abortSignal,
      })
        .then((response) => Number(response.headers.get('content-length')))
        .then((size) => (Number.isFinite(size) && size >= 0 ? size : undefined))
        .catch(() => undefined));

    const existingFinal = (await filesystem.exists(path))
      ? await filesystem.stat(path)
      : undefined;
    if (expectedSize !== undefined && existingFinal?.size === expectedSize) {
      return formatResult(expectedSize);
    }

    if (expectedSize === 0) {
      await filesystem.writeFile(path, '');
      return formatResult(expectedSize);
    }

    let resumeAt = (await filesystem.exists(partPath))
      ? (await filesystem.stat(partPath)).size
      : 0;
    if (expectedSize !== undefined && resumeAt === expectedSize) {
      await commitDownload();
      return formatResult(expectedSize);
    }

    if (expectedSize !== undefined && resumeAt > expectedSize) {
      await filesystem.deleteFile(partPath, { force: true });
      resumeAt = 0;
    }

    const resumeOffset =
      expectedSize !== undefined && resumeAt < expectedSize ? resumeAt : 0;
    const response = await fetchResponse(
      resumeOffset > 0 ? resumeOffset : undefined
    );
    if (!(response.ok && (resumeOffset === 0 || response.status === 206))) {
      throw new Error(`Failed to download Slack file: ${response.status}`);
    }
    if (!response.body) {
      throw new Error('Slack file response did not include a body.');
    }

    const downloadedSize = await writeResponseBody({
      append: resumeOffset > 0,
      body: response.body,
    });

    const finalPart = await filesystem.stat(partPath);
    if (expectedSize !== undefined && finalPart.size !== expectedSize) {
      throw new Error(
        `Downloaded ${formatBytes(finalPart.size)} but expected ${formatBytes(expectedSize)}.`
      );
    }
    await commitDownload();

    return formatResult(expectedSize ?? downloadedSize);
  },
});
