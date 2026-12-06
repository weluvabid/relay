import * as z from 'zod';

export const ATS_PROVIDERS = [
  'ashby',
  'greenhouse',
  'lever',
  'workday',
  'smartrecruiters',
  'workable',
  'recruitee',
  'teamtailor',
  'pinpoint',
] as const;

export const ATSProviderSchema = z.enum(ATS_PROVIDERS);

export type ATSProvider = z.infer<typeof ATSProviderSchema>;

export function isATSProvider(value: unknown): value is ATSProvider {
  return ATSProviderSchema.safeParse(value).success;
}
