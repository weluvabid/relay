import type { ATSProvider } from '@relay/domain';

import type { SyncFailure, SyncRun, SyncRunStatus } from './schemas.ts';

export interface SyncBoardInput {
  readonly provider: ATSProvider;
  readonly boardId: string;
}

export interface SyncOptions {
  readonly maxConcurrentBoards?: number;
  readonly maxConcurrentPerProvider?: number;
  readonly maxPagesPerBoard?: number;
  readonly maxAttemptsPerPage?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
}

export interface SyncBoardResult {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly status: Exclude<SyncRunStatus, 'running'>;
  readonly run?: SyncRun;
  readonly failure?: SyncFailure;
  readonly warning?: string;
}
