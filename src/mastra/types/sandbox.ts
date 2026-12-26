import type { ProcessHandle } from '@mastra/core/workspace';

export type CgroupPolicy = 'refuse' | 'fallback';

export interface ProcStat {
  ppid: number;
  rssBytes: number;
  startTime: number;
  threads: number;
}

export interface ProcUsage {
  memoryBytes: number;
  processes: number;
  threads: number;
}

export type LimitHit =
  | { kind: 'memory'; limit: number; used: number }
  | { kind: 'pids'; limit: number; used: number }
  | { kind: 'unreadable'; reason: string };

export type WatchedProcess = Pick<
  ProcessHandle,
  'emitStderr' | 'kill' | 'pid' | 'wait'
>;
