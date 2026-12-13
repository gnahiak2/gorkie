import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { branchSchema, repositorySchema } from '../../types';
import { input } from '../../types/tools/index';
import { requireSandbox } from '../../workspace';
import { runWithLimits } from '../../workspace/limits';
import {
  clonePath,
  hostGit,
  requireToken,
  sandboxGit,
  serialize,
  withScratch,
} from './git';

export const pushTool = ({
  approval,
  userId,
}: {
  approval: boolean;
  userId: string;
}) =>
  createTool({
    id: 'github_push_branch',
    transform: { display: { input: () => ({ summary: 'pushing a branch' }) } },
    description:
      'Push a committed branch of a sandbox checkout to GitHub. The branch must already exist locally with the work committed; main and master are refused. Use this when a change spans more than a couple of files, then open the pull request with github_create_pull_request. To push to a fork, set `checkout` to the repo you cloned and `repository` to the fork.',
    requireApproval: approval,
    inputSchema: input({
      repository: repositorySchema.describe(
        'Where to push, as "owner/repo". For a fork PR this is the fork; otherwise the same repo you checked out.'
      ),
      checkout: repositorySchema
        .optional()
        .describe(
          'The repo you cloned that holds this branch, when it differs from the push target (i.e. pushing to a fork). Defaults to the push target.'
        ),
      branch: branchSchema
        .refine(
          (value) => value !== 'main' && value !== 'master',
          'Direct pushes to main and master are not allowed. Push a feature branch and open a pull request.'
        )
        .describe('Local branch to push.'),
    }),
    execute: async ({ repository, branch, checkout }, context) => {
      const sandbox = await requireSandbox(context.requestContext);
      const { filesystem } = sandbox;
      const path = clonePath({ repository: checkout ?? repository, sandbox });
      const remote = `https://github.com/${repository}.git`;
      return await runWithLimits({
        requestContext: context.requestContext,
        work: () =>
          serialize({
            key: sandbox.id,
            work: async () => {
              const token = await requireToken(userId);
              const sha = z
                .string()
                .regex(/^[0-9a-f]{40,64}$/)
                .parse(
                  await sandboxGit({
                    args: [
                      'rev-parse',
                      '--verify',
                      `refs/heads/${branch}^{commit}`,
                    ],
                    cwd: path,
                    sandbox,
                  })
                );
              await withScratch(async (scratch) => {
                // The push runs from a scratch repository that reads the
                // checkout's objects as data, so the checkout's own config and
                // hooks, which the sandbox controls, never run on the host.
                await hostGit({
                  args: ['init', '--bare', 'repo'],
                  cwd: scratch,
                });
                const objects = filesystem.resolveAbsolutePath(
                  join(path, '.git', 'objects')
                );
                if (!objects) {
                  throw new Error('The checkout has no object store.');
                }
                await writeFile(
                  join(scratch, 'repo', 'objects', 'info', 'alternates'),
                  `${await realpath(objects)}\n`
                );
                if (await filesystem.exists(join(path, '.git', 'shallow'))) {
                  await writeFile(
                    join(scratch, 'repo', 'shallow'),
                    await filesystem.readFile(join(path, '.git', 'shallow'))
                  );
                }
                const push = () =>
                  hostGit({
                    args: [
                      '--git-dir=repo',
                      'push',
                      '--',
                      remote,
                      `${sha}:refs/heads/${branch}`,
                    ],
                    cwd: scratch,
                    token,
                  });
                try {
                  await push();
                } catch (error) {
                  const message =
                    error instanceof Error ? error.message : `${error}`;
                  // github_checkout clones with --depth 50, and git refuses a
                  // push whose history bottoms out at that boundary.
                  if (/shallow/i.test(message)) {
                    await hostGit({
                      args: [
                        '--git-dir=repo',
                        'fetch',
                        '--unshallow',
                        '--',
                        remote,
                      ],
                      cwd: scratch,
                      token,
                    });
                    await push();
                  } else if (/denied|permission|403|forbidden/i.test(message)) {
                    throw new Error(
                      `${message}\n\nThis GitHub App connection cannot push to ${repository} and cannot fork it, because an app only reaches repositories it is installed on. Say so, and offer to hand over the patch or have them install the app on that repository.`,
                      { cause: error }
                    );
                  } else {
                    throw error;
                  }
                }
              });
              return { branch, sha };
            },
          }),
      });
    },
  });
