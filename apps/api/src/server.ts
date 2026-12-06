import underPressure from '@fastify/under-pressure';
import Fastify from 'fastify';
import type { FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod';
import type { RelayApplication } from '@relay/application';

import { toApiError } from './errors.ts';
import { createGraphQLHandler } from './graphql.ts';
import { registerApiMetrics } from './metrics.ts';
import { registerApiRoutes } from './routes.ts';
import { registerWebhookRoutes } from './webhook-routes.ts';

export interface ApiServerOptions extends FastifyServerOptions {
  readonly readinessCheck?: () => Promise<void>;
}

const LOGGER_REDACTIONS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers.x-api-key',
  'res.headers.set-cookie',
  'secret',
  'password',
  'token',
  'authorization',
  'DATABASE_URL',
  'DIRECT_URL',
  '*.secret',
  '*.password',
  '*.token',
  '*.authorization',
  '*.DATABASE_URL',
  '*.DIRECT_URL',
];

export function createApiServer(application: RelayApplication, options: ApiServerOptions = {}) {
  const { readinessCheck, ...fastifyOptions } = options;
  const server = Fastify({
    ...fastifyOptions,
    logger:
      fastifyOptions.logger ??
      ({
        level: 'info',
        redact: { paths: LOGGER_REDACTIONS, censor: '[REDACTED]' },
      } as NonNullable<FastifyServerOptions['logger']>),
  });

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  server.register(underPressure, {
    maxEventLoopDelay: 1_000,
    maxHeapUsedBytes: 1_073_741_824,
    maxRssBytes: 1_610_612_736,
    pressureHandler: (request, reply, type, value) => {
      request.log.warn({ pressureType: type, value }, 'API runtime pressure threshold exceeded');
      reply.code(503).send({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Service is temporarily overloaded' },
        requestId: request.id,
      });
    },
  });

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

  const metrics = registerApiMetrics(server);

  registerApiRoutes(server, application, metrics);
  registerWebhookRoutes(server, application);

  server.get('/health/live', { config: { pressureHandler: () => undefined } }, async () => ({
    status: 'ok' as const,
  }));
  server.get('/health/ready', async (_request, reply) => {
    try {
      await readinessCheck?.();

      return { status: 'ok' as const };
    } catch (error) {
      server.log.warn({ err: error }, 'API readiness check failed');

      return reply.code(503).send({ status: 'unavailable' as const });
    }
  });

  const yoga = createGraphQLHandler(
    application,
    metrics.recordSyncOutcome,
    metrics.recordSyncDuration,
  );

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
