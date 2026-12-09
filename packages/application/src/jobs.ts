import type { ATSAdapter } from '@relay/adapter-sdk';
import type { BoardRegistry } from '@relay/discovery';
import type { JobDraft } from '@relay/domain';
import { IngestionService } from '@relay/ingestion';
import type {
  IngestionStore,
  JobSearchFilter,
  JobSearchPage,
  StoredJobFilter,
  SyncBoardInput,
  SyncBoardResult,
  SyncOptions,
  SyncRun,
  SyncRunFilter,
} from '@relay/ingestion';

export interface JobApplicationDependencies {
  readonly adapters: readonly ATSAdapter[];
  readonly registry: BoardRegistry;
  readonly store: IngestionStore;
  readonly ingestionOptions?: SyncOptions;
}

export class JobApplicationService {
  private readonly ingestion: IngestionService;
  private readonly store: IngestionStore;

  constructor(dependencies: JobApplicationDependencies) {
    this.store = dependencies.store;
    this.ingestion = new IngestionService({
      adapters: dependencies.adapters,
      registry: dependencies.registry,
      store: dependencies.store,
      ...(dependencies.ingestionOptions === undefined
        ? {}
        : { options: dependencies.ingestionOptions }),
    });
  }

  syncBoard(input: SyncBoardInput, signal: AbortSignal): Promise<SyncBoardResult> {
    return this.ingestion.syncBoard(input, signal);
  }

  syncBoards(
    inputs: readonly SyncBoardInput[],
    signal: AbortSignal,
    onResult?: (result: SyncBoardResult, index: number) => void,
  ): Promise<readonly SyncBoardResult[]> {
    return this.ingestion.syncBoards(inputs, signal, onResult);
  }

  syncVerifiedBoards(
    signal: AbortSignal,
    onResult?: (result: SyncBoardResult, index: number) => void,
  ): Promise<readonly SyncBoardResult[]> {
    return this.ingestion.syncVerifiedBoards(signal, onResult);
  }

  getSyncRun(runId: string): Promise<SyncRun | undefined> {
    return this.store.getRun(runId);
  }

  listSyncRuns(filter: SyncRunFilter = {}): Promise<readonly SyncRun[]> {
    return this.store.listRuns(filter);
  }

  listJobs(filter: StoredJobFilter = {}): Promise<readonly JobDraft[]> {
    return this.store.listJobs(filter);
  }

  searchJobs(filter: JobSearchFilter): Promise<readonly JobDraft[]> {
    return this.store.searchJobs(filter);
  }

  searchJobsPage(filter: JobSearchFilter): Promise<JobSearchPage> {
    return this.store.searchJobsPage(filter);
  }
}
