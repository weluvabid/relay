import * as z from 'zod';

import { RelayEventSchema } from './event-schemas.ts';
import type { RelayEvent } from './event-schemas.ts';

export interface OutboxWriteInput {
  readonly event: RelayEvent;
  readonly dedupeKey: string;
  readonly createdAt: string;
}

export const OutboxWriteInputSchema = z
  .strictObject({
    event: RelayEventSchema,
    dedupeKey: z.string().trim().min(1),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .refine((input) => input.createdAt === input.event.occurredAt, {
    error: 'Outbox creation time must match the event occurrence time',
  });

export function createOutboxWrite(input: OutboxWriteInput): OutboxWriteInput {
  return OutboxWriteInputSchema.parse(input);
}

export interface OutboxEventRecord {
  readonly id: string;
  readonly event: RelayEvent;
  readonly dedupeKey: string;
  readonly createdAt: string;
  readonly dispatchedAt?: string;
}
