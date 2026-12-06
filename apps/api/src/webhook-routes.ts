import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import * as z from 'zod';

import type { RelayApplication } from '@relay/application';
import {
  RelayEventTypeSchema,
  WebhookSubscriptionInputSchema,
  WebhookSubscriptionUpdateSchema,
} from '@relay/events';

import { ApiHttpError } from './errors.ts';

const PaginationSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const IdParamsSchema = z.strictObject({ id: z.uuid() });
const SubscriptionSchema = z.strictObject({
  id: z.uuid(),
  url: z.url(),
  description: z.string().optional(),
  eventTypes: z.array(RelayEventTypeSchema).readonly(),
  enabled: z.boolean(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastFailureAt: z.iso.datetime().optional(),
  disabledReason: z.enum(['manual', 'revoked', 'failure_threshold']).optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
const CreateResponseSchema = SubscriptionSchema.extend({ secret: z.string().min(1) });
const DeliverySchema = z.strictObject({
  id: z.uuid(),
  eventId: z.uuid(),
  subscriptionId: z.uuid(),
  status: z.enum(['pending', 'delivering', 'retry', 'delivered', 'dead']),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.iso.datetime().optional(),
  deliveredAt: z.iso.datetime().optional(),
  lastError: z.string().optional(),
  createdAt: z.iso.datetime(),
});
const DeliveryParamsSchema = z.strictObject({ id: z.uuid(), deliveryId: z.uuid() });
const DeliveryAttemptSchema = z.strictObject({
  id: z.uuid(),
  deliveryId: z.uuid(),
  attemptNumber: z.number().int().positive(),
  status: z.enum(['pending', 'succeeded', 'retry', 'dead', 'abandoned']),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  error: z.string().optional(),
});
const PageSchema = <T extends z.ZodType>(item: T) =>
  z.strictObject({
    data: z.array(item),
    page: z.strictObject({ limit: z.number(), offset: z.number(), hasMore: z.boolean() }),
  });

export function registerWebhookRoutes(
  server: FastifyInstance,
  application: RelayApplication,
): void {
  const webhooks = application.webhooks;

  if (webhooks === undefined) {
    return;
  }

  const api = server.withTypeProvider<ZodTypeProvider>();

  api.post(
    '/v1/webhooks',
    {
      schema: {
        body: WebhookSubscriptionInputSchema,
        response: { 201: CreateResponseSchema },
      },
    },
    async (request, reply) => reply.code(201).send(await webhooks.create(request.body)),
  );

  api.get(
    '/v1/webhooks',
    {
      schema: {
        querystring: PaginationSchema,
        response: { 200: PageSchema(SubscriptionSchema) },
      },
    },
    async (request) => {
      const { limit, offset } = request.query;
      const rows = await webhooks.list(limit + 1, offset);

      return {
        data: rows.slice(0, limit),
        page: { limit, offset, hasMore: rows.length > limit },
      };
    },
  );

  api.get(
    '/v1/webhooks/:id',
    { schema: { params: IdParamsSchema, response: { 200: SubscriptionSchema } } },
    async (request) => {
      const subscription = await webhooks.get(request.params.id);

      if (subscription === undefined) {
        throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
      }

      return subscription;
    },
  );

  api.patch(
    '/v1/webhooks/:id',
    {
      schema: {
        params: IdParamsSchema,
        body: WebhookSubscriptionUpdateSchema,
        response: { 200: SubscriptionSchema },
      },
    },
    async (request) => {
      const subscription = await webhooks.update(request.params.id, request.body);

      if (subscription === undefined) {
        throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
      }

      return subscription;
    },
  );

  api.delete('/v1/webhooks/:id', { schema: { params: IdParamsSchema } }, async (request, reply) => {
    const revoked = await webhooks.revoke(request.params.id);

    if (!revoked) {
      throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
    }

    return reply.code(204).send();
  });

  api.get(
    '/v1/webhooks/:id/deliveries',
    {
      schema: {
        params: IdParamsSchema,
        querystring: PaginationSchema,
        response: { 200: PageSchema(DeliverySchema) },
      },
    },
    async (request) => {
      const subscription = await webhooks.get(request.params.id);

      if (subscription === undefined) {
        throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
      }

      const { limit, offset } = request.query;
      const rows = await webhooks.listDeliveries(request.params.id, limit + 1, offset);

      return {
        data: rows.slice(0, limit),
        page: { limit, offset, hasMore: rows.length > limit },
      };
    },
  );

  api.get(
    '/v1/webhooks/:id/deliveries/:deliveryId/attempts',
    {
      schema: {
        params: DeliveryParamsSchema,
        querystring: PaginationSchema,
        response: { 200: PageSchema(DeliveryAttemptSchema) },
      },
    },
    async (request) => {
      const subscription = await webhooks.get(request.params.id);

      if (subscription === undefined) {
        throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
      }

      const { limit, offset } = request.query;
      const rows = await webhooks.listAttempts(
        request.params.id,
        request.params.deliveryId,
        limit + 1,
        offset,
      );

      return {
        data: rows.slice(0, limit),
        page: { limit, offset, hasMore: rows.length > limit },
      };
    },
  );
}
