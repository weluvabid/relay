import underPressure from '@fastify/under-pressure';
import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import type { FastifyServerOptions } from 'fastify';
import {
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
} from '@fastify/type-provider-zod';
import type { RelayApplication } from '@relay/application';
import { RELAY_FASTIFY_REDACTION_PATHS, RELAY_REDACTION_CENSOR } from '@relay/observability';

import { isPublicApiPath, isValidBearerToken } from './auth.ts';
import { toApiError } from './errors.ts';
import { createGraphQLHandler } from './graphql.ts';
import { registerApiMetrics } from './metrics.ts';
import { registerApiRoutes } from './routes.ts';
import { registerWebhookRoutes } from './webhook-routes.ts';

export interface ApiServerOptions extends FastifyServerOptions {
  readonly readinessCheck?: () => Promise<void>;
  readonly authToken?: string;
}

export function createApiServer(application: RelayApplication, options: ApiServerOptions = {}) {
  const { readinessCheck, authToken, ...fastifyOptions } = options;
  const server = Fastify({
    ...fastifyOptions,
    logger:
      fastifyOptions.logger ??
      ({
        level: 'info',
        redact: { paths: [...RELAY_FASTIFY_REDACTION_PATHS], censor: RELAY_REDACTION_CENSOR },
      } as NonNullable<FastifyServerOptions['logger']>),
  });

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  if (authToken !== undefined) {
    if (authToken.length < 32 || authToken.trim() !== authToken) {
      throw new RangeError('API auth token must contain at least 32 characters');
    }

    server.addHook('onRequest', async (request, reply) => {
      if (isPublicApiPath(request.url)) {
        return;
      }

      if (!isValidBearerToken(request.headers.authorization, authToken)) {
        return reply
          .header('www-authenticate', 'Bearer realm="relay-api"')
          .code(401)
          .send({
            error: { code: 'UNAUTHENTICATED', message: 'A valid bearer token is required' },
            requestId: request.id,
          });
      }
    });
  }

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

  server.register(swagger, {
    openapi: {
      info: {
        title: 'Relay API',
        description:
          'REST API for ATS board discovery, job ingestion, search, and webhook delivery.',
        version: '0.1.0',
      },
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });

  server.get('/openapi.json', async () => server.swagger());

  const metrics = registerApiMetrics(server);
  const yoga = createGraphQLHandler(
    application,
    metrics.recordSyncOutcome,
    metrics.recordSyncDuration,
  );

  // @fastify/swagger observes routes through its onRoute hook. Register the
  // application routes in a subsequent plugin so that hook is installed
  // before Fastify registers any schema-bearing routes.
  server.register(async (apiServer) => {
    registerApiRoutes(apiServer, application, metrics);
    registerWebhookRoutes(apiServer, application);

    apiServer.get('/health/live', { config: { pressureHandler: () => undefined } }, async () => ({
      status: 'ok' as const,
    }));
    apiServer.get('/health/ready', async (_request, reply) => {
      try {
        await readinessCheck?.();

        return { status: 'ok' as const };
      } catch (error) {
        apiServer.log.warn({ err: error }, 'API readiness check failed');

        return reply.code(503).send({ status: 'unavailable' as const });
      }
    });

    apiServer.route({
      url: yoga.graphqlEndpoint,
      method: ['GET', 'POST', 'OPTIONS'],
      handler: (request, reply) =>
        yoga.handleNodeRequestAndResponse(request, reply, {
          req: request,
          reply,
        }),
    });
  });

  return server;
}
