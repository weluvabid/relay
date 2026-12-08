import * as z from 'zod';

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
import type { JobDraft } from '@relay/domain';
import {
  createAdapterPage,
  createJobDraft,
  createTenantUrl,
  createLocation,
  getHttpClient,
  normalizeCompensation,
  normalizeEmploymentType,
  optionalString,
  normalizeWorkplaceType,
  requestJson,
  verifyUsingFirstPage,
} from '@relay/adapter-utils';
import type { AdapterDependencies } from '@relay/adapter-utils';

const PinpointPostingSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string(),
  url: z.string().nullish(),
  path: z.string().nullish(),
  description: z.string().nullish(),
  key_responsibilities: z.string().nullish(),
  skills_knowledge_expertise: z.string().nullish(),
  benefits: z.string().nullish(),
  employment_type: z.string().nullish(),
  employment_type_text: z.string().nullish(),
  workplace_type: z.string().nullish(),
  workplace_type_text: z.string().nullish(),
  compensation_visible: z.boolean().nullish(),
  compensation_minimum: z.number().nullish(),
  compensation_maximum: z.number().nullish(),
  compensation_currency: z.string().nullish(),
  compensation_frequency: z.string().nullish(),
  department: z.object({ id: z.string().optional(), name: z.string().nullish() }).nullish(),
  division: z.object({ id: z.string().optional(), name: z.string().nullish() }).nullish(),
  job: z
    .object({
      department: z.object({ id: z.string().optional(), name: z.string().nullish() }).nullish(),
      division: z.object({ id: z.string().optional(), name: z.string().nullish() }).nullish(),
    })
    .nullish(),
  location: z
    .object({
      id: z.string().optional(),
      name: z.string().nullish(),
      city: z.string().nullish(),
      province: z.string().nullish(),
      country_code: z.string().nullish(),
      countryCode: z.string().nullish(),
      country: z.string().nullish(),
    })
    .nullish(),
});

const PinpointResponseSchema = z.object({
  data: z.array(PinpointPostingSchema),
});

type PinpointPosting = z.infer<typeof PinpointPostingSchema>;

export type PinpointAdapterOptions = AdapterDependencies;

export class PinpointAdapter implements ATSAdapter {
  readonly provider = 'pinpoint' as const;
  readonly capabilities: AdapterCapabilities = {
    access: 'public',
    pagination: 'none',
    supportsBoardVerification: true,
  };

  private readonly httpClient: HttpClient;

  constructor(options: PinpointAdapterOptions = {}) {
    this.httpClient = getHttpClient(options);
  }

  async verifyBoard(
    board: BoardInput,
    context: AdapterExecutionContext,
  ): Promise<BoardVerification> {
    const parsedBoard = BoardInputSchema.parse(board);

    return verifyUsingFirstPage(this.provider, parsedBoard, async () => {
      const page = await this.fetchJobs(
        { ...parsedBoard, provider: this.provider },
        undefined,
        context,
      );

      return page.jobs;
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

    if (cursor !== undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'UNSUPPORTED_OPERATION',
        'Pinpoint postings.json returns all public job postings in one response',
      );
    }

    const url = createTenantUrl(
      this.provider,
      parsedBoard.boardId,
      'pinpointhq.com',
      '/postings.json',
    );
    const response = await requestJson<z.infer<typeof PinpointResponseSchema>>(
      this.provider,
      'fetch-jobs',
      this.httpClient,
      { url },
      PinpointResponseSchema,
      context,
    );

    return createAdapterPage(this.provider, parsedBoard, cursor, {
      jobs: response.data.map((posting) => this.normalizeJob(parsedBoard, posting)),
    });
  }

  private normalizeJob(board: BoardConfig, posting: PinpointPosting): JobDraft {
    const postingPath = optionalString(posting.path);
    const boardOrigin = `https://${board.boardId}.pinpointhq.com`;
    const fallbackUrl = postingPath === undefined ? undefined : new URL(postingPath, boardOrigin);
    const canonicalUrl =
      optionalString(posting.url) ??
      (fallbackUrl?.origin === boardOrigin ? fallbackUrl.toString() : undefined);

    if (canonicalUrl === undefined) {
      throw new AdapterError(
        this.provider,
        'fetch-jobs',
        'INVALID_RESPONSE',
        'Pinpoint posting is missing url and path',
      );
    }

    const workplaceType = normalizeWorkplaceType(
      posting.workplace_type ?? posting.workplace_type_text,
    );
    const compensation = posting.compensation_visible
      ? normalizeCompensation({
          minAmount: posting.compensation_minimum,
          maxAmount: posting.compensation_maximum,
          currency: posting.compensation_currency,
          interval: posting.compensation_frequency,
        })
      : undefined;
    const countryCode =
      optionalString(posting.location?.country_code) ??
      optionalString(posting.location?.countryCode) ??
      optionalString(posting.location?.country);
    const location = createLocation(posting.location?.name, workplaceType, {
      ...(posting.location?.city !== undefined ? { city: posting.location.city } : {}),
      ...(posting.location?.province !== undefined ? { region: posting.location.province } : {}),
      ...(countryCode !== undefined ? { countryCode } : {}),
    });

    return createJobDraft(this.provider, board.boardId, {
      externalId: String(posting.id),
      canonicalUrl,
      applicationUrl: canonicalUrl,
      title: posting.title,
      description: optionalString(
        [
          posting.description,
          posting.key_responsibilities,
          posting.skills_knowledge_expertise,
          posting.benefits,
        ]
          .filter((section) => section !== null && section !== undefined)
          .join('\n\n'),
      ),
      department: optionalString(posting.department?.name ?? posting.job?.department?.name),
      team: optionalString(posting.division?.name ?? posting.job?.division?.name),
      employmentType: normalizeEmploymentType(
        posting.employment_type ?? posting.employment_type_text,
      ),
      locations: location === undefined ? [] : [location],
      compensation,
    });
  }
}

export function createPinpointAdapter(options: PinpointAdapterOptions = {}): PinpointAdapter {
  return new PinpointAdapter(options);
}
