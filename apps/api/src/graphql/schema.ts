import { DEFAULT_PAGE_SIZE } from '../shared/pagination.ts';

export const typeDefs = /* GraphQL */ `
  scalar JSON

  enum ATSProvider {
    ashby
    greenhouse
    lever
    workday
    smartrecruiters
    workable
    recruitee
    teamtailor
    pinpoint
  }

  enum BoardStatus {
    candidate
    verified
    inactive
    quarantined
  }

  enum SourceCatalogStatus {
    candidate
    needs_review
    verified
    rejected
  }

  enum DiscoverySource {
    manual
    seed
    crawl
    import
  }

  enum SyncBoardStatus {
    succeeded
    failed
    cancelled
  }

  enum SyncRunStatus {
    running
    succeeded
    failed
    cancelled
  }

  enum SyncFailureCode {
    ABORTED
    AUTH_REQUIRED
    BOARD_NOT_FOUND
    INVALID_PAGE
    INVALID_RESPONSE
    EMPTY_SYNC_RESULT
    PAGE_LIMIT_EXCEEDED
    RATE_LIMITED
    SYNC_ALREADY_RUNNING
    SYNC_NOT_ALLOWED
    UNEXPECTED
    UNSUPPORTED_OPERATION
    UPSTREAM_TIMEOUT
    UPSTREAM_UNAVAILABLE
  }

  enum EmploymentType {
    FULL_TIME
    PART_TIME
    CONTRACT
    TEMPORARY
    INTERNSHIP
    OTHER
    UNKNOWN
  }

  enum WorkplaceType {
    REMOTE
    HYBRID
    ONSITE
    UNSPECIFIED
  }

  enum CompensationInterval {
    HOUR
    DAY
    WEEK
    BIWEEK
    SEMIMONTH
    MONTH
    YEAR
    UNKNOWN
  }

  type Health {
    status: String!
  }

  type Board {
    provider: ATSProvider!
    boardId: String!
    providerBoardId: String!
    careerSiteUrl: String
    companyName: String
    companyWebsite: String
    source: DiscoverySource!
    sourceUrls: [String!]!
    status: BoardStatus!
    createdAt: String!
    updatedAt: String!
    lastCheckedAt: String
    lastVerifiedAt: String
    lastSuccessfulSyncAt: String
    lastVerificationStatus: String
    lastFailureMessage: String
    verificationFailures: Int!
    consecutiveNotFound: Int!
    jobCount: Int
  }

  type PageInfo {
    limit: Int!
    offset: Int!
    hasMore: Boolean!
  }

  type BoardPage {
    data: [Board!]!
    page: PageInfo!
  }

  type CatalogCompany {
    id: String!
    canonicalDomain: String!
    displayName: String!
    aliases: [String!]!
  }

  type AtsSource {
    schemaVersion: Int!
    sourceKey: String!
    provider: ATSProvider!
    boardId: String!
    providerBoardId: String!
    careerSiteUrl: String
    status: SourceCatalogStatus!
    source: DiscoverySource!
    sourceUrls: [String!]!
    discoveredAt: String!
    lastVerifiedAt: String
    company: CatalogCompany
    provenance: JSON!
  }

  type SourceCatalogPage {
    data: [AtsSource!]!
    page: PageInfo!
  }

  type JobLocation {
    name: String
    city: String
    region: String
    countryCode: String
    workplaceType: WorkplaceType!
  }

  type Compensation {
    currency: String!
    minAmount: Float
    maxAmount: Float
    interval: CompensationInterval!
  }

  type ExternalReference {
    provider: ATSProvider!
    boardId: String!
    externalId: String!
    canonicalUrl: String!
  }

  type Job {
    source: ExternalReference!
    title: String!
    description: String
    department: String
    team: String
    employmentType: EmploymentType!
    locations: [JobLocation!]!
    compensation: Compensation
    publishedAt: String
    updatedAt: String
    applicationUrl: String!
  }

  type JobPage {
    data: [Job!]!
    page: PageInfo!
  }

  type SearchPageInfo {
    limit: Int!
    hasMore: Boolean!
    nextCursor: String
  }

  type JobSearchResult {
    data: [Job!]!
    page: SearchPageInfo!
  }

  input JobSearchInput {
    query: String!
    provider: ATSProvider
    boardId: String
    employmentTypes: [EmploymentType!]
    countryCodes: [String!]
    workplaceTypes: [WorkplaceType!]
    publishedAfter: String
    publishedBefore: String
    limit: Int = ${DEFAULT_PAGE_SIZE}
    cursor: String
  }

  type SyncFailure {
    code: SyncFailureCode!
    message: String!
    retryable: Boolean!
  }

  type SyncRun {
    id: String!
    provider: ATSProvider!
    boardId: String!
    status: SyncRunStatus!
    startedAt: String!
    updatedAt: String!
    completedAt: String
    pagesFetched: Int!
    jobsFetched: Int!
    uniqueJobsFetched: Int!
    nextCursor: String
    failure: SyncFailure
  }

  type SyncRunPage {
    data: [SyncRun!]!
    page: PageInfo!
  }

  type SyncBoardResult {
    provider: ATSProvider!
    boardId: String!
    status: SyncBoardStatus!
    run: SyncRun
    failure: SyncFailure
    warning: String
  }

  input DiscoveryMetadataInput {
    companyName: String
    companyWebsite: String
    provenance: JSON
  }

  input DiscoveryCandidateInput {
    provider: ATSProvider!
    boardId: String!
    providerBoardId: String
    sourceUrl: String!
    careerSiteUrl: String
    companyName: String
    companyWebsite: String
    provenance: JSON
    source: DiscoverySource!
    discoveredAt: String!
  }

  enum RelayEventType {
    JOB_CREATED
    JOB_UPDATED
    BOARD_VERIFIED
    BOARD_DEACTIVATED
    SYNC_COMPLETED
    SYNC_FAILED
    SYNC_CANCELLED
  }

  type WebhookSubscription {
    id: String!
    url: String!
    description: String
    eventTypes: [RelayEventType!]!
    enabled: Boolean!
    consecutiveFailures: Int!
    lastFailureAt: String
    disabledReason: String
    createdAt: String!
    updatedAt: String!
  }

  type WebhookDelivery {
    id: String!
    eventId: String!
    subscriptionId: String!
    status: String!
    attempts: Int!
    nextAttemptAt: String
    deliveredAt: String
    lastError: String
    createdAt: String!
  }

  type WebhookDeliveryAttempt {
    id: String!
    deliveryId: String!
    attemptNumber: Int!
    status: String!
    startedAt: String!
    completedAt: String
    httpStatus: Int
    error: String
  }

  type WebhookSubscriptionPage {
    data: [WebhookSubscription!]!
    page: PageInfo!
  }

  type WebhookDeliveryPage {
    data: [WebhookDelivery!]!
    page: PageInfo!
  }

  type WebhookDeliveryAttemptPage {
    data: [WebhookDeliveryAttempt!]!
    page: PageInfo!
  }

  type CreatedWebhookSubscription {
    subscription: WebhookSubscription!
    secret: String!
  }

  input CreateWebhookInput {
    url: String!
    description: String
    eventTypes: [RelayEventType!]!
    enabled: Boolean = true
  }

  input UpdateWebhookInput {
    url: String
    description: String
    eventTypes: [RelayEventType!]
    enabled: Boolean
  }

  type Query {
    health: Health!
    board(provider: ATSProvider!, boardId: String!): Board
    boards(provider: ATSProvider, status: BoardStatus, limit: Int = ${DEFAULT_PAGE_SIZE}, offset: Int = 0): BoardPage!
    sources(provider: ATSProvider, limit: Int = ${DEFAULT_PAGE_SIZE}, offset: Int = 0): SourceCatalogPage!
    jobs(provider: ATSProvider, boardId: String, limit: Int = ${DEFAULT_PAGE_SIZE}, offset: Int = 0): JobPage!
    searchJobs(input: JobSearchInput!): JobSearchResult!
    syncRun(runId: String!): SyncRun
    syncRuns(
      provider: ATSProvider
      boardId: String
      status: SyncRunStatus
      limit: Int = ${DEFAULT_PAGE_SIZE}
      offset: Int = 0
    ): SyncRunPage!
    webhook(id: String!): WebhookSubscription
    webhooks(limit: Int = ${DEFAULT_PAGE_SIZE}, offset: Int = 0): WebhookSubscriptionPage!
    webhookDeliveries(id: String!, limit: Int = ${DEFAULT_PAGE_SIZE}, offset: Int = 0): WebhookDeliveryPage!
    webhookDeliveryAttempts(
      subscriptionId: String!
      deliveryId: String!
      limit: Int = ${DEFAULT_PAGE_SIZE}
      offset: Int = 0
    ): WebhookDeliveryAttemptPage!
  }

  type Mutation {
    discoverBoard(url: String!, metadata: DiscoveryMetadataInput): Board
    discoverBoards(urls: [String!]!, metadata: DiscoveryMetadataInput): [Board!]!
    importBoards(candidates: [DiscoveryCandidateInput!]!): [Board!]!
    verifyBoard(provider: ATSProvider!, boardId: String!): Board!
    syncBoard(provider: ATSProvider!, boardId: String!): SyncBoardResult!
    syncVerifiedBoards: [SyncBoardResult!]!
    createWebhook(input: CreateWebhookInput!): CreatedWebhookSubscription!
    updateWebhook(id: String!, input: UpdateWebhookInput!): WebhookSubscription!
    revokeWebhook(id: String!): Boolean!
  }
`;
