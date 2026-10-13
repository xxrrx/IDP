import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { PolicyQueryUser } from '@backstage/plugin-permission-node';
import { taskCreatePermission } from '@backstage/plugin-scaffolder-common/alpha';

import { PortalPermissionPolicy } from './permissionPolicy';

const policy = new PortalPermissionPolicy();

function user(
  userEntityRef: string,
  ownershipEntityRefs: string[] = ['group:default/backstage-users'],
): PolicyQueryUser {
  return {
    info: {
      userEntityRef,
      ownershipEntityRefs: [userEntityRef, ...ownershipEntityRefs],
    },
  } as PolicyQueryUser;
}

describe('PortalPermissionPolicy', () => {
  it('denies anonymous task creation', async () => {
    await expect(
      policy.handle({ permission: taskCreatePermission }),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });

  it('denies task creation by a legacy guest identity', async () => {
    await expect(
      policy.handle(
        { permission: taskCreatePermission },
        user('user:default/guest'),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });

  it('allows task creation by a catalog-resolved user', async () => {
    await expect(
      policy.handle(
        { permission: taskCreatePermission },
        user('user:default/backstage-admin'),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.ALLOW });
  });

  it('denies guest tokens issued in the development namespace', async () => {
    await expect(
      policy.handle(
        { permission: taskCreatePermission },
        user('user:development/guest'),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });

  it('denies a resolved user without an owner group', async () => {
    await expect(
      policy.handle(
        { permission: taskCreatePermission },
        user('user:default/unassigned', []),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });

  it('denies a user whose only owner group is guests', async () => {
    await expect(
      policy.handle(
        { permission: taskCreatePermission },
        user('user:default/limited', ['group:default/guests']),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });
});
