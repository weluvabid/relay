import type { ATSProvider } from './provider.ts';

export type EmploymentType =
  | 'FULL_TIME'
  | 'PART_TIME'
  | 'CONTRACT'
  | 'TEMPORARY'
  | 'INTERNSHIP'
  | 'OTHER'
  | 'UNKNOWN';

export type WorkplaceType = 'REMOTE' | 'HYBRID' | 'ONSITE' | 'UNSPECIFIED';

export type CompensationInterval = 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR' | 'UNKNOWN';

export interface ExternalReference {
  readonly provider: ATSProvider;
  readonly boardId: string;
  readonly externalId: string;
  readonly canonicalUrl: string;
}

export interface JobLocation {
  readonly name?: string;
  readonly city?: string;
  readonly region?: string;
  readonly countryCode?: string;
  readonly workplaceType: WorkplaceType;
}

export interface Compensation {
  readonly currency: string;
  readonly minAmount?: number;
  readonly maxAmount?: number;
  readonly interval: CompensationInterval;
}

export interface Job {
  readonly id: string;
  readonly source: ExternalReference;
  readonly title: string;
  readonly description?: string;
  readonly department?: string;
  readonly team?: string;
  readonly employmentType: EmploymentType;
  readonly locations: readonly JobLocation[];
  readonly compensation?: Compensation;
  readonly publishedAt?: string;
  readonly updatedAt?: string;
  readonly applicationUrl: string;
}
