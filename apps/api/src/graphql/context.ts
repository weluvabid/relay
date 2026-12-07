import { GraphQLError } from 'graphql';

import type { RelayApplication } from '@relay/application';

export type GraphQLContext = {
  readonly application: RelayApplication;
  readonly signal: AbortSignal;
  readonly requestId: string;
};

export function requireWebhooks(context: GraphQLContext) {
  if (context.application.webhooks === undefined) {
    throw new GraphQLError('Webhook management is not configured', {
      extensions: { code: 'WEBHOOKS_UNAVAILABLE' },
    });
  }

  return context.application.webhooks;
}
