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

export type ATSProvider = (typeof ATS_PROVIDERS)[number];

export function isATSProvider(value: string): value is ATSProvider {
  return (ATS_PROVIDERS as readonly string[]).includes(value);
}
