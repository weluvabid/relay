import type { HttpClient } from '@relay/transport';

export interface AdapterDependencies {
  readonly httpClient?: HttpClient;
}
