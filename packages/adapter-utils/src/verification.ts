import { AdapterError } from '@relay/adapter-sdk';
import type { BoardInput } from '@relay/adapter-sdk';
import type { ATSProvider, JobDraft } from '@relay/domain';

export async function verifyUsingFirstPage(
  provider: ATSProvider,
  board: BoardInput,
  fetchFirstPage: () => Promise<readonly JobDraft[]>,
) {
  return verifyUsingCount(provider, board, async () => (await fetchFirstPage()).length);
}

export async function verifyUsingCount(
  provider: ATSProvider,
  board: BoardInput,
  fetchCount: () => Promise<number | undefined>,
) {
  try {
    const jobCount = await fetchCount();

    return createVerification(provider, board.boardId, 'verified', jobCount);
  } catch (error) {
    if (error instanceof AdapterError && error.code === 'BOARD_NOT_FOUND') {
      return createVerification(provider, board.boardId, 'not-found');
    }

    if (error instanceof AdapterError && error.code === 'AUTH_REQUIRED') {
      return createVerification(provider, board.boardId, 'authentication-required');
    }

    if (error instanceof AdapterError && error.code === 'UNSUPPORTED_OPERATION') {
      return createVerification(provider, board.boardId, 'unsupported');
    }

    throw error;
  }
}

export function createTenantUrl(
  provider: ATSProvider,
  boardId: string,
  domain: string,
  path: string,
): URL {
  if (boardId.includes('.')) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Board identifier must be a single provider tenant label',
    );
  }

  try {
    const hostname = `${boardId}.${domain}`;
    const url = new URL(`https://${hostname}${path}`);

    if (url.hostname !== hostname || url.username.length > 0 || url.password.length > 0) {
      throw new Error('Provider tenant URL escaped its expected hostname');
    }

    return url;
  } catch (cause) {
    throw new AdapterError(
      provider,
      'fetch-jobs',
      'INVALID_RESPONSE',
      'Board identifier cannot be used as a provider tenant hostname',
      { cause },
    );
  }
}

export function createVerification(
  provider: ATSProvider,
  boardId: string,
  status: 'verified' | 'not-found' | 'authentication-required' | 'unsupported' | 'unavailable',
  jobCount?: number,
) {
  const result: {
    provider: ATSProvider;
    boardId: string;
    status: 'verified' | 'not-found' | 'authentication-required' | 'unsupported' | 'unavailable';
    checkedAt: string;
    jobCount?: number;
  } = {
    provider,
    boardId,
    status,
    checkedAt: new Date().toISOString(),
  };

  if (jobCount !== undefined) {
    result.jobCount = jobCount;
  }

  return result;
}
