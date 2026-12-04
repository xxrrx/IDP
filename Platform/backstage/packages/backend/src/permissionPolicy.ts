import { createBackendModule } from '@backstage/backend-plugin-api';
import {
  AuthorizeResult,
  isResourcePermission,
  PermissionCondition,
  PermissionCriteria,
} from '@backstage/plugin-permission-common';
import {
  PermissionPolicy,
  PolicyQuery,
  PolicyQueryUser,
} from '@backstage/plugin-permission-node';
import { policyExtensionPoint } from '@backstage/plugin-permission-node/alpha';
import { taskCreatePermission } from '@backstage/plugin-scaffolder-common/alpha';
import {
  catalogConditions,
  createCatalogConditionalDecision,
} from '@backstage/plugin-catalog-backend/alpha';
import {
  createScaffolderActionConditionalDecision,
  createScaffolderTaskConditionalDecision,
  scaffolderActionConditions,
  scaffolderTaskConditions,
} from '@backstage/plugin-scaffolder-backend/alpha';
import { PortalRegistry, portalRegistryRef } from './portalRegistry';
import { parseEntityRef } from '@backstage/catalog-model';

export class PortalPermissionPolicy implements PermissionPolicy {
  constructor(private readonly registry?: PortalRegistry) {}
  async handle(request: PolicyQuery, user?: PolicyQueryUser) {
    const ref = user?.info.userEntityRef?.toLowerCase();
    if (
      !ref ||
      !/^user:[^/]+\/.+/.test(ref) ||
      /^user:[^/]+\/guest$/.test(ref)
    ) {
      return { result: AuthorizeResult.DENY };
    }
    let identity;
    try {
      identity = await this.registry?.identity(ref);
    } catch {
      return { result: AuthorizeResult.DENY };
    }
    if (request.permission.name === taskCreatePermission.name) {
      const userEntityRef = user?.info.userEntityRef.toLowerCase();

      if (!userEntityRef || /^user:[^/]+\/guest$/.test(userEntityRef)) {
        return { result: AuthorizeResult.DENY };
      }

      const ownerGroups = (user?.info.ownershipEntityRefs ?? [])
        .map(ownershipRef => ownershipRef.toLowerCase())
        .filter(ownershipRef => /^group:[^/]+\/.+/.test(ownershipRef));
      if (
        ownerGroups.length === 0 ||
        ownerGroups.every(ownershipRef =>
          /^group:[^/]+\/guests$/.test(ownershipRef),
        )
      ) {
        return { result: AuthorizeResult.DENY };
      }
    }

    if (request.permission.name === taskCreatePermission.name)
      return { result: AuthorizeResult.ALLOW };
    // Kubernetes resource endpoints resolve the requested entity through the
    // caller's catalog credentials. Catalog visibility is project-scoped; the
    // arbitrary Kubernetes proxy remains denied below.
    if (
      request.permission.name === 'kubernetes.clusters.read' ||
      request.permission.name === 'kubernetes.resources.read'
    )
      return {
        result: identity ? AuthorizeResult.ALLOW : AuthorizeResult.DENY,
      };
    if (isResourcePermission(request.permission, 'catalog-entity')) {
      if (request.permission.name !== 'catalog.entity.read')
        // Admins may remove an app's entities (OP-29); nobody else may write.
        return {
          result:
            identity?.isAdmin &&
            request.permission.name === 'catalog.entity.delete'
              ? AuthorizeResult.ALLOW
              : AuthorizeResult.DENY,
        };
      if (identity?.isAdmin) return { result: AuthorizeResult.ALLOW };
      const projects =
        identity && this.registry ? await this.registry.list(identity) : [];
      return createCatalogConditionalDecision(request.permission, {
        anyOf: [
          catalogConditions.isEntityKind({ kinds: ['Template'] }),
          {
            allOf: [
              catalogConditions.isEntityKind({ kinds: ['System'] }),
              catalogConditions.hasAnnotation({
                annotation: 'portal.idp/shared',
                value: 'true',
              }),
            ],
          },
          ...(user?.info.ownershipEntityRefs ?? [ref])
            .filter(owner => /^(user|group):[^/]+\/.+/.test(owner))
            .map<PermissionCriteria<PermissionCondition<'catalog-entity'>>>(
              owner => {
                const parsed = parseEntityRef(owner);
                return {
                  allOf: [
                    catalogConditions.isEntityKind({ kinds: [parsed.kind] }),
                    catalogConditions.hasMetadata({
                      key: 'name',
                      value: parsed.name,
                    }),
                    catalogConditions.hasMetadata({
                      key: 'namespace',
                      value: parsed.namespace,
                    }),
                  ],
                };
              },
            ),
          ...projects.map<
            PermissionCriteria<PermissionCondition<'catalog-entity'>>
          >(project => ({
            allOf: [
              catalogConditions.isEntityKind({ kinds: ['Component'] }),
              catalogConditions.hasMetadata({
                key: 'name',
                value: project.appName,
              }),
              catalogConditions.hasMetadata({
                key: 'namespace',
                value: 'default',
              }),
            ],
          })),
        ],
      });
    }
    if (isResourcePermission(request.permission, 'scaffolder-task')) {
      if (identity?.isAdmin && request.permission.attributes.action === 'read')
        return { result: AuthorizeResult.ALLOW };
      return createScaffolderTaskConditionalDecision(
        request.permission,
        scaffolderTaskConditions.isTaskOwner({ createdBy: [ref] }),
      );
    }
    if (isResourcePermission(request.permission, 'scaffolder-action')) {
      return createScaffolderActionConditionalDecision(request.permission, {
        anyOf: [
          scaffolderActionConditions.hasActionId({
            actionId: 'portal:github:repo-target',
          }),
          ...[
            'portal:monolithic:render-app',
            'portal:monolithic:allocate-host',
            'portal:microservice:render-app',
            'portal:microservice:render-gitops',
            'fetch:template',
            'publish:github',
            'portal:microservice:reserve-gitops-path',
            'portal:github:provision-actions-secrets',
            'portal:github:provision-monolithic-delivery',
            'portal:catalog:register',
          ].map(actionId =>
            scaffolderActionConditions.hasActionId({ actionId }),
          ),
        ],
      });
    }
    if (isResourcePermission(request.permission, 'scaffolder-template'))
      return { result: AuthorizeResult.ALLOW };
    // Admin-only catalog unregistration of an app's registered location (OP-29).
    if (
      identity?.isAdmin &&
      ['catalog.location.read', 'catalog.location.delete'].includes(
        request.permission.name,
      )
    )
      return { result: AuthorizeResult.ALLOW };
    // Plugins outside this list require an explicit policy decision before being enabled.
    if (
      /^(user-settings\.|notifications\.|signals\.)/.test(
        request.permission.name,
      )
    )
      return { result: AuthorizeResult.ALLOW };
    return { result: AuthorizeResult.DENY };
  }
}

export default createBackendModule({
  pluginId: 'permission',
  moduleId: 'portal-policy',
  register(reg) {
    reg.registerInit({
      deps: { policy: policyExtensionPoint, registry: portalRegistryRef },
      async init({ policy, registry }) {
        policy.setPolicy(new PortalPermissionPolicy(registry));
      },
    });
  },
});
