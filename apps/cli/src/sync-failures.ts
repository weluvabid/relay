import type { SyncBoardResult } from '@relay/ingestion';

export type SyncFailureCategory =
  | 'board_unavailable'
  | 'authentication'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'data_quality'
  | 'pagination_limit'
  | 'empty_sync_guard'
  | 'already_running'
  | 'configuration'
  | 'cancelled'
  | 'unexpected';

export interface ClassifiedSyncFailure {
  readonly category: SyncFailureCategory;
  readonly label: string;
  readonly guidance: string;
  readonly result: SyncBoardResult;
  readonly message: string;
  readonly retryable: boolean;
}

const CATEGORY_DETAILS: Record<
  SyncFailureCategory,
  { readonly label: string; readonly guidance: string }
> = {
  board_unavailable: {
    label: 'Board missing or unavailable',
    guidance:
      'Reverify the board. If it remains missing, review its URL or remove it from the workspace.',
  },
  authentication: {
    label: 'Authentication required',
    guidance: 'Check provider credentials and board access, then retry.',
  },
  rate_limited: {
    label: 'Provider rate limited',
    guidance: 'Retry later; reduce per-provider concurrency if this happens repeatedly.',
  },
  upstream_unavailable: {
    label: 'Provider or network unavailable',
    guidance:
      'Retry after the provider recovers. Inspect timeout and availability patterns if persistent.',
  },
  data_quality: {
    label: 'Invalid provider data / normalization',
    guidance: [
      'Inspect the source record and adapter mapping.',
      'Do not discard or weaken canonical validation blindly.',
    ].join(' '),
  },
  pagination_limit: {
    label: 'Pagination limit reached',
    guidance: 'Review the board size and configured page ceiling before increasing the limit.',
  },
  empty_sync_guard: {
    label: 'Empty-sync safety guard',
    guidance: [
      'Existing jobs were protected from deactivation.',
      'Verify whether the provider returned a genuinely empty board.',
    ].join(' '),
  },
  already_running: {
    label: 'Sync already running',
    guidance: 'Inspect the active sync run before retrying this board.',
  },
  configuration: {
    label: 'Unsupported operation or policy',
    guidance: 'Check board verification status and provider support before retrying.',
  },
  cancelled: {
    label: 'Cancelled',
    guidance: 'Resume the sync when ready.',
  },
  unexpected: {
    label: 'Unexpected failure',
    guidance: 'Inspect the full diagnostic details before retrying or changing provider behaviour.',
  },
};

export function classifySyncFailure(result: SyncBoardResult): ClassifiedSyncFailure {
  const failure = result.failure;
  const message = failure?.message ?? result.warning ?? result.status;
  const normalizedMessage = message.toLowerCase();
  let category: SyncFailureCategory;

  // Older adapter failures may carry the HTTP status only in the message.
  if (/\bhttp\s*404\b|\bstatus(?:\s+code)?\s*[:=]?\s*404\b/u.test(normalizedMessage)) {
    category = 'board_unavailable';
  } else {
    switch (failure?.code) {
      case 'BOARD_NOT_FOUND':
        category = 'board_unavailable';
        break;
      case 'AUTH_REQUIRED':
        category = 'authentication';
        break;
      case 'RATE_LIMITED':
        category = 'rate_limited';
        break;
      case 'UPSTREAM_TIMEOUT':
      case 'UPSTREAM_UNAVAILABLE':
        category = 'upstream_unavailable';
        break;
      case 'INVALID_PAGE':
      case 'INVALID_RESPONSE':
        category = 'data_quality';
        break;
      case 'PAGE_LIMIT_EXCEEDED':
        category = 'pagination_limit';
        break;
      case 'EMPTY_SYNC_RESULT':
        category = 'empty_sync_guard';
        break;
      case 'SYNC_ALREADY_RUNNING':
        category = 'already_running';
        break;
      case 'SYNC_NOT_ALLOWED':
      case 'UNSUPPORTED_OPERATION':
        category = 'configuration';
        break;
      case 'ABORTED':
        category = 'cancelled';
        break;
      case 'UNEXPECTED':
      case undefined:
      default:
        category = 'unexpected';
        break;
    }
  }

  const details = CATEGORY_DETAILS[category];

  return {
    category,
    label: details.label,
    guidance: details.guidance,
    result,
    message,
    retryable: failure?.retryable ?? false,
  };
}

interface SyncFailureCategorySummary {
  readonly category: SyncFailureCategory;
  readonly label: string;
  readonly count: number;
}

export function summarizeSyncFailures(
  failures: readonly ClassifiedSyncFailure[],
): readonly SyncFailureCategorySummary[] {
  const counts = new Map<SyncFailureCategory, number>();

  for (const failure of failures) {
    counts.set(failure.category, (counts.get(failure.category) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([category, count]) => ({ category, label: CATEGORY_DETAILS[category].label, count }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));
}
