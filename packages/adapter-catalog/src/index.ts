import type { ATSAdapter } from '@relay/adapter-sdk';
import { createAshbyAdapter } from '@relay/adapter-ashby';
import { createGreenhouseAdapter } from '@relay/adapter-greenhouse';
import { createLeverAdapter } from '@relay/adapter-lever';
import { createPinpointAdapter } from '@relay/adapter-pinpoint';
import { createRecruiteeAdapter } from '@relay/adapter-recruitee';
import { createSmartRecruitersAdapter } from '@relay/adapter-smartrecruiters';
import { createTeamtailorAdapter } from '@relay/adapter-teamtailor';
import { createWorkableAdapter } from '@relay/adapter-workable';
import { createWorkdayAdapter } from '@relay/adapter-workday';
import { parseAdapterEnvironment } from '@relay/adapter-utils';

export function createDefaultAdapters(
  environment: Record<string, string | undefined> = process.env,
): readonly ATSAdapter[] {
  const configured = parseAdapterEnvironment(environment);

  return [
    createAshbyAdapter(),
    createGreenhouseAdapter(),
    createLeverAdapter(),
    createWorkdayAdapter(),
    createSmartRecruitersAdapter(),
    createWorkableAdapter(),
    createRecruiteeAdapter(
      configured.RECRUITEE_CAREERS_SITE_TOKEN === undefined
        ? {}
        : { careersSiteToken: configured.RECRUITEE_CAREERS_SITE_TOKEN },
    ),
    createTeamtailorAdapter({
      ...(configured.TEAMTAILOR_API_TOKEN === undefined
        ? {}
        : { apiToken: configured.TEAMTAILOR_API_TOKEN }),
      region: configured.TEAMTAILOR_REGION,
    }),
    createPinpointAdapter(),
  ];
}
