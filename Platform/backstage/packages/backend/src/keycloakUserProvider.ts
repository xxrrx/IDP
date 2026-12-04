import {
  AuthService,
  coreServices,
  createBackendModule,
  LoggerService,
} from '@backstage/backend-plugin-api';
import { Entity, UserEntity } from '@backstage/catalog-model';
import {
  catalogProcessingExtensionPoint,
  catalogServiceRef,
  CatalogService,
  EntityProvider,
  EntityProviderConnection,
} from '@backstage/plugin-catalog-node';

/**
 * Mirrors enabled, email-verified members of one Keycloak group into catalog
 * User entities, so onboarding a developer needs only a Keycloak account.
 *
 * Each User carries `portal.idp/keycloak-sub`, which the sign-in resolver
 * enforces, so a recreated Keycloak account with the same email cannot take
 * over an existing catalog identity. Users defined by another catalog source
 * (for example examples/org.yaml) are left to that source.
 */
export const PROVIDER_NAME = 'portal-keycloak-users';
const SUB_ANNOTATION = 'portal.idp/keycloak-sub';
const PAGE = 100;
const MAX_PAGES = 50;

export type KeycloakUserProviderOptions = {
  baseUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
  keycloakGroup: string;
  catalogGroup: string;
  logger: LoggerService;
  fetchFn?: typeof fetch;
  /** Users owned by other catalog sources, by lower-case email and name. */
  existingUsers?: () => Promise<{ emails: Set<string>; names: Set<string> }>;
};

type KeycloakUser = {
  id?: unknown;
  username?: unknown;
  email?: unknown;
  emailVerified?: unknown;
  enabled?: unknown;
  firstName?: unknown;
  lastName?: unknown;
};

export function catalogUserName(username: string): string | undefined {
  const name = username
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 63)
    .replace(/[^a-z0-9]+$/, '');
  return name || undefined;
}

export function toUserEntities(
  users: KeycloakUser[],
  options: Pick<
    KeycloakUserProviderOptions,
    'baseUrl' | 'realm' | 'catalogGroup'
  >,
  skip: { emails: Set<string>; names: Set<string> },
): { entities: UserEntity[]; skipped: string[] } {
  const entities: UserEntity[] = [];
  const skipped: string[] = [];
  const seenNames = new Set<string>();
  const seenEmails = new Set<string>();
  for (const user of users) {
    if (
      typeof user.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(user.id) ||
      typeof user.username !== 'string' ||
      typeof user.email !== 'string' ||
      user.email.length > 254 ||
      user.enabled !== true ||
      user.emailVerified !== true
    ) {
      continue;
    }
    const email = user.email.toLowerCase();
    const name = catalogUserName(user.username);
    if (
      !name ||
      skip.emails.has(email) ||
      skip.names.has(name) ||
      seenNames.has(name) ||
      seenEmails.has(email)
    ) {
      skipped.push(user.username);
      continue;
    }
    seenNames.add(name);
    seenEmails.add(email);
    const location = `url:${options.baseUrl}/admin/realms/${options.realm}/users/${user.id}`;
    const displayName = [user.firstName, user.lastName]
      .filter(part => typeof part === 'string' && part.trim())
      .join(' ')
      .trim();
    entities.push({
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'User',
      metadata: {
        name,
        annotations: {
          'backstage.io/managed-by-location': location,
          'backstage.io/managed-by-origin-location': location,
          [SUB_ANNOTATION]: user.id,
        },
      },
      spec: {
        profile: { displayName: displayName || user.username, email },
        memberOf: [options.catalogGroup],
      },
    });
  }
  return { entities, skipped };
}

export class KeycloakUserProvider implements EntityProvider {
  private connection?: EntityProviderConnection;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: KeycloakUserProviderOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  getProviderName() {
    return PROVIDER_NAME;
  }

  async connect(connection: EntityProviderConnection) {
    this.connection = connection;
  }

  private async token(): Promise<string> {
    const { baseUrl, realm, clientId, clientSecret } = this.options;
    const response = await this.fetchFn(
      `${baseUrl}/realms/${encodeURIComponent(
        realm,
      )}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`Keycloak token request failed: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: unknown };
    if (typeof body.access_token !== 'string')
      throw new Error('Keycloak token response invalid');
    return body.access_token;
  }

  private async admin<T>(token: string, path: string): Promise<T> {
    const { baseUrl, realm } = this.options;
    const response = await this.fetchFn(
      `${baseUrl}/admin/realms/${encodeURIComponent(realm)}${path}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`Keycloak admin request failed: HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  async fetchMembers(): Promise<KeycloakUser[]> {
    const token = await this.token();
    const group = this.options.keycloakGroup;
    const groups = await this.admin<Array<{ id?: unknown; name?: unknown }>>(
      token,
      `/groups?search=${encodeURIComponent(
        group,
      )}&exact=true&briefRepresentation=true`,
    );
    const match = Array.isArray(groups)
      ? groups.find(g => g.name === group && typeof g.id === 'string')
      : undefined;
    if (!match) throw new Error(`Keycloak group ${group} not found`);
    const members: KeycloakUser[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.admin<KeycloakUser[]>(
        token,
        `/groups/${encodeURIComponent(String(match.id))}/members?first=${
          page * PAGE
        }&max=${PAGE}&briefRepresentation=false`,
      );
      if (!Array.isArray(batch))
        throw new Error('Keycloak members response invalid');
      members.push(...batch);
      if (batch.length < PAGE) return members;
    }
    throw new Error('Keycloak group has too many members to mirror');
  }

  /** One full sync. A failure leaves the previous catalog state in place. */
  async run(): Promise<void> {
    if (!this.connection) throw new Error('Provider not connected');
    const members = await this.fetchMembers();
    const skip = this.options.existingUsers
      ? await this.options.existingUsers()
      : { emails: new Set<string>(), names: new Set<string>() };
    const { entities, skipped } = toUserEntities(members, this.options, skip);
    await this.connection.applyMutation({
      type: 'full',
      entities: entities.map(entity => ({
        entity,
        locationKey: `${PROVIDER_NAME}:${this.options.realm}`,
      })),
    });
    this.options.logger.info(
      `Mirrored ${entities.length} Keycloak users into the catalog${
        skipped.length ? `; ${skipped.length} defined elsewhere or invalid` : ''
      }`,
    );
  }
}

/** Users that exist in the catalog from any source other than this provider. */
export async function usersOwnedElsewhere(
  catalog: CatalogService,
  auth: AuthService,
): Promise<{ emails: Set<string>; names: Set<string> }> {
  const { items } = await catalog.getEntities(
    {
      filter: { kind: 'User' },
      fields: ['metadata.name', 'metadata.annotations', 'spec.profile.email'],
    },
    { credentials: await auth.getOwnServiceCredentials() },
  );
  const emails = new Set<string>();
  const names = new Set<string>();
  for (const entity of items as Entity[]) {
    const location =
      entity.metadata.annotations?.['backstage.io/managed-by-location'] ?? '';
    if (location.includes('/admin/realms/')) continue;
    names.add(entity.metadata.name.toLowerCase());
    const email = (entity.spec as { profile?: { email?: unknown } } | undefined)
      ?.profile?.email;
    if (typeof email === 'string') emails.add(email.toLowerCase());
  }
  return { emails, names };
}

export default createBackendModule({
  pluginId: 'catalog',
  moduleId: 'portal-keycloak-users',
  register(reg) {
    reg.registerInit({
      deps: {
        catalogProcessing: catalogProcessingExtensionPoint,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
        catalog: catalogServiceRef,
        auth: coreServices.auth,
      },
      async init({
        catalogProcessing,
        config,
        logger,
        scheduler,
        catalog,
        auth,
      }) {
        const settings = config.getOptionalConfig(
          'catalog.providers.portalKeycloak',
        );
        const clientSecret = settings
          ?.getOptionalString('clientSecret')
          ?.trim();
        if (!settings || !clientSecret) {
          logger.info('Keycloak user mirroring disabled (no client secret)');
          return;
        }
        const provider = new KeycloakUserProvider({
          baseUrl: settings.getString('baseUrl').replace(/\/+$/, ''),
          realm: settings.getOptionalString('realm') ?? 'backstage',
          clientId: settings.getString('clientId'),
          clientSecret,
          keycloakGroup:
            settings.getOptionalString('group') ?? 'backstage-users',
          catalogGroup:
            settings.getOptionalString('catalogGroup') ?? 'backstage-users',
          logger,
          existingUsers: () => usersOwnedElsewhere(catalog, auth),
        });
        catalogProcessing.addEntityProvider(provider);
        await scheduler.scheduleTask({
          id: `${PROVIDER_NAME}:refresh`,
          frequency: {
            minutes: settings.getOptionalNumber('frequencyMinutes') ?? 1,
          },
          timeout: { minutes: 1 },
          initialDelay: { seconds: 20 },
          fn: async () => {
            try {
              await provider.run();
            } catch (error) {
              logger.warn(
                `Keycloak user mirroring failed: ${(error as Error).message}`,
              );
            }
          },
        });
      },
    });
  },
});
