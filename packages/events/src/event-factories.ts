import { RELAY_EVENT_VERSION } from './event-types.ts';
import { RelayEventSchema } from './event-schemas.ts';
import type { BoardRelayEvent, JobRelayEvent, SyncRelayEvent } from './event-schemas.ts';

export interface EventFactoryMetadata {
  readonly id: string;
  readonly occurredAt: string;
  readonly correlationId?: string;
}

function eventMetadata(metadata: EventFactoryMetadata) {
  return {
    id: metadata.id,
    occurredAt: metadata.occurredAt,
    ...(metadata.correlationId === undefined ? {} : { correlationId: metadata.correlationId }),
  };
}

export function createJobCreatedEvent(
  metadata: EventFactoryMetadata & {
    readonly aggregateVersion: number;
    readonly aggregateId: string;
  },
  job: object,
): JobRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'job.created',
    version: RELAY_EVENT_VERSION,
    aggregateVersion: metadata.aggregateVersion,
    aggregate: { type: 'job', id: metadata.aggregateId },
    data: { job },
  }) as JobRelayEvent;
}

export function createJobUpdatedEvent(
  metadata: EventFactoryMetadata & {
    readonly aggregateVersion: number;
    readonly aggregateId: string;
  },
  job: object,
): JobRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'job.updated',
    version: RELAY_EVENT_VERSION,
    aggregateVersion: metadata.aggregateVersion,
    aggregate: { type: 'job', id: metadata.aggregateId },
    data: { job },
  }) as JobRelayEvent;
}

export function createBoardVerifiedEvent(
  metadata: EventFactoryMetadata & { readonly aggregateId: string },
  board: object,
): BoardRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'board.verified',
    version: RELAY_EVENT_VERSION,
    aggregate: { type: 'board', id: metadata.aggregateId },
    data: { board },
  }) as BoardRelayEvent;
}

export function createBoardDeactivatedEvent(
  metadata: EventFactoryMetadata & { readonly aggregateId: string },
  board: object,
): BoardRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'board.deactivated',
    version: RELAY_EVENT_VERSION,
    aggregate: { type: 'board', id: metadata.aggregateId },
    data: { board },
  }) as BoardRelayEvent;
}

export function createSyncCompletedEvent(
  metadata: EventFactoryMetadata & { readonly aggregateId: string },
  run: object,
): SyncRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'sync.completed',
    version: RELAY_EVENT_VERSION,
    aggregate: { type: 'sync_run', id: metadata.aggregateId },
    data: { run },
  }) as SyncRelayEvent;
}

export function createSyncFailedEvent(
  metadata: EventFactoryMetadata & { readonly aggregateId: string },
  run: object,
): SyncRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'sync.failed',
    version: RELAY_EVENT_VERSION,
    aggregate: { type: 'sync_run', id: metadata.aggregateId },
    data: { run },
  }) as SyncRelayEvent;
}

export function createSyncCancelledEvent(
  metadata: EventFactoryMetadata & { readonly aggregateId: string },
  run: object,
): SyncRelayEvent {
  return RelayEventSchema.parse({
    ...eventMetadata(metadata),
    type: 'sync.cancelled',
    version: RELAY_EVENT_VERSION,
    aggregate: { type: 'sync_run', id: metadata.aggregateId },
    data: { run },
  }) as SyncRelayEvent;
}
