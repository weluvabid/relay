import { HttpClient } from '@relay/transport';

import type { AdapterDependencies } from './types.ts';

export function getHttpClient(dependencies: AdapterDependencies = {}): HttpClient {
  return dependencies.httpClient ?? new HttpClient();
}
