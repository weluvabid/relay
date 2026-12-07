import type { FastifyReply, FastifyRequest } from 'fastify';

/** Abort downstream work when the client disconnects before the response completes. */
export function createRequestSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const onClose = (): void => {
    if (!reply.raw.writableEnded) abort();
  };
  const cleanup = (): void => {
    request.raw.off('aborted', abort);
    reply.raw.off('close', onClose);
    reply.raw.off('finish', cleanup);
  };

  request.raw.once('aborted', abort);
  reply.raw.once('close', onClose);
  reply.raw.once('finish', cleanup);

  return controller.signal;
}

export function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}
