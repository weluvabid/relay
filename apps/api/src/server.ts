import Fastify from 'fastify';
import type { FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod';
import type { RelayApplication } from '@relay/application';

import { toApiError } from './errors.ts';
import { createGraphQLHandler } from './graphql.ts';
import { registerApiRoutes } from './routes.ts';
import { registerWebhookRoutes } from './webhook-routes.ts';

export function createApiServer(application: RelayApplication, options: FastifyServerOptions = {}) {
  const server = Fastify({
    ...options,
    logger: options.logger ?? true,
  });

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  server.setErrorHandler((error, request, reply) => {
    const result = toApiError(error);

    if (result.statusCode >= 500) {
      request.log.error({ err: error }, 'API request failed');
    }

    return reply.status(result.statusCode).send({
      error: {
        code: result.code,
        message: result.message,
        ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
      },
      requestId: request.id,
    });
  });

  server.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: 'Route was not found',
      },
      requestId: request.id,
    }),
  );

  registerApiRoutes(server, application);
  registerWebhookRoutes(server, application);

  const yoga = createGraphQLHandler(application);

  server.route({
    url: yoga.graphqlEndpoint,
    method: ['GET', 'POST', 'OPTIONS'],
    handler: (request, reply) =>
      yoga.handleNodeRequestAndResponse(request, reply, {
        req: request,
        reply,
      }),
  });

  return server;
}
