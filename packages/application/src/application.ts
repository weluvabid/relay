import type { ATSAdapter } from '@relay/adapter-sdk';
import type { BoardRegistry, VerificationPolicy } from '@relay/discovery';
import type { IngestionStore, SyncOptions } from '@relay/ingestion';

import { BoardApplicationService } from './boards.ts';
import { JobApplicationService } from './jobs.ts';

export interface RelayApplicationDependencies {
  readonly adapters: readonly ATSAdapter[];
  readonly boardRegistry: BoardRegistry;
  readonly ingestionStore: IngestionStore;
  readonly verificationPolicy?: VerificationPolicy;
  readonly ingestionOptions?: SyncOptions;
}

/** API-neutral application composition shared by REST, GraphQL and CLI. */
export class RelayApplication {
  readonly boards: BoardApplicationService;
  readonly jobs: JobApplicationService;

  constructor(dependencies: RelayApplicationDependencies) {
    this.boards = new BoardApplicationService({
      adapters: dependencies.adapters,
      registry: dependencies.boardRegistry,
      ...(dependencies.verificationPolicy === undefined
        ? {}
        : { verificationPolicy: dependencies.verificationPolicy }),
    });

    this.jobs = new JobApplicationService({
      adapters: dependencies.adapters,
      registry: dependencies.boardRegistry,
      store: dependencies.ingestionStore,
      ...(dependencies.ingestionOptions === undefined
        ? {}
        : { ingestionOptions: dependencies.ingestionOptions }),
    });
  }
}
