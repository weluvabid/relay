import * as z from 'zod';

const OptionalSecretSchema = z.preprocess(
  (value: unknown) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
  z.string().trim().min(1).optional(),
);

export const AdapterEnvironmentSchema = z.object({
  RECRUITEE_CAREERS_SITE_TOKEN: OptionalSecretSchema,
  TEAMTAILOR_API_TOKEN: OptionalSecretSchema,
  TEAMTAILOR_REGION: z.enum(['eu', 'na', 'au']).default('eu'),
});

export type AdapterEnvironment = z.infer<typeof AdapterEnvironmentSchema>;

export function parseAdapterEnvironment(
  environment: Record<string, string | undefined>,
): AdapterEnvironment {
  return AdapterEnvironmentSchema.parse(environment);
}
