import { InputError } from '@backstage/errors';

export const DNS_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const SERVICE_RUNTIMES = ['nodejs', 'python', 'java'] as const;

export type MicroserviceInput = {
  appName: string;
  description: string;
  owner: string;
  system: string;
  environment: 'development' | 'staging' | 'production';
  services: Array<{
    name: string;
    description: string;
    runtime: (typeof SERVICE_RUNTIMES)[number];
    exposure?: 'auto' | 'public' | 'internal';
  }>;
};

export type MicroserviceService = MicroserviceInput['services'][number];

/** Auto exposes only the service named `api`; explicit choices win. */
export function isPublicService(service: MicroserviceService) {
  return (
    service.exposure === 'public' ||
    (service.exposure !== 'internal' && service.name === 'api')
  );
}

/** Returns the portal origin without a trailing slash, or undefined if unusable. */
export function normalizePublicBaseUrl(value?: string) {
  const base = value?.trim().replace(/\/$/, '');
  return base && /^https?:\/\/[^/]+$/.test(base) ? base : undefined;
}

export function parseMicroserviceInput<
  T extends {
    appName: string;
    services: MicroserviceService[];
  },
>(input: T): T {
  if (!DNS_NAME_PATTERN.test(input.appName) || input.appName.length > 40) {
    throw new InputError('App name must be a lowercase DNS-compatible name');
  }
  if (!Array.isArray(input.services) || input.services.length === 0) {
    throw new InputError('At least one service is required');
  }
  const names = new Set<string>();
  for (const service of input.services) {
    if (!DNS_NAME_PATTERN.test(service.name) || service.name.length > 40) {
      throw new InputError(
        `Service name '${service.name}' must be a lowercase DNS-compatible name`,
      );
    }
    if (names.has(service.name)) {
      throw new InputError(`Service name '${service.name}' is duplicated`);
    }
    names.add(service.name);
    if (`${input.appName}-${service.name}`.length > 63) {
      throw new InputError(
        `Combined app and service name '${input.appName}-${service.name}' exceeds 63 characters`,
      );
    }
    if (!SERVICE_RUNTIMES.includes(service.runtime)) {
      throw new InputError(`Runtime '${service.runtime}' is not supported`);
    }
    if (
      service.exposure !== undefined &&
      !['auto', 'public', 'internal'].includes(service.exposure)
    ) {
      throw new InputError(`Exposure for '${service.name}' is invalid`);
    }
  }
  return input;
}

export const validateMicroserviceInput = parseMicroserviceInput;
