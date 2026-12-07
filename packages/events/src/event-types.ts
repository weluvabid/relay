import * as z from 'zod';

/** Canonical, machine-readable event identifiers. Keep presentation labels elsewhere. */
export const RELAY_EVENT_TYPES = [
  'job.created',
  'job.updated',
  'board.verified',
  'board.deactivated',
  'sync.completed',
  'sync.failed',
  'sync.cancelled',
] as const;

export const RELAY_EVENT_VERSION = 1 as const;

export const RelayEventTypeSchema = z.enum(RELAY_EVENT_TYPES);
export type RelayEventType = (typeof RELAY_EVENT_TYPES)[number];

/** Stable internal operation identifiers; never expose these as display labels. */
export const RELAY_INTENTS = {
  VERIFY_BOARD: 'verify_board',
  FETCH_JOBS: 'fetch_jobs',
  COMMIT_SYNC_PAGE: 'commit_sync_page',
  DISPATCH_OUTBOX: 'dispatch_outbox',
  DELIVER_WEBHOOK: 'deliver_webhook',
} as const;
export type RelayIntent = (typeof RELAY_INTENTS)[keyof typeof RELAY_INTENTS];

/** Human-facing event labels; machine logic must branch on RelayEventType instead. */
export const RELAY_EVENT_LABELS = {
  'job.created': 'Job created',
  'job.updated': 'Job updated',
  'board.verified': 'Board verified',
  'board.deactivated': 'Board deactivated',
  'sync.completed': 'Sync completed',
  'sync.failed': 'Sync failed',
  'sync.cancelled': 'Sync cancelled',
} as const satisfies Record<RelayEventType, string>;
