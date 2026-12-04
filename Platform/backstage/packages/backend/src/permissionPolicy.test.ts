import { readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { PolicyQueryUser } from '@backstage/plugin-permission-node';
import {
  actionExecutePermission,
  taskCreatePermission,
} from '@backstage/plugin-scaffolder-common/alpha';
import { PortalRegistry } from './portalRegistry';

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
  it('permits the Monolithic render action while keeping shell-like actions out of the allowlist', async () => {
    const decision = await policy.handle(
      { permission: actionExecutePermission },
      user('user:default/backstage-admin'),
    );
    expect(JSON.stringify(decision)).toContain('portal:monolithic:render-app');
    expect(JSON.stringify(decision)).toContain('fetch:template');
    expect(JSON.stringify(decision)).not.toContain('fs:delete');
  });
  it('allows every action used by the portal templates', async () => {
    const decision = JSON.stringify(
      await policy.handle(
        { permission: actionExecutePermission },
        user('user:default/backstage-admin'),
      ),
    );
    const templates = [
      '../../../examples/templates/monolithic/template.yaml',
      '../../../examples/templates/microservice/template.yaml',
    ];
    for (const template of templates) {
      const descriptor = YAML.parse(
        readFileSync(path.resolve(__dirname, template), 'utf8'),
      );
      for (const step of descriptor.spec.steps as Array<{ action: string }>) {
        expect(decision).toContain(`"${step.action}"`);
      }
    }
  });
  it('allows Kubernetes reads only for a bound identity and denies its proxy', async () => {
    const registry = {
      identity: async (ref: string) =>
        ref === 'user:default/k05-user-a'
          ? {
              entityRef: ref,
              issuer: 'issuer',
              subject: 'subject',
              isAdmin: false,
            }
          : undefined,
    } as PortalRegistry;
    const boundPolicy = new PortalPermissionPolicy(registry);
    for (const name of [
      'kubernetes.clusters.read',
      'kubernetes.resources.read',
    ]) {
      const permission = { name, attributes: { action: 'read' } } as any;
      await expect(
        boundPolicy.handle({ permission }, user('user:default/k05-user-a')),
      ).resolves.toEqual({ result: AuthorizeResult.ALLOW });
      await expect(
        boundPolicy.handle({ permission }, user('user:default/k05-user-b')),
      ).resolves.toEqual({ result: AuthorizeResult.DENY });
    }
    await expect(
      boundPolicy.handle(
        {
          permission: {
            name: 'kubernetes.proxy',
            attributes: { action: 'read' },
          } as any,
        },
        user('user:default/k05-user-a'),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });
  it('lets only admins unregister catalog locations and delete entities', async () => {
    const registry = {
      identity: async (ref: string) => ({
        entityRef: ref,
        issuer: 'issuer',
        subject: ref,
        isAdmin: ref === 'user:default/backstage-admin',
      }),
    } as unknown as PortalRegistry;
    const boundPolicy = new PortalPermissionPolicy(registry);
    const permissions = [
      { name: 'catalog.location.read', attributes: { action: 'read' } },
      { name: 'catalog.location.delete', attributes: { action: 'delete' } },
      {
        name: 'catalog.entity.delete',
        attributes: { action: 'delete' },
        type: 'resource',
        resourceType: 'catalog-entity',
      },
    ] as any[];
    for (const permission of permissions) {
      await expect(
        boundPolicy.handle(
          { permission },
          user('user:default/backstage-admin'),
        ),
      ).resolves.toEqual({ result: AuthorizeResult.ALLOW });
      await expect(
        boundPolicy.handle({ permission }, user('user:default/k05-user-a')),
      ).resolves.toEqual({ result: AuthorizeResult.DENY });
    }
    await expect(
      boundPolicy.handle(
        {
          permission: {
            name: 'catalog.entity.refresh',
            attributes: { action: 'update' },
            type: 'resource',
            resourceType: 'catalog-entity',
          } as any,
        },
        user('user:default/backstage-admin'),
      ),
    ).resolves.toEqual({ result: AuthorizeResult.DENY });
  });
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
