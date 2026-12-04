import {
  Entity,
  parseEntityRef,
  stringifyEntityRef,
  UserEntity,
} from '@backstage/catalog-model';
import { InputError } from '@backstage/errors';
import { ScmIntegrations } from '@backstage/integration';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';

export interface CatalogRegistrationClient {
  getLocationByRef(
    locationRef: string,
    options: { credentials: unknown },
  ): Promise<{ type: string; target: string } | undefined>;
  addLocation(
    location: { type: string; target: string; dryRun?: boolean },
    options: { credentials: unknown },
  ): Promise<{ entities: Entity[] }>;
}

type CatalogRegisterOptions = {
  catalog: CatalogRegistrationClient;
  integrations: ScmIntegrations;
  attempts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  centralOwner?: string;
  serviceCredentials?: () => Promise<unknown>;
};

function authorizeActor(
  user: { ref?: string; entity?: UserEntity } | undefined,
  requestedOwner: string,
) {
  const actorRef = user?.ref?.toLowerCase();
  const actorEntity = user?.entity;
  if (!actorRef || !actorEntity || actorEntity.kind.toLowerCase() !== 'user') {
    throw new InputError(
      'A catalog-resolved user is required to register the component',
    );
  }
  if (
    stringifyEntityRef(actorEntity).toLowerCase() !== actorRef ||
    /^user:[^/]+\/guest$/.test(actorRef)
  ) {
    throw new InputError('The catalog registration actor is not authorized');
  }
  let catalogOwner: string;
  try {
    catalogOwner = stringifyEntityRef(
      parseEntityRef(requestedOwner, {
        defaultKind: 'Group',
        defaultNamespace: 'default',
      }),
    ).toLowerCase();
  } catch {
    throw new InputError('Catalog owner must be a valid Group entity ref');
  }
  const memberships = [
    ...(actorEntity.relations ?? [])
      .filter(relation => relation.type === 'memberOf')
      .map(relation => relation.targetRef),
    ...(actorEntity.spec?.memberOf ?? []).map(String),
  ].map(member =>
    stringifyEntityRef(
      parseEntityRef(member, {
        defaultKind: 'Group',
        defaultNamespace: actorEntity.metadata.namespace ?? 'default',
      }),
    ).toLowerCase(),
  );
  if (
    !catalogOwner.startsWith('group:') ||
    !memberships.includes(catalogOwner)
  ) {
    throw new InputError(
      'The catalog registration actor is not a member of the owner group',
    );
  }
  return catalogOwner;
}

function failureCategory(error: unknown) {
  const status =
    (error as { status?: number; statusCode?: number } | undefined)?.status ??
    (error as { statusCode?: number } | undefined)?.statusCode;
  return status ? `HTTP ${status}` : 'backend-or-network';
}

export function createRetryingCatalogRegisterAction(
  options: CatalogRegisterOptions,
) {
  return createTemplateAction({
    id: 'portal:catalog:register',
    description:
      'Registers the published component with bounded retry and idempotent location reuse.',
    schema: {
      input: {
        repositoryName: z => z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
        catalogOwner: z => z.string().min(1),
        repoContentsUrl: z => z.string().url(),
        catalogInfoPath: z => z.literal('/catalog-info.yaml'),
      },
      output: {
        entityRef: z => z.string(),
        catalogInfoUrl: z => z.string(),
        registrationState: z => z.enum(['registered', 'already-registered']),
      },
    },
    async handler(ctx) {
      const centralOwner = options.centralOwner?.trim();
      if (
        !centralOwner ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(centralOwner)
      ) {
        throw new InputError(
          'Central GitHub publishing owner is not configured correctly',
        );
      }
      const catalogOwner = authorizeActor(ctx.user, ctx.input.catalogOwner);
      const expectedRepoContentsUrl = `https://github.com/${centralOwner}/${ctx.input.repositoryName}/blob/main`;
      if (ctx.input.repoContentsUrl !== expectedRepoContentsUrl) {
        throw new InputError(
          'Catalog registration target must be the fixed central application repository on main',
        );
      }
      const integration = options.integrations.byUrl(ctx.input.repoContentsUrl);
      if (!integration) {
        throw new InputError(
          `Catalog registration failed (taskId=${ctx.task.id}, phase=resolve-location, repository=${ctx.input.repoContentsUrl}). Repository state: already published. Incomplete work: catalog location and entity confirmation. Configure an SCM integration for the published repository and retry this step`,
        );
      }
      const catalogInfoUrl = integration.resolveUrl({
        base: ctx.input.repoContentsUrl,
        url: ctx.input.catalogInfoPath,
      });
      const credentials = options.serviceCredentials
        ? await options.serviceCredentials()
        : await ctx.getInitiatorCredentials();
      const requestOptions = { credentials };
      const attempts = options.attempts ?? 4;
      const sleep =
        options.sleep ??
        ((milliseconds: number) =>
          new Promise(resolve => setTimeout(resolve, milliseconds)));

      const retry = async <T>(phase: string, operation: () => Promise<T>) => {
        let lastError: unknown;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          try {
            return await operation();
          } catch (error) {
            lastError = error;
            if (attempt < attempts) await sleep(250 * attempt);
          }
        }
        throw new Error(
          `Catalog registration failed (taskId=${
            ctx.task.id
          }, phase=${phase}, repository=${
            ctx.input.repoContentsUrl
          }, location=${catalogInfoUrl}). Repository state: already published. Incomplete work: catalog location and entity confirmation. Restore catalog access and retry this step against the same published catalog-info.yaml. Failure category: ${failureCategory(
            lastError,
          )}`,
        );
      };

      const locationRef = `url:${catalogInfoUrl}`;
      let existing = await retry('inspect-location', () =>
        options.catalog.getLocationByRef(locationRef, requestOptions),
      );
      const dryRun = await retry('read-entity', () =>
        options.catalog.addLocation(
          { dryRun: true, type: 'url', target: catalogInfoUrl },
          requestOptions,
        ),
      );
      const entity =
        dryRun.entities.find(
          candidate =>
            candidate.kind === 'Component' &&
            candidate.metadata.name === ctx.input.repositoryName,
        ) ??
        dryRun.entities.find(candidate => candidate.kind === 'Component') ??
        dryRun.entities[0];
      if (!entity) {
        throw new Error(
          `Catalog registration failed (taskId=${ctx.task.id}, phase=read-entity, repository=${ctx.input.repoContentsUrl}, location=${catalogInfoUrl}). Repository state: already published. Incomplete work: catalog entity confirmation. The descriptor returned no entities; fix catalog-info.yaml and retry this step`,
        );
      }
      const entityOwner = String(entity.spec?.owner ?? '').toLowerCase();
      if (
        entity.kind !== 'Component' ||
        entity.metadata.name !== ctx.input.repositoryName ||
        (entity.metadata.namespace ?? 'default').toLowerCase() !== 'default' ||
        entityOwner !== catalogOwner
      ) {
        throw new Error(
          `Catalog registration failed (taskId=${ctx.task.id}, phase=verify-entity, repository=${ctx.input.repoContentsUrl}, location=${catalogInfoUrl}). Repository state: already published. Incomplete work: catalog entity confirmation. The descriptor Component identity or owner does not match this task; resolve the collision manually`,
        );
      }

      let registrationState: 'registered' | 'already-registered';
      if (existing) {
        if (existing.type !== 'url' || existing.target !== catalogInfoUrl) {
          throw new Error(
            `Catalog registration failed (taskId=${ctx.task.id}, phase=inspect-location, repository=${ctx.input.repoContentsUrl}, location=${catalogInfoUrl}). Repository state: already published. Incomplete work: catalog location and entity confirmation. The catalog location reference resolves to different content; resolve the collision manually`,
          );
        }
        registrationState = 'already-registered';
      } else {
        try {
          await retry('add-location', () =>
            options.catalog.addLocation(
              { type: 'url', target: catalogInfoUrl },
              requestOptions,
            ),
          );
          registrationState = 'registered';
        } catch (error) {
          existing = await retry('inspect-after-add-failure', () =>
            options.catalog.getLocationByRef(locationRef, requestOptions),
          );
          if (
            !existing ||
            existing.type !== 'url' ||
            existing.target !== catalogInfoUrl
          )
            throw error;
          registrationState = 'already-registered';
        }
      }

      ctx.output('entityRef', stringifyEntityRef(entity));
      ctx.output('catalogInfoUrl', catalogInfoUrl);
      ctx.output('registrationState', registrationState);
    },
  });
}
