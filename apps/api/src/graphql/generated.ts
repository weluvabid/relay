import type { GraphQLResolveInfo, GraphQLScalarType, GraphQLScalarTypeConfig } from 'graphql';
import type { WebhookSubscriptionModel } from '@relay/events';
export type Maybe<T> = T | null | undefined;
export type InputMaybe<T> = T | null | undefined;
export type Omit<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>>;
export type RequireFields<T, K extends keyof T> = Omit<T, K> & { [P in K]-?: NonNullable<T[P]> };
/** All built-in and custom scalars, mapped to their actual values */
export type Scalars = {
  ID: { input: string; output: string; }
  String: { input: string; output: string; }
  Boolean: { input: boolean; output: boolean; }
  Int: { input: number; output: number; }
  Float: { input: number; output: number; }
  JSON: { input: unknown; output: unknown; }
};

export type AtsProvider =
  | 'ashby'
  | 'greenhouse'
  | 'lever'
  | 'pinpoint'
  | 'recruitee'
  | 'smartrecruiters'
  | 'teamtailor'
  | 'workable'
  | 'workday';

export type AtsSource = {
  readonly __typename?: 'AtsSource';
  readonly boardId: Scalars['String']['output'];
  readonly careerSiteUrl?: Maybe<Scalars['String']['output']>;
  readonly company?: Maybe<CatalogCompany>;
  readonly discoveredAt: Scalars['String']['output'];
  readonly lastVerifiedAt?: Maybe<Scalars['String']['output']>;
  readonly provenance: Scalars['JSON']['output'];
  readonly provider: AtsProvider;
  readonly providerBoardId: Scalars['String']['output'];
  readonly schemaVersion: Scalars['Int']['output'];
  readonly source: DiscoverySource;
  readonly sourceKey: Scalars['String']['output'];
  readonly sourceUrls: ReadonlyArray<Scalars['String']['output']>;
  readonly status: SourceCatalogStatus;
};

export type Board = {
  readonly __typename?: 'Board';
  readonly boardId: Scalars['String']['output'];
  readonly careerSiteUrl?: Maybe<Scalars['String']['output']>;
  readonly companyName?: Maybe<Scalars['String']['output']>;
  readonly companyWebsite?: Maybe<Scalars['String']['output']>;
  readonly consecutiveNotFound: Scalars['Int']['output'];
  readonly createdAt: Scalars['String']['output'];
  readonly jobCount?: Maybe<Scalars['Int']['output']>;
  readonly lastCheckedAt?: Maybe<Scalars['String']['output']>;
  readonly lastFailureMessage?: Maybe<Scalars['String']['output']>;
  readonly lastSuccessfulSyncAt?: Maybe<Scalars['String']['output']>;
  readonly lastVerificationStatus?: Maybe<Scalars['String']['output']>;
  readonly lastVerifiedAt?: Maybe<Scalars['String']['output']>;
  readonly provider: AtsProvider;
  readonly providerBoardId: Scalars['String']['output'];
  readonly source: DiscoverySource;
  readonly sourceUrls: ReadonlyArray<Scalars['String']['output']>;
  readonly status: BoardStatus;
  readonly updatedAt: Scalars['String']['output'];
  readonly verificationFailures: Scalars['Int']['output'];
};

export type BoardPage = {
  readonly __typename?: 'BoardPage';
  readonly data: ReadonlyArray<Board>;
  readonly page: PageInfo;
};

export type BoardStatus =
  | 'candidate'
  | 'inactive'
  | 'quarantined'
  | 'verified';

export type CatalogCompany = {
  readonly __typename?: 'CatalogCompany';
  readonly aliases: ReadonlyArray<Scalars['String']['output']>;
  readonly canonicalDomain: Scalars['String']['output'];
  readonly displayName: Scalars['String']['output'];
  readonly id: Scalars['String']['output'];
};

export type Compensation = {
  readonly __typename?: 'Compensation';
  readonly currency: Scalars['String']['output'];
  readonly interval: CompensationInterval;
  readonly maxAmount?: Maybe<Scalars['Float']['output']>;
  readonly minAmount?: Maybe<Scalars['Float']['output']>;
};

export type CompensationInterval =
  | 'BIWEEK'
  | 'DAY'
  | 'HOUR'
  | 'MONTH'
  | 'SEMIMONTH'
  | 'UNKNOWN'
  | 'WEEK'
  | 'YEAR';

export type CreateWebhookInput = {
  readonly description?: InputMaybe<Scalars['String']['input']>;
  readonly enabled?: InputMaybe<Scalars['Boolean']['input']>;
  readonly eventTypes: ReadonlyArray<RelayEventType>;
  readonly url: Scalars['String']['input'];
};

export type CreatedWebhookSubscription = {
  readonly __typename?: 'CreatedWebhookSubscription';
  readonly secret: Scalars['String']['output'];
  readonly subscription: WebhookSubscription;
};

export type DiscoveryCandidateInput = {
  readonly boardId: Scalars['String']['input'];
  readonly careerSiteUrl?: InputMaybe<Scalars['String']['input']>;
  readonly companyName?: InputMaybe<Scalars['String']['input']>;
  readonly companyWebsite?: InputMaybe<Scalars['String']['input']>;
  readonly discoveredAt: Scalars['String']['input'];
  readonly provenance?: InputMaybe<Scalars['JSON']['input']>;
  readonly provider: AtsProvider;
  readonly providerBoardId?: InputMaybe<Scalars['String']['input']>;
  readonly source: DiscoverySource;
  readonly sourceUrl: Scalars['String']['input'];
};

export type DiscoveryMetadataInput = {
  readonly companyName?: InputMaybe<Scalars['String']['input']>;
  readonly companyWebsite?: InputMaybe<Scalars['String']['input']>;
  readonly provenance?: InputMaybe<Scalars['JSON']['input']>;
};

export type DiscoverySource =
  | 'crawl'
  | 'import'
  | 'manual'
  | 'seed';

export type EmploymentType =
  | 'CONTRACT'
  | 'FULL_TIME'
  | 'INTERNSHIP'
  | 'OTHER'
  | 'PART_TIME'
  | 'TEMPORARY'
  | 'UNKNOWN';

export type ExternalReference = {
  readonly __typename?: 'ExternalReference';
  readonly boardId: Scalars['String']['output'];
  readonly canonicalUrl: Scalars['String']['output'];
  readonly externalId: Scalars['String']['output'];
  readonly provider: AtsProvider;
};

export type Health = {
  readonly __typename?: 'Health';
  readonly status: Scalars['String']['output'];
};

export type Job = {
  readonly __typename?: 'Job';
  readonly applicationUrl: Scalars['String']['output'];
  readonly compensation?: Maybe<Compensation>;
  readonly department?: Maybe<Scalars['String']['output']>;
  readonly description?: Maybe<Scalars['String']['output']>;
  readonly employmentType: EmploymentType;
  readonly locations: ReadonlyArray<JobLocation>;
  readonly publishedAt?: Maybe<Scalars['String']['output']>;
  readonly source: ExternalReference;
  readonly team?: Maybe<Scalars['String']['output']>;
  readonly title: Scalars['String']['output'];
  readonly updatedAt?: Maybe<Scalars['String']['output']>;
};

export type JobLocation = {
  readonly __typename?: 'JobLocation';
  readonly city?: Maybe<Scalars['String']['output']>;
  readonly countryCode?: Maybe<Scalars['String']['output']>;
  readonly name?: Maybe<Scalars['String']['output']>;
  readonly region?: Maybe<Scalars['String']['output']>;
  readonly workplaceType: WorkplaceType;
};

export type JobPage = {
  readonly __typename?: 'JobPage';
  readonly data: ReadonlyArray<Job>;
  readonly page: PageInfo;
};

export type JobSearchInput = {
  readonly boardId?: InputMaybe<Scalars['String']['input']>;
  readonly countryCodes?: InputMaybe<ReadonlyArray<Scalars['String']['input']>>;
  readonly cursor?: InputMaybe<Scalars['String']['input']>;
  readonly employmentTypes?: InputMaybe<ReadonlyArray<EmploymentType>>;
  readonly limit?: InputMaybe<Scalars['Int']['input']>;
  readonly provider?: InputMaybe<AtsProvider>;
  readonly publishedAfter?: InputMaybe<Scalars['String']['input']>;
  readonly publishedBefore?: InputMaybe<Scalars['String']['input']>;
  readonly query: Scalars['String']['input'];
  readonly workplaceTypes?: InputMaybe<ReadonlyArray<WorkplaceType>>;
};

export type JobSearchResult = {
  readonly __typename?: 'JobSearchResult';
  readonly data: ReadonlyArray<Job>;
  readonly page: SearchPageInfo;
};

export type Mutation = {
  readonly __typename?: 'Mutation';
  readonly createWebhook: CreatedWebhookSubscription;
  readonly discoverBoard?: Maybe<Board>;
  readonly discoverBoards: ReadonlyArray<Board>;
  readonly importBoards: ReadonlyArray<Board>;
  readonly revokeWebhook: Scalars['Boolean']['output'];
  readonly syncBoard: SyncBoardResult;
  readonly syncVerifiedBoards: ReadonlyArray<SyncBoardResult>;
  readonly updateWebhook: WebhookSubscription;
  readonly verifyBoard: Board;
};


export type MutationCreateWebhookArgs = {
  input: CreateWebhookInput;
};


export type MutationDiscoverBoardArgs = {
  metadata?: InputMaybe<DiscoveryMetadataInput>;
  url: Scalars['String']['input'];
};


export type MutationDiscoverBoardsArgs = {
  metadata?: InputMaybe<DiscoveryMetadataInput>;
  urls: ReadonlyArray<Scalars['String']['input']>;
};


export type MutationImportBoardsArgs = {
  candidates: ReadonlyArray<DiscoveryCandidateInput>;
};


export type MutationRevokeWebhookArgs = {
  id: Scalars['String']['input'];
};


export type MutationSyncBoardArgs = {
  boardId: Scalars['String']['input'];
  provider: AtsProvider;
};


export type MutationUpdateWebhookArgs = {
  id: Scalars['String']['input'];
  input: UpdateWebhookInput;
};


export type MutationVerifyBoardArgs = {
  boardId: Scalars['String']['input'];
  provider: AtsProvider;
};

export type PageInfo = {
  readonly __typename?: 'PageInfo';
  readonly hasMore: Scalars['Boolean']['output'];
  readonly limit: Scalars['Int']['output'];
  readonly offset: Scalars['Int']['output'];
};

export type Query = {
  readonly __typename?: 'Query';
  readonly board?: Maybe<Board>;
  readonly boards: BoardPage;
  readonly health: Health;
  readonly jobs: JobPage;
  readonly searchJobs: JobSearchResult;
  readonly sources: SourceCatalogPage;
  readonly syncRun?: Maybe<SyncRun>;
  readonly syncRuns: SyncRunPage;
  readonly webhook?: Maybe<WebhookSubscription>;
  readonly webhookDeliveries: WebhookDeliveryPage;
  readonly webhookDeliveryAttempts: WebhookDeliveryAttemptPage;
  readonly webhooks: WebhookSubscriptionPage;
};


export type QueryBoardArgs = {
  boardId: Scalars['String']['input'];
  provider: AtsProvider;
};


export type QueryBoardsArgs = {
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
  provider?: InputMaybe<AtsProvider>;
  status?: InputMaybe<BoardStatus>;
};


export type QueryJobsArgs = {
  boardId?: InputMaybe<Scalars['String']['input']>;
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
  provider?: InputMaybe<AtsProvider>;
};


export type QuerySearchJobsArgs = {
  input: JobSearchInput;
};


export type QuerySourcesArgs = {
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
  provider?: InputMaybe<AtsProvider>;
};


export type QuerySyncRunArgs = {
  runId: Scalars['String']['input'];
};


export type QuerySyncRunsArgs = {
  boardId?: InputMaybe<Scalars['String']['input']>;
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
  provider?: InputMaybe<AtsProvider>;
  status?: InputMaybe<SyncRunStatus>;
};


export type QueryWebhookArgs = {
  id: Scalars['String']['input'];
};


export type QueryWebhookDeliveriesArgs = {
  id: Scalars['String']['input'];
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
};


export type QueryWebhookDeliveryAttemptsArgs = {
  deliveryId: Scalars['String']['input'];
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
  subscriptionId: Scalars['String']['input'];
};


export type QueryWebhooksArgs = {
  limit?: InputMaybe<Scalars['Int']['input']>;
  offset?: InputMaybe<Scalars['Int']['input']>;
};

export type RelayEventType =
  | 'BOARD_DEACTIVATED'
  | 'BOARD_VERIFIED'
  | 'JOB_CREATED'
  | 'JOB_UPDATED'
  | 'SYNC_CANCELLED'
  | 'SYNC_COMPLETED'
  | 'SYNC_FAILED';

export type SearchPageInfo = {
  readonly __typename?: 'SearchPageInfo';
  readonly hasMore: Scalars['Boolean']['output'];
  readonly limit: Scalars['Int']['output'];
  readonly nextCursor?: Maybe<Scalars['String']['output']>;
};

export type SourceCatalogPage = {
  readonly __typename?: 'SourceCatalogPage';
  readonly data: ReadonlyArray<AtsSource>;
  readonly page: PageInfo;
};

export type SourceCatalogStatus =
  | 'candidate'
  | 'needs_review'
  | 'rejected'
  | 'verified';

export type SyncBoardResult = {
  readonly __typename?: 'SyncBoardResult';
  readonly boardId: Scalars['String']['output'];
  readonly failure?: Maybe<SyncFailure>;
  readonly provider: AtsProvider;
  readonly run?: Maybe<SyncRun>;
  readonly status: SyncBoardStatus;
  readonly warning?: Maybe<Scalars['String']['output']>;
};

export type SyncBoardStatus =
  | 'cancelled'
  | 'failed'
  | 'succeeded';

export type SyncFailure = {
  readonly __typename?: 'SyncFailure';
  readonly code: SyncFailureCode;
  readonly message: Scalars['String']['output'];
  readonly retryable: Scalars['Boolean']['output'];
};

export type SyncFailureCode =
  | 'ABORTED'
  | 'AUTH_REQUIRED'
  | 'BOARD_NOT_FOUND'
  | 'EMPTY_SYNC_RESULT'
  | 'INVALID_PAGE'
  | 'INVALID_RESPONSE'
  | 'PAGE_LIMIT_EXCEEDED'
  | 'RATE_LIMITED'
  | 'SYNC_ALREADY_RUNNING'
  | 'SYNC_NOT_ALLOWED'
  | 'UNEXPECTED'
  | 'UNSUPPORTED_OPERATION'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_UNAVAILABLE';

export type SyncRun = {
  readonly __typename?: 'SyncRun';
  readonly boardId: Scalars['String']['output'];
  readonly completedAt?: Maybe<Scalars['String']['output']>;
  readonly failure?: Maybe<SyncFailure>;
  readonly id: Scalars['String']['output'];
  readonly jobsFetched: Scalars['Int']['output'];
  readonly nextCursor?: Maybe<Scalars['String']['output']>;
  readonly pagesFetched: Scalars['Int']['output'];
  readonly provider: AtsProvider;
  readonly startedAt: Scalars['String']['output'];
  readonly status: SyncRunStatus;
  readonly uniqueJobsFetched: Scalars['Int']['output'];
  readonly updatedAt: Scalars['String']['output'];
};

export type SyncRunPage = {
  readonly __typename?: 'SyncRunPage';
  readonly data: ReadonlyArray<SyncRun>;
  readonly page: PageInfo;
};

export type SyncRunStatus =
  | 'cancelled'
  | 'failed'
  | 'running'
  | 'succeeded';

export type UpdateWebhookInput = {
  readonly description?: InputMaybe<Scalars['String']['input']>;
  readonly enabled?: InputMaybe<Scalars['Boolean']['input']>;
  readonly eventTypes?: InputMaybe<ReadonlyArray<RelayEventType>>;
  readonly url?: InputMaybe<Scalars['String']['input']>;
};

export type WebhookDelivery = {
  readonly __typename?: 'WebhookDelivery';
  readonly attempts: Scalars['Int']['output'];
  readonly createdAt: Scalars['String']['output'];
  readonly deliveredAt?: Maybe<Scalars['String']['output']>;
  readonly eventId: Scalars['String']['output'];
  readonly id: Scalars['String']['output'];
  readonly lastError?: Maybe<Scalars['String']['output']>;
  readonly nextAttemptAt?: Maybe<Scalars['String']['output']>;
  readonly status: Scalars['String']['output'];
  readonly subscriptionId: Scalars['String']['output'];
};

export type WebhookDeliveryAttempt = {
  readonly __typename?: 'WebhookDeliveryAttempt';
  readonly attemptNumber: Scalars['Int']['output'];
  readonly completedAt?: Maybe<Scalars['String']['output']>;
  readonly deliveryId: Scalars['String']['output'];
  readonly error?: Maybe<Scalars['String']['output']>;
  readonly httpStatus?: Maybe<Scalars['Int']['output']>;
  readonly id: Scalars['String']['output'];
  readonly startedAt: Scalars['String']['output'];
  readonly status: Scalars['String']['output'];
};

export type WebhookDeliveryAttemptPage = {
  readonly __typename?: 'WebhookDeliveryAttemptPage';
  readonly data: ReadonlyArray<WebhookDeliveryAttempt>;
  readonly page: PageInfo;
};

export type WebhookDeliveryPage = {
  readonly __typename?: 'WebhookDeliveryPage';
  readonly data: ReadonlyArray<WebhookDelivery>;
  readonly page: PageInfo;
};

export type WebhookSubscription = {
  readonly __typename?: 'WebhookSubscription';
  readonly consecutiveFailures: Scalars['Int']['output'];
  readonly createdAt: Scalars['String']['output'];
  readonly description?: Maybe<Scalars['String']['output']>;
  readonly disabledReason?: Maybe<Scalars['String']['output']>;
  readonly enabled: Scalars['Boolean']['output'];
  readonly eventTypes: ReadonlyArray<RelayEventType>;
  readonly id: Scalars['String']['output'];
  readonly lastFailureAt?: Maybe<Scalars['String']['output']>;
  readonly updatedAt: Scalars['String']['output'];
  readonly url: Scalars['String']['output'];
};

export type WebhookSubscriptionPage = {
  readonly __typename?: 'WebhookSubscriptionPage';
  readonly data: ReadonlyArray<WebhookSubscription>;
  readonly page: PageInfo;
};

export type WorkplaceType =
  | 'HYBRID'
  | 'ONSITE'
  | 'REMOTE'
  | 'UNSPECIFIED';



export type ResolverTypeWrapper<T> = Promise<T | null | undefined> | T | null | undefined;


export type ResolverWithResolve<TResult, TParent, TContext, TArgs> = {
  resolve: ResolverFn<TResult, TParent, TContext, TArgs>;
};
export type Resolver<TResult, TParent = Record<PropertyKey, never>, TContext = Record<PropertyKey, never>, TArgs = Record<PropertyKey, never>> = ResolverFn<TResult, TParent, TContext, TArgs> | ResolverWithResolve<TResult, TParent, TContext, TArgs>;

export type ResolverFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => Promise<TResult> | TResult;

export type SubscriptionSubscribeFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => AsyncIterable<TResult> | Promise<AsyncIterable<TResult>>;

export type SubscriptionResolveFn<TResult, TParent, TContext, TArgs> = (
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => TResult | Promise<TResult>;

export interface SubscriptionSubscriberObject<TResult, TKey extends string, TParent, TContext, TArgs> {
  subscribe: SubscriptionSubscribeFn<{ [key in TKey]: TResult }, TParent, TContext, TArgs>;
  resolve?: SubscriptionResolveFn<TResult, { [key in TKey]: TResult }, TContext, TArgs>;
}

export interface SubscriptionResolverObject<TResult, TParent, TContext, TArgs> {
  subscribe: SubscriptionSubscribeFn<any, TParent, TContext, TArgs>;
  resolve: SubscriptionResolveFn<TResult, any, TContext, TArgs>;
}

export type SubscriptionObject<TResult, TKey extends string, TParent, TContext, TArgs> =
  | SubscriptionSubscriberObject<TResult, TKey, TParent, TContext, TArgs>
  | SubscriptionResolverObject<TResult, TParent, TContext, TArgs>;

export type SubscriptionResolver<TResult, TKey extends string, TParent = Record<PropertyKey, never>, TContext = Record<PropertyKey, never>, TArgs = Record<PropertyKey, never>> =
  | ((...args: any[]) => SubscriptionObject<TResult, TKey, TParent, TContext, TArgs>)
  | SubscriptionObject<TResult, TKey, TParent, TContext, TArgs>;

export type TypeResolveFn<TTypes, TParent = Record<PropertyKey, never>, TContext = Record<PropertyKey, never>> = (
  parent: TParent,
  context: TContext,
  info: GraphQLResolveInfo
) => Maybe<TTypes> | Promise<Maybe<TTypes>>;

export type IsTypeOfResolverFn<T = Record<PropertyKey, never>, TContext = Record<PropertyKey, never>> = (obj: T, context: TContext, info: GraphQLResolveInfo) => boolean | Promise<boolean>;

export type NextResolverFn<T> = () => Promise<T>;

export type DirectiveResolverFn<TResult = Record<PropertyKey, never>, TParent = Record<PropertyKey, never>, TContext = Record<PropertyKey, never>, TArgs = Record<PropertyKey, never>> = (
  next: NextResolverFn<TResult>,
  parent: TParent,
  args: TArgs,
  context: TContext,
  info: GraphQLResolveInfo
) => TResult | Promise<TResult>;





/** Mapping between all available schema types and the resolvers types */
export type ResolversTypes = {
  ATSProvider: AtsProvider;
  AtsSource: ResolverTypeWrapper<AtsSource>;
  Board: ResolverTypeWrapper<Board>;
  BoardPage: ResolverTypeWrapper<BoardPage>;
  BoardStatus: BoardStatus;
  Boolean: ResolverTypeWrapper<Scalars['Boolean']['output']>;
  CatalogCompany: ResolverTypeWrapper<CatalogCompany>;
  Compensation: ResolverTypeWrapper<Compensation>;
  CompensationInterval: CompensationInterval;
  CreateWebhookInput: CreateWebhookInput;
  CreatedWebhookSubscription: ResolverTypeWrapper<Omit<CreatedWebhookSubscription, 'subscription'> & { subscription: ResolversTypes['WebhookSubscription'] }>;
  DiscoveryCandidateInput: DiscoveryCandidateInput;
  DiscoveryMetadataInput: DiscoveryMetadataInput;
  DiscoverySource: DiscoverySource;
  EmploymentType: EmploymentType;
  ExternalReference: ResolverTypeWrapper<ExternalReference>;
  Float: ResolverTypeWrapper<Scalars['Float']['output']>;
  Health: ResolverTypeWrapper<Health>;
  Int: ResolverTypeWrapper<Scalars['Int']['output']>;
  JSON: ResolverTypeWrapper<Scalars['JSON']['output']>;
  Job: ResolverTypeWrapper<Job>;
  JobLocation: ResolverTypeWrapper<JobLocation>;
  JobPage: ResolverTypeWrapper<JobPage>;
  JobSearchInput: JobSearchInput;
  JobSearchResult: ResolverTypeWrapper<JobSearchResult>;
  Mutation: ResolverTypeWrapper<Record<PropertyKey, never>>;
  PageInfo: ResolverTypeWrapper<PageInfo>;
  Query: ResolverTypeWrapper<Record<PropertyKey, never>>;
  RelayEventType: RelayEventType;
  SearchPageInfo: ResolverTypeWrapper<SearchPageInfo>;
  SourceCatalogPage: ResolverTypeWrapper<SourceCatalogPage>;
  SourceCatalogStatus: SourceCatalogStatus;
  String: ResolverTypeWrapper<Scalars['String']['output']>;
  SyncBoardResult: ResolverTypeWrapper<SyncBoardResult>;
  SyncBoardStatus: SyncBoardStatus;
  SyncFailure: ResolverTypeWrapper<SyncFailure>;
  SyncFailureCode: SyncFailureCode;
  SyncRun: ResolverTypeWrapper<SyncRun>;
  SyncRunPage: ResolverTypeWrapper<SyncRunPage>;
  SyncRunStatus: SyncRunStatus;
  UpdateWebhookInput: UpdateWebhookInput;
  WebhookDelivery: ResolverTypeWrapper<WebhookDelivery>;
  WebhookDeliveryAttempt: ResolverTypeWrapper<WebhookDeliveryAttempt>;
  WebhookDeliveryAttemptPage: ResolverTypeWrapper<WebhookDeliveryAttemptPage>;
  WebhookDeliveryPage: ResolverTypeWrapper<WebhookDeliveryPage>;
  WebhookSubscription: ResolverTypeWrapper<WebhookSubscriptionModel>;
  WebhookSubscriptionPage: ResolverTypeWrapper<Omit<WebhookSubscriptionPage, 'data'> & { data: ReadonlyArray<ResolversTypes['WebhookSubscription']> }>;
  WorkplaceType: WorkplaceType;
};

/** Mapping between all available schema types and the resolvers parents */
export type ResolversParentTypes = {
  AtsSource: AtsSource;
  Board: Board;
  BoardPage: BoardPage;
  Boolean: Scalars['Boolean']['output'];
  CatalogCompany: CatalogCompany;
  Compensation: Compensation;
  CreateWebhookInput: CreateWebhookInput;
  CreatedWebhookSubscription: Omit<CreatedWebhookSubscription, 'subscription'> & { subscription: ResolversParentTypes['WebhookSubscription'] };
  DiscoveryCandidateInput: DiscoveryCandidateInput;
  DiscoveryMetadataInput: DiscoveryMetadataInput;
  ExternalReference: ExternalReference;
  Float: Scalars['Float']['output'];
  Health: Health;
  Int: Scalars['Int']['output'];
  JSON: Scalars['JSON']['output'];
  Job: Job;
  JobLocation: JobLocation;
  JobPage: JobPage;
  JobSearchInput: JobSearchInput;
  JobSearchResult: JobSearchResult;
  Mutation: Record<PropertyKey, never>;
  PageInfo: PageInfo;
  Query: Record<PropertyKey, never>;
  SearchPageInfo: SearchPageInfo;
  SourceCatalogPage: SourceCatalogPage;
  String: Scalars['String']['output'];
  SyncBoardResult: SyncBoardResult;
  SyncFailure: SyncFailure;
  SyncRun: SyncRun;
  SyncRunPage: SyncRunPage;
  UpdateWebhookInput: UpdateWebhookInput;
  WebhookDelivery: WebhookDelivery;
  WebhookDeliveryAttempt: WebhookDeliveryAttempt;
  WebhookDeliveryAttemptPage: WebhookDeliveryAttemptPage;
  WebhookDeliveryPage: WebhookDeliveryPage;
  WebhookSubscription: WebhookSubscriptionModel;
  WebhookSubscriptionPage: Omit<WebhookSubscriptionPage, 'data'> & { data: ReadonlyArray<ResolversParentTypes['WebhookSubscription']> };
};

export type AtsSourceResolvers<ContextType = any, ParentType extends ResolversParentTypes['AtsSource'] = ResolversParentTypes['AtsSource']> = {
  boardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  careerSiteUrl?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  company?: Resolver<Maybe<ResolversTypes['CatalogCompany']>, ParentType, ContextType>;
  discoveredAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  lastVerifiedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  provenance?: Resolver<ResolversTypes['JSON'], ParentType, ContextType>;
  provider?: Resolver<ResolversTypes['ATSProvider'], ParentType, ContextType>;
  providerBoardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  schemaVersion?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  source?: Resolver<ResolversTypes['DiscoverySource'], ParentType, ContextType>;
  sourceKey?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  sourceUrls?: Resolver<ReadonlyArray<ResolversTypes['String']>, ParentType, ContextType>;
  status?: Resolver<ResolversTypes['SourceCatalogStatus'], ParentType, ContextType>;
};

export type BoardResolvers<ContextType = any, ParentType extends ResolversParentTypes['Board'] = ResolversParentTypes['Board']> = {
  boardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  careerSiteUrl?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  companyName?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  companyWebsite?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  consecutiveNotFound?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  createdAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  jobCount?: Resolver<Maybe<ResolversTypes['Int']>, ParentType, ContextType>;
  lastCheckedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  lastFailureMessage?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  lastSuccessfulSyncAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  lastVerificationStatus?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  lastVerifiedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  provider?: Resolver<ResolversTypes['ATSProvider'], ParentType, ContextType>;
  providerBoardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  source?: Resolver<ResolversTypes['DiscoverySource'], ParentType, ContextType>;
  sourceUrls?: Resolver<ReadonlyArray<ResolversTypes['String']>, ParentType, ContextType>;
  status?: Resolver<ResolversTypes['BoardStatus'], ParentType, ContextType>;
  updatedAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  verificationFailures?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
};

export type BoardPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['BoardPage'] = ResolversParentTypes['BoardPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['Board']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type CatalogCompanyResolvers<ContextType = any, ParentType extends ResolversParentTypes['CatalogCompany'] = ResolversParentTypes['CatalogCompany']> = {
  aliases?: Resolver<ReadonlyArray<ResolversTypes['String']>, ParentType, ContextType>;
  canonicalDomain?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  displayName?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  id?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export type CompensationResolvers<ContextType = any, ParentType extends ResolversParentTypes['Compensation'] = ResolversParentTypes['Compensation']> = {
  currency?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  interval?: Resolver<ResolversTypes['CompensationInterval'], ParentType, ContextType>;
  maxAmount?: Resolver<Maybe<ResolversTypes['Float']>, ParentType, ContextType>;
  minAmount?: Resolver<Maybe<ResolversTypes['Float']>, ParentType, ContextType>;
};

export type CreatedWebhookSubscriptionResolvers<ContextType = any, ParentType extends ResolversParentTypes['CreatedWebhookSubscription'] = ResolversParentTypes['CreatedWebhookSubscription']> = {
  secret?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  subscription?: Resolver<ResolversTypes['WebhookSubscription'], ParentType, ContextType>;
};

export type ExternalReferenceResolvers<ContextType = any, ParentType extends ResolversParentTypes['ExternalReference'] = ResolversParentTypes['ExternalReference']> = {
  boardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  canonicalUrl?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  externalId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  provider?: Resolver<ResolversTypes['ATSProvider'], ParentType, ContextType>;
};

export type HealthResolvers<ContextType = any, ParentType extends ResolversParentTypes['Health'] = ResolversParentTypes['Health']> = {
  status?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export interface JsonScalarConfig extends GraphQLScalarTypeConfig<ResolversTypes['JSON'], any> {
  name: 'JSON';
}

export type JobResolvers<ContextType = any, ParentType extends ResolversParentTypes['Job'] = ResolversParentTypes['Job']> = {
  applicationUrl?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  compensation?: Resolver<Maybe<ResolversTypes['Compensation']>, ParentType, ContextType>;
  department?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  description?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  employmentType?: Resolver<ResolversTypes['EmploymentType'], ParentType, ContextType>;
  locations?: Resolver<ReadonlyArray<ResolversTypes['JobLocation']>, ParentType, ContextType>;
  publishedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  source?: Resolver<ResolversTypes['ExternalReference'], ParentType, ContextType>;
  team?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  title?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  updatedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
};

export type JobLocationResolvers<ContextType = any, ParentType extends ResolversParentTypes['JobLocation'] = ResolversParentTypes['JobLocation']> = {
  city?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  countryCode?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  name?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  region?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  workplaceType?: Resolver<ResolversTypes['WorkplaceType'], ParentType, ContextType>;
};

export type JobPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['JobPage'] = ResolversParentTypes['JobPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['Job']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type JobSearchResultResolvers<ContextType = any, ParentType extends ResolversParentTypes['JobSearchResult'] = ResolversParentTypes['JobSearchResult']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['Job']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['SearchPageInfo'], ParentType, ContextType>;
};

export type MutationResolvers<ContextType = any, ParentType extends ResolversParentTypes['Mutation'] = ResolversParentTypes['Mutation']> = {
  createWebhook?: Resolver<ResolversTypes['CreatedWebhookSubscription'], ParentType, ContextType, RequireFields<MutationCreateWebhookArgs, 'input'>>;
  discoverBoard?: Resolver<Maybe<ResolversTypes['Board']>, ParentType, ContextType, RequireFields<MutationDiscoverBoardArgs, 'url'>>;
  discoverBoards?: Resolver<ReadonlyArray<ResolversTypes['Board']>, ParentType, ContextType, RequireFields<MutationDiscoverBoardsArgs, 'urls'>>;
  importBoards?: Resolver<ReadonlyArray<ResolversTypes['Board']>, ParentType, ContextType, RequireFields<MutationImportBoardsArgs, 'candidates'>>;
  revokeWebhook?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType, RequireFields<MutationRevokeWebhookArgs, 'id'>>;
  syncBoard?: Resolver<ResolversTypes['SyncBoardResult'], ParentType, ContextType, RequireFields<MutationSyncBoardArgs, 'boardId' | 'provider'>>;
  syncVerifiedBoards?: Resolver<ReadonlyArray<ResolversTypes['SyncBoardResult']>, ParentType, ContextType>;
  updateWebhook?: Resolver<ResolversTypes['WebhookSubscription'], ParentType, ContextType, RequireFields<MutationUpdateWebhookArgs, 'id' | 'input'>>;
  verifyBoard?: Resolver<ResolversTypes['Board'], ParentType, ContextType, RequireFields<MutationVerifyBoardArgs, 'boardId' | 'provider'>>;
};

export type PageInfoResolvers<ContextType = any, ParentType extends ResolversParentTypes['PageInfo'] = ResolversParentTypes['PageInfo']> = {
  hasMore?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
  limit?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  offset?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
};

export type QueryResolvers<ContextType = any, ParentType extends ResolversParentTypes['Query'] = ResolversParentTypes['Query']> = {
  board?: Resolver<Maybe<ResolversTypes['Board']>, ParentType, ContextType, RequireFields<QueryBoardArgs, 'boardId' | 'provider'>>;
  boards?: Resolver<ResolversTypes['BoardPage'], ParentType, ContextType, RequireFields<QueryBoardsArgs, 'limit' | 'offset'>>;
  health?: Resolver<ResolversTypes['Health'], ParentType, ContextType>;
  jobs?: Resolver<ResolversTypes['JobPage'], ParentType, ContextType, RequireFields<QueryJobsArgs, 'limit' | 'offset'>>;
  searchJobs?: Resolver<ResolversTypes['JobSearchResult'], ParentType, ContextType, RequireFields<QuerySearchJobsArgs, 'input'>>;
  sources?: Resolver<ResolversTypes['SourceCatalogPage'], ParentType, ContextType, RequireFields<QuerySourcesArgs, 'limit' | 'offset'>>;
  syncRun?: Resolver<Maybe<ResolversTypes['SyncRun']>, ParentType, ContextType, RequireFields<QuerySyncRunArgs, 'runId'>>;
  syncRuns?: Resolver<ResolversTypes['SyncRunPage'], ParentType, ContextType, RequireFields<QuerySyncRunsArgs, 'limit' | 'offset'>>;
  webhook?: Resolver<Maybe<ResolversTypes['WebhookSubscription']>, ParentType, ContextType, RequireFields<QueryWebhookArgs, 'id'>>;
  webhookDeliveries?: Resolver<ResolversTypes['WebhookDeliveryPage'], ParentType, ContextType, RequireFields<QueryWebhookDeliveriesArgs, 'id' | 'limit' | 'offset'>>;
  webhookDeliveryAttempts?: Resolver<ResolversTypes['WebhookDeliveryAttemptPage'], ParentType, ContextType, RequireFields<QueryWebhookDeliveryAttemptsArgs, 'deliveryId' | 'limit' | 'offset' | 'subscriptionId'>>;
  webhooks?: Resolver<ResolversTypes['WebhookSubscriptionPage'], ParentType, ContextType, RequireFields<QueryWebhooksArgs, 'limit' | 'offset'>>;
};

export type SearchPageInfoResolvers<ContextType = any, ParentType extends ResolversParentTypes['SearchPageInfo'] = ResolversParentTypes['SearchPageInfo']> = {
  hasMore?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
  limit?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  nextCursor?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
};

export type SourceCatalogPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['SourceCatalogPage'] = ResolversParentTypes['SourceCatalogPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['AtsSource']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type SyncBoardResultResolvers<ContextType = any, ParentType extends ResolversParentTypes['SyncBoardResult'] = ResolversParentTypes['SyncBoardResult']> = {
  boardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  failure?: Resolver<Maybe<ResolversTypes['SyncFailure']>, ParentType, ContextType>;
  provider?: Resolver<ResolversTypes['ATSProvider'], ParentType, ContextType>;
  run?: Resolver<Maybe<ResolversTypes['SyncRun']>, ParentType, ContextType>;
  status?: Resolver<ResolversTypes['SyncBoardStatus'], ParentType, ContextType>;
  warning?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
};

export type SyncFailureResolvers<ContextType = any, ParentType extends ResolversParentTypes['SyncFailure'] = ResolversParentTypes['SyncFailure']> = {
  code?: Resolver<ResolversTypes['SyncFailureCode'], ParentType, ContextType>;
  message?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  retryable?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
};

export type SyncRunResolvers<ContextType = any, ParentType extends ResolversParentTypes['SyncRun'] = ResolversParentTypes['SyncRun']> = {
  boardId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  completedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  failure?: Resolver<Maybe<ResolversTypes['SyncFailure']>, ParentType, ContextType>;
  id?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  jobsFetched?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  nextCursor?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  pagesFetched?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  provider?: Resolver<ResolversTypes['ATSProvider'], ParentType, ContextType>;
  startedAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  status?: Resolver<ResolversTypes['SyncRunStatus'], ParentType, ContextType>;
  uniqueJobsFetched?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  updatedAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export type SyncRunPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['SyncRunPage'] = ResolversParentTypes['SyncRunPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['SyncRun']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type WebhookDeliveryResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookDelivery'] = ResolversParentTypes['WebhookDelivery']> = {
  attempts?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  createdAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  deliveredAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  eventId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  id?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  lastError?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  nextAttemptAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  status?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  subscriptionId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export type WebhookDeliveryAttemptResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookDeliveryAttempt'] = ResolversParentTypes['WebhookDeliveryAttempt']> = {
  attemptNumber?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  completedAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  deliveryId?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  error?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  httpStatus?: Resolver<Maybe<ResolversTypes['Int']>, ParentType, ContextType>;
  id?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  startedAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  status?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export type WebhookDeliveryAttemptPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookDeliveryAttemptPage'] = ResolversParentTypes['WebhookDeliveryAttemptPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['WebhookDeliveryAttempt']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type WebhookDeliveryPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookDeliveryPage'] = ResolversParentTypes['WebhookDeliveryPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['WebhookDelivery']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type WebhookSubscriptionResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookSubscription'] = ResolversParentTypes['WebhookSubscription']> = {
  consecutiveFailures?: Resolver<ResolversTypes['Int'], ParentType, ContextType>;
  createdAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  description?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  disabledReason?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  enabled?: Resolver<ResolversTypes['Boolean'], ParentType, ContextType>;
  eventTypes?: Resolver<ReadonlyArray<ResolversTypes['RelayEventType']>, ParentType, ContextType>;
  id?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  lastFailureAt?: Resolver<Maybe<ResolversTypes['String']>, ParentType, ContextType>;
  updatedAt?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
  url?: Resolver<ResolversTypes['String'], ParentType, ContextType>;
};

export type WebhookSubscriptionPageResolvers<ContextType = any, ParentType extends ResolversParentTypes['WebhookSubscriptionPage'] = ResolversParentTypes['WebhookSubscriptionPage']> = {
  data?: Resolver<ReadonlyArray<ResolversTypes['WebhookSubscription']>, ParentType, ContextType>;
  page?: Resolver<ResolversTypes['PageInfo'], ParentType, ContextType>;
};

export type Resolvers<ContextType = any> = {
  AtsSource?: AtsSourceResolvers<ContextType>;
  Board?: BoardResolvers<ContextType>;
  BoardPage?: BoardPageResolvers<ContextType>;
  CatalogCompany?: CatalogCompanyResolvers<ContextType>;
  Compensation?: CompensationResolvers<ContextType>;
  CreatedWebhookSubscription?: CreatedWebhookSubscriptionResolvers<ContextType>;
  ExternalReference?: ExternalReferenceResolvers<ContextType>;
  Health?: HealthResolvers<ContextType>;
  JSON?: GraphQLScalarType;
  Job?: JobResolvers<ContextType>;
  JobLocation?: JobLocationResolvers<ContextType>;
  JobPage?: JobPageResolvers<ContextType>;
  JobSearchResult?: JobSearchResultResolvers<ContextType>;
  Mutation?: MutationResolvers<ContextType>;
  PageInfo?: PageInfoResolvers<ContextType>;
  Query?: QueryResolvers<ContextType>;
  SearchPageInfo?: SearchPageInfoResolvers<ContextType>;
  SourceCatalogPage?: SourceCatalogPageResolvers<ContextType>;
  SyncBoardResult?: SyncBoardResultResolvers<ContextType>;
  SyncFailure?: SyncFailureResolvers<ContextType>;
  SyncRun?: SyncRunResolvers<ContextType>;
  SyncRunPage?: SyncRunPageResolvers<ContextType>;
  WebhookDelivery?: WebhookDeliveryResolvers<ContextType>;
  WebhookDeliveryAttempt?: WebhookDeliveryAttemptResolvers<ContextType>;
  WebhookDeliveryAttemptPage?: WebhookDeliveryAttemptPageResolvers<ContextType>;
  WebhookDeliveryPage?: WebhookDeliveryPageResolvers<ContextType>;
  WebhookSubscription?: WebhookSubscriptionResolvers<ContextType>;
  WebhookSubscriptionPage?: WebhookSubscriptionPageResolvers<ContextType>;
};

