import { createBackendModule } from '@backstage/backend-plugin-api';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import {
  PermissionPolicy,
  PolicyQuery,
  PolicyQueryUser,
} from '@backstage/plugin-permission-node';
import { policyExtensionPoint } from '@backstage/plugin-permission-node/alpha';
import { taskCreatePermission } from '@backstage/plugin-scaffolder-common/alpha';

export class PortalPermissionPolicy implements PermissionPolicy {
  async handle(request: PolicyQuery, user?: PolicyQueryUser) {
    if (request.permission.name === taskCreatePermission.name) {
      const userEntityRef = user?.info.userEntityRef.toLowerCase();

      if (!userEntityRef || /^user:[^/]+\/guest$/.test(userEntityRef)) {
        return { result: AuthorizeResult.DENY };
      }

      const ownerGroups = (user?.info.ownershipEntityRefs ?? [])
        .map(ref => ref.toLowerCase())
        .filter(ref => /^group:[^/]+\/.+/.test(ref));
      if (
        ownerGroups.length === 0 ||
        ownerGroups.every(ref => /^group:[^/]+\/guests$/.test(ref))
      ) {
        return { result: AuthorizeResult.DENY };
      }
    }

    return { result: AuthorizeResult.ALLOW };
  }
}

export default createBackendModule({
  pluginId: 'permission',
  moduleId: 'portal-policy',
  register(reg) {
    reg.registerInit({
      deps: { policy: policyExtensionPoint },
      async init({ policy }) {
        policy.setPolicy(new PortalPermissionPolicy());
      },
    });
  },
});
