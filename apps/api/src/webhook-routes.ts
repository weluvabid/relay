import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import * as z from 'zod';

import type { RelayApplication } from '@relay/application';
import { WebhookSubscriptionInputSchema, WebhookSubscriptionUpdateSchema } from '@relay/events';

import { ApiHttpError } from './errors.ts';
import { pageResponse } from './shared/index.ts';
import {
  CreatedWebhookSubscriptionResponseSchema,
  PaginationQuerySchema,
  WebhookDeliveryAttemptListResponseSchema,
  WebhookDeliveryListResponseSchema,
  WebhookSubscriptionListResponseSchema,
  WebhookSubscriptionResponseSchema,
} from './schemas.ts';

const IdParamsSchema = z.strictObject({ id: z.uuid() });
const DeliveryParamsSchema = z.strictObject({
  id: z.uuid(),
  deliveryId: z.uuid(),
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
        response: { 201: CreatedWebhookSubscriptionResponseSchema },
      },
    },
    async (request, reply) => reply.code(201).send(await webhooks.create(request.body)),
  );

  api.get(
    '/v1/webhooks',
    {
      schema: {
        querystring: PaginationQuerySchema,
        response: { 200: WebhookSubscriptionListResponseSchema },
      },
    },
    async (request) => {
      const { limit, offset } = request.query;
      const rows = await webhooks.list(limit + 1, offset);

      return pageResponse(rows, limit, offset);
    },
  );

  api.get(
    '/v1/webhooks/:id',
    {
      schema: {
        params: IdParamsSchema,
        response: { 200: WebhookSubscriptionResponseSchema },
      },
    },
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
        response: { 200: WebhookSubscriptionResponseSchema },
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
        querystring: PaginationQuerySchema,
        response: { 200: WebhookDeliveryListResponseSchema },
      },
    },
    async (request) => {
      const subscription = await webhooks.get(request.params.id);

      if (subscription === undefined) {
        throw new ApiHttpError(404, 'WEBHOOK_NOT_FOUND', 'Webhook subscription was not found');
      }

      const { limit, offset } = request.query;
      const rows = await webhooks.listDeliveries(request.params.id, limit + 1, offset);

      return pageResponse(rows, limit, offset);
    },
  );

  api.get(
    '/v1/webhooks/:id/deliveries/:deliveryId/attempts',
    {
      schema: {
        params: DeliveryParamsSchema,
        querystring: PaginationQuerySchema,
        response: { 200: WebhookDeliveryAttemptListResponseSchema },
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

      return pageResponse(rows, limit, offset);
    },
  );
}
