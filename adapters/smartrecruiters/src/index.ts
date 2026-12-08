import * as z from 'zod';
import { mapWithConcurrency } from '@relay/async';

import { AdapterError, BoardConfigSchema, BoardInputSchema } from '@relay/adapter-sdk';
import type {
  ATSAdapter,
  AdapterCapabilities,
  AdapterExecutionContext,
  AdapterPage,
  BoardConfig,
  BoardInput,
  BoardVerification,
} from '@relay/adapter-sdk';
import type { HttpClient } from '@relay/transport';
import type { JobDraft, JobLocation } from '@relay/domain';
import {
  createAdapterPage,
  createJobDraft,
  createLocation,
  dateToIso,
  getHttpClient,
  normalizeEmploymentType,
  normalizeWorkplaceType,
  optionalString,
  requestJson,
  verifyUsingCount,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const SmartRecruitersLocationSchema = z
  .object({
    fullLocation: z.string().nullish(),
    country: z.string().nullish(),
    region: z.string().nullish(),
    city: z.string().nullish(),
    remote: z.boolean().nullish(),
  })
  .nullish();

const SmartRecruitersEmploymentSchema = z.object({ label: z.string().nullish() }).nullish();

const SmartRecruitersSectionSchema = z
  .object({
    title: z.string().nullish(),
    text: z.string().nullish(),
  })
  .nullish();

const SmartRecruitersPostingSchema = z.object({
  id: z.string(),
  name: z.string(),
  releasedDate: z.string().nullish(),
  location: SmartRecruitersLocationSchema,
  department: SmartRecruitersEmploymentSchema,
  typeOfEmployment: SmartRecruitersEmploymentSchema,
});

const SmartRecruitersDetailSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  releasedDate: z.string().nullish(),
  postingUrl: z.string().nullish(),
  applyUrl: z.string().nullish(),
  location: SmartRecruitersLocationSchema,
  department: SmartRecruitersEmploymentSchema,
  typeOfEmployment: SmartRecruitersEmploymentSchema,
  jobAd: z
    .object({
      sections: z
        .object({
          companyDescription: SmartRecruitersSectionSchema,
          jobDescription: SmartRecruitersSectionSchema,
          qualifications: SmartRecruitersSectionSchema,
          additionalInformation: SmartRecruitersSectionSchema,
        })
        .nullish(),
      videos: z
        .object({
          title: z.string().nullish(),
          urls: z.array(z.string()).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const SmartRecruitersResponseSchema = z.object({
  limit: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
  totalFound: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  content: z.array(SmartRecruitersPostingSchema),
});

type SmartRecruitersPosting = z.infer<typeof SmartRecruitersPostingSchema>;
type SmartRecruitersDetail = z.infer<typeof SmartRecruitersDetailSchema>;

export type SmartRecruitersAdapterOptions = AdapterDependencies;

const DETAIL_CONCURRENCY = 4;

export class SmartRecruitersAdapter implements ATSAdapter {
  readonly provider = 'smartrecruiters' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'offset',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: SmartRecruitersAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
  }

  async verifyBoard(
    board: BoardInput,
    context: AdapterExecutionContext,
  ): Promise<BoardVerification> {
    const parsedBoard = BoardInputSchema.parse(board);

    return verifyUsingCount(this.provider, parsedBoard, async () => {
      const response = await requestJson<z.infer<typeof SmartRecruitersResponseSchema>>(
        this.provider,
        'verify-board',
        this.httpClient,
        { url: this.createListUrl(parsedBoard, 0) },
        SmartRecruitersResponseSchema,
        context,
      );

      if (
        (response.offset !== undefined && response.offset !== null && response.offset !== 0) ||
        response.content.length > 100 ||
        (response.limit !== undefined &&
          response.limit !== null &&
          response.content.length > response.limit) ||
        response.totalFound < response.content.length ||
        (response.content.length === 0 && response.totalFound > 0)
      ) {
        throw new AdapterError(
          this.provider,
          'verify-board',
          'INVALID_RESPONSE',
          'SmartRecruiters returned an inconsistent first-page total',
        );
      }

      return response.totalFound;
    });
  }

  async fetchJobs(
    board: BoardConfig,
    cursor: string | undefined,
    context: AdapterExecutionContext,
  ): Promise<AdapterPage> {
    const parsedBoard = BoardConfigSchema.parse(board);

    if (parsedBoard.provider !== this.provider) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        'Provider mismatch',
      );
    }

    const offset = parseOffset(cursor);
    const url = this.createListUrl(parsedBoard, offset);

    const response = await requestJson<z.infer<typeof SmartRecruitersResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      SmartRecruitersResponseSchema,
      context,
    );

    if (response.offset !== undefined && response.offset !== null && response.offset !== offset) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'SmartRecruiters response offset does not match the requested offset',
      );
    }

    if (
      response.content.length > 100 ||
      (response.limit !== undefined &&
        response.limit !== null &&
        response.content.length > response.limit) ||
      response.totalFound < offset + response.content.length ||
      (response.content.length === 0 && offset < response.totalFound)
    ) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'SmartRecruiters returned an inconsistent pagination page',
      );
    }

    const jobs = await mapWithConcurrency(
      response.content,
      DETAIL_CONCURRENCY,
      async (posting, _index, signal) => {
        const detail = await this.fetchPostingDetail(parsedBoard, posting, {
          ...context,
          signal,
        });

        return this.normalizeJob(parsedBoard, posting, detail);
      },
      { signal: context.signal },
    );

    const nextOffset = offset + response.content.length;

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs,
      ...(nextOffset < response.totalFound && response.content.length > 0
        ? { nextCursor: String(nextOffset) }
        : {}),
    });
  }

  private createListUrl(board: Pick<BoardConfig, 'boardId'>, offset: number): URL {
    const url = new URL(
      `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(board.boardId)}/postings`,
    );

    url.searchParams.set('limit', '100');
    url.searchParams.set('offset', String(offset));

    return url;
  }

  private async fetchPostingDetail(
    board: BoardConfig,
    posting: SmartRecruitersPosting,
    context: AdapterExecutionContext,
  ): Promise<SmartRecruitersDetail> {
    const url = new URL(
      `/v1/companies/${encodeURIComponent(board.boardId)}/postings/${encodeURIComponent(posting.id)}`,
      'https://api.smartrecruiters.com',
    );

    const detail = await requestJson<z.infer<typeof SmartRecruitersDetailSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      SmartRecruitersDetailSchema,
      context,
    );

    if (detail.id !== posting.id) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'SmartRecruiters detail ID does not match the requested posting',
      );
    }

    return detail;
  }

  private normalizeJob(
    board: BoardConfig,
    posting: SmartRecruitersPosting,
    detail: SmartRecruitersDetail,
  ): JobDraft {
    const canonicalUrl =
      optionalString(detail.postingUrl) ?? this.createPublicJobUrl(board, posting.id);
    const applicationUrl = optionalString(detail.applyUrl) ?? canonicalUrl;
    const sourceLocation = {
      fullLocation:
        optionalString(detail.location?.fullLocation) ??
        optionalString(posting.location?.fullLocation),
      city: optionalString(detail.location?.city) ?? optionalString(posting.location?.city),
      region: optionalString(detail.location?.region) ?? optionalString(posting.location?.region),
      country:
        optionalString(detail.location?.country) ?? optionalString(posting.location?.country),
      remote:
        typeof detail.location?.remote === 'boolean'
          ? detail.location.remote
          : posting.location?.remote,
    };
    const workplaceType = normalizeWorkplaceType(undefined, {
      ...(typeof sourceLocation.remote === 'boolean' ? { remote: sourceLocation.remote } : {}),
    });
    const location = createLocation(sourceLocation.fullLocation, workplaceType, {
      ...(sourceLocation.city !== undefined ? { city: sourceLocation.city } : {}),
      ...(sourceLocation.region !== undefined ? { region: sourceLocation.region } : {}),
      ...(sourceLocation.country !== undefined ? { countryCode: sourceLocation.country } : {}),
    });
    const locations: JobLocation[] = [];

    if (location !== undefined) {
      locations.push(location);
    }

    const sections = detail.jobAd?.sections;
    const description = optionalString(
      [
        sections?.companyDescription?.text,
        sections?.jobDescription?.text,
        sections?.qualifications?.text,
        sections?.additionalInformation?.text,
      ]
        .filter((section) => section !== null && section !== undefined)
        .join('\n\n'),
    );

    return createJobDraft(this.provider, board.boardId, {
      externalId: posting.id,
      canonicalUrl,
      applicationUrl,
      title: optionalString(detail.name) ?? posting.name,
      description,
      department:
        optionalString(detail.department?.label) ?? optionalString(posting.department?.label),
      employmentType: normalizeEmploymentType(
        optionalString(detail.typeOfEmployment?.label) ??
          optionalString(posting.typeOfEmployment?.label),
      ),
      locations,
      publishedAt: dateToIso(detail.releasedDate) ?? dateToIso(posting.releasedDate),
    });
  }

  private createPublicJobUrl(board: BoardConfig, postingId: string): string {
    return new URL(
      `/${encodeURIComponent(board.boardId)}/${encodeURIComponent(postingId)}`,
      'https://jobs.smartrecruiters.com',
    ).toString();
  }
}

const SmartRecruitersOffsetCursorSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/u, 'SmartRecruiters cursor is invalid')
  .transform(Number)
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

function parseOffset(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }

  const parsed = SmartRecruitersOffsetCursorSchema.safeParse(cursor);

  if (!parsed.success) {
    throw new AdapterError(
      'smartrecruiters',
      'fetch-jobs',
      'INVALID_RESPONSE',
      'SmartRecruiters cursor is invalid',
    );
  }

  return parsed.data;
}

export function createSmartRecruitersAdapter(
  options: SmartRecruitersAdapterOptions = {},
): SmartRecruitersAdapter {
  return new SmartRecruitersAdapter(options);
}
