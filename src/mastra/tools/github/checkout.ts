import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { githubAccessToken } from '../../lib/github';
import { repoAccess } from '../../lib/github/api';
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
  uniqueName,
  withScratch,
} from './git';

// Anything not positively confirmed public, including a missing token or a
// failed lookup, is treated as private so it stays gated and credentialed.
async function checkoutAccess({
  repository,
  userId,
}: {
  repository: string;
  userId: string;
}): Promise<{ private: boolean; push: boolean }> {
  const token = await githubAccessToken(userId);
  const access = token ? await repoAccess({ repository, token }) : undefined;
  if (!access || 'error' in access) {
    return { private: true, push: false };
  }
  return access;
}

export const checkoutTool = ({
  approval,
  userId,
}: {
  approval: boolean;
  userId: string;
}) =>
  createTool({
    id: 'github_checkout',
    transform: {
      display: { input: () => ({ summary: 'checking out a repository' }) },
    },
    description:
      'Clone a repository into the sandbox and check out a branch, so you can build, test, and edit across many files. Required before github_push_branch: pushing needs the repo present in the sandbox first. Safe to run again.',
    // Only a private clone uses the person's credential on the host; a public
    // repo clones anonymously.
    requireApproval: approval
      ? async ({ repository }) =>
          (await checkoutAccess({ repository, userId })).private
      : false,
    inputSchema: input({
      repository: repositorySchema.describe(
        'Repository to check out, as "owner/repo".'
      ),
      branch: branchSchema
        .optional()
        .describe(
          'An existing branch to fetch and check out, such as a pull request branch. Omit to stay on the default branch.'
        ),
    }),
    execute: async ({ repository, branch }, context) => {
      const sandbox = await requireSandbox(context.requestContext);
      const { filesystem } = sandbox;
      const path = clonePath({ repository, sandbox });
      const remote = `https://github.com/${repository}.git`;

      const access = await checkoutAccess({ repository, userId });

      const sha = await runWithLimits({
        requestContext: context.requestContext,
        work: () =>
          serialize({
            key: sandbox.id,
            work: async () => {
              const token = access.private
                ? await requireToken(userId)
                : undefined;
              if (!(await filesystem.exists(join(path, '.git')))) {
                await withScratch(async (scratch) => {
                  // Not blobless: later git ops run in the sandbox, which has
                  // no credential to lazy-fetch blobs of a private repo.
                  await hostGit({
                    args: [
                      'clone',
                      '--depth=50',
                      ...(branch ? [`--branch=${branch}`] : []),
                      '--',
                      remote,
                      'repo',
                    ],
                    cwd: scratch,
                    token,
                  });
                  // Only the leaf of a fixed path under the thread directory
                  // is touched, and rename never follows it.
                  await rename(join(scratch, 'repo'), path);
                });
                return await sandboxGit({
                  args: ['rev-parse', 'HEAD'],
                  cwd: path,
                  sandbox,
                });
              }
              // A reused clone may be on a branch from an earlier call, so the
              // target is fetched and checked out explicitly.
              const target =
                branch ??
                branchSchema.parse(
                  (
                    await sandboxGit({
                      args: [
                        'symbolic-ref',
                        '--short',
                        'refs/remotes/origin/HEAD',
                      ],
                      cwd: path,
                      sandbox,
                    })
                  ).replace(/^origin\//, '')
                );
              const handoff = join(
                sandbox.workingDirectory,
                uniqueName('.fetch-')
              );
              await withScratch(async (scratch) => {
                await hostGit({
                  args: ['init', '--bare', 'repo'],
                  cwd: scratch,
                });
                await hostGit({
                  args: [
                    '--git-dir=repo',
                    'fetch',
                    '--depth=50',
                    '--',
                    remote,
                    `+refs/heads/${target}:refs/heads/fetched`,
                  ],
                  cwd: scratch,
                  token,
                });
                await rename(join(scratch, 'repo'), handoff);
              });
              try {
                await sandboxGit({
                  args: ['fetch', '--', handoff, 'refs/heads/fetched'],
                  cwd: path,
                  sandbox,
                });
                await sandboxGit({
                  args: ['checkout', '-B', target, 'FETCH_HEAD'],
                  cwd: path,
                  sandbox,
                });
              } finally {
                await filesystem.rmdir(handoff, {
                  force: true,
                  recursive: true,
                });
              }
              return await sandboxGit({
                args: ['rev-parse', 'HEAD'],
                cwd: path,
                sandbox,
              });
            },
          }),
      });

      return {
        path,
        sha,
        note: `Edit files in the sandbox under ${path}. ${
          access.push
            ? 'You can push to this repo: github_push_branch to push a new branch, then github_create_pull_request. No API tool writes files or branches, and you cannot touch a default branch.'
            : 'You do not have push access to this repo and this GitHub connection cannot fork (an app only pushes where it is installed). You can read and open issues here, but not push changes. Say so rather than attempting a push that will fail.'
        }`,
      };
    },
  });
