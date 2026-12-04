import { ConfigReader } from '@backstage/config';
import { ScmIntegrations } from '@backstage/integration';
import { TemplateAction } from '@backstage/plugin-scaffolder-node';

import {
  CatalogRegistrationClient,
  createRetryingCatalogRegisterAction,
} from './scaffolderCatalogRegister';

const repoContentsUrl = 'https://github.com/central-platform/orders/blob/main';
const catalogInfoUrl =
  'https://github.com/central-platform/orders/tree/main/catalog-info.yaml';
const entity = {
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'Component',
  metadata: { name: 'orders' },
  spec: { owner: 'group:default/platform' },
};

function integrations() {
  return ScmIntegrations.fromConfig(
    new ConfigReader({ integrations: { github: [{ host: 'github.com' }] } }),
  );
}

function client(): jest.Mocked<CatalogRegistrationClient> {
  return {
    getLocationByRef: jest.fn().mockResolvedValue(undefined),
    addLocation: jest.fn().mockImplementation(async input => ({
      entities: input.dryRun ? [entity] : [],
    })),
  };
}

async function run(
  catalog: CatalogRegistrationClient,
  attempts = 3,
  repositoryName = 'orders',
) {
  const output: Record<string, unknown> = {};
  const action = createRetryingCatalogRegisterAction({
    catalog,
    integrations: integrations(),
    attempts,
    sleep: async () => undefined,
    centralOwner: 'central-platform',
  }) as unknown as TemplateAction;
  await action.handler({
    input: {
      repositoryName,
      catalogOwner: 'group:default/platform',
      repoContentsUrl: `https://github.com/central-platform/${repositoryName}/blob/main`,
      catalogInfoPath: '/catalog-info.yaml',
    },
    task: { id: 'catalog-task-1' },
    user: {
      ref: 'user:default/alice',
      entity: {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'User',
        metadata: { name: 'alice' },
        spec: { memberOf: ['group:default/platform'] },
      },
    },
    logger: { info: jest.fn() },
    getInitiatorCredentials: async () => ({ principal: { type: 'none' } }),
    output: (name: string, value: unknown) => {
      output[name] = value;
    },
  } as never);
  return output;
}

describe('portal:catalog:register', () => {
  it('retries a temporary registration failure and emits stable recovery output', async () => {
    const catalog = client();
    catalog.addLocation
      .mockResolvedValueOnce({ entities: [entity] })
      .mockRejectedValueOnce(
        Object.assign(new Error('private body'), { status: 503 }),
      )
      .mockResolvedValueOnce({ entities: [] });

    await expect(run(catalog)).resolves.toEqual({
      entityRef: 'component:default/orders',
      catalogInfoUrl,
      registrationState: 'registered',
    });
    expect(catalog.addLocation).toHaveBeenNthCalledWith(
      3,
      { type: 'url', target: catalogInfoUrl },
      expect.any(Object),
    );
  });

  it('reuses an exact existing location without adding a duplicate', async () => {
    const catalog = client();
    catalog.getLocationByRef.mockResolvedValue({
      type: 'url',
      target: catalogInfoUrl,
    });

    await expect(run(catalog)).resolves.toMatchObject({
      entityRef: 'component:default/orders',
      registrationState: 'already-registered',
    });
    expect(
      catalog.addLocation.mock.calls.filter(([input]) => !input.dryRun),
    ).toHaveLength(0);
  });

  it('recovers when the add response fails after the location was created', async () => {
    const catalog = client();
    catalog.addLocation.mockRejectedValue(new Error('connection reset'));
    catalog.getLocationByRef
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ type: 'url', target: catalogInfoUrl });
    catalog.addLocation.mockImplementation(async input => {
      if (input.dryRun) return { entities: [entity] };
      throw new Error('connection reset');
    });

    await expect(run(catalog, 1)).resolves.toMatchObject({
      registrationState: 'already-registered',
    });
  });

  it('reports a redacted phase and retry instruction after exhaustion', async () => {
    const catalog = client();
    const sensitiveBody = 'upstream-token-and-response-body';
    catalog.addLocation.mockImplementation(async input => {
      if (input.dryRun) return { entities: [entity] };
      throw Object.assign(new Error(sensitiveBody), { status: 503 });
    });

    const result = run(catalog, 2);
    await expect(result).rejects.toThrow(
      /taskId=catalog-task-1, phase=add-location, repository=https:\/\/github.com\/central-platform\/orders\/blob\/main, location=.*Repository state: already published.*Incomplete work: catalog location and entity confirmation.*retry this step.*HTTP 503/,
    );
    await expect(result).rejects.not.toThrow(sensitiveBody);
    expect(catalog.addLocation).toHaveBeenCalledTimes(3);
  });

  it('retries descriptor inspection without registering the location twice', async () => {
    const catalog = client();
    catalog.addLocation
      .mockRejectedValueOnce(new Error('catalog processing delay'))
      .mockResolvedValueOnce({ entities: [entity] })
      .mockResolvedValueOnce({ entities: [] });

    await expect(run(catalog)).resolves.toMatchObject({
      registrationState: 'registered',
      entityRef: 'component:default/orders',
    });
    expect(
      catalog.addLocation.mock.calls.filter(([input]) => !input.dryRun),
    ).toHaveLength(1);
  });

  it('rejects an arbitrary repository target before calling the catalog', async () => {
    const catalog = client();
    const action = createRetryingCatalogRegisterAction({
      catalog,
      integrations: integrations(),
      centralOwner: 'central-platform',
    }) as unknown as TemplateAction;
    await expect(
      action.handler({
        input: {
          repositoryName: 'orders',
          catalogOwner: 'group:default/platform',
          repoContentsUrl: 'https://github.com/attacker/orders/tree/main',
        },
        task: { id: 'catalog-task-1' },
        user: {
          ref: 'user:default/alice',
          entity: {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'alice' },
            spec: { memberOf: ['group:default/platform'] },
          },
        },
      } as never),
    ).rejects.toThrow(/fixed central application repository/);
    expect(catalog.addLocation).not.toHaveBeenCalled();
  });

  it('rejects an actor outside the requested catalog owner group', async () => {
    const catalog = client();
    const action = createRetryingCatalogRegisterAction({
      catalog,
      integrations: integrations(),
      centralOwner: 'central-platform',
    }) as unknown as TemplateAction;
    await expect(
      action.handler({
        input: {
          repositoryName: 'orders',
          catalogOwner: 'group:default/platform',
          repoContentsUrl,
        },
        task: { id: 'catalog-task-1' },
        user: {
          ref: 'user:default/mallory',
          entity: {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'mallory' },
            spec: { memberOf: ['group:default/other'] },
          },
        },
      } as never),
    ).rejects.toThrow(/not a member of the owner group/);
    expect(catalog.addLocation).not.toHaveBeenCalled();
  });

  it('rejects a descriptor whose component owner does not match the task', async () => {
    const catalog = client();
    catalog.getLocationByRef.mockResolvedValue({
      type: 'url',
      target: catalogInfoUrl,
    });
    catalog.addLocation.mockResolvedValue({
      entities: [{ ...entity, spec: { owner: 'group:default/other' } }],
    });

    await expect(run(catalog)).rejects.toThrow(/phase=verify-entity/);
  });

  it.each([
    { entities: [{ ...entity, spec: { owner: 'group:default/other' } }] },
    { entities: [{ ...entity, metadata: { name: 'another-project' } }] },
    {
      entities: [
        {
          ...entity,
          metadata: { name: 'orders', namespace: 'another-project' },
        },
      ],
    },
    { entities: [] },
  ])('does not persist an invalid fresh descriptor', async ({ entities }) => {
    const catalog = client();
    catalog.addLocation.mockImplementation(async input => ({
      entities: input.dryRun ? entities : [],
    }));
    await expect(run(catalog)).rejects.toThrow(
      /phase=(verify-entity|read-entity)/,
    );
    expect(
      catalog.addLocation.mock.calls.filter(([input]) => !input.dryRun),
    ).toHaveLength(0);
  });

  it('keeps descriptor read failures side-effect free and reports retry context', async () => {
    const catalog = client();
    catalog.addLocation.mockRejectedValue(
      Object.assign(new Error('private upstream credential'), { status: 503 }),
    );
    const result = run(catalog, 2);
    await expect(result).rejects.toThrow(/phase=read-entity.*HTTP 503/);
    await expect(result).rejects.not.toThrow('private upstream credential');
    expect(catalog.addLocation).toHaveBeenCalledTimes(2);
    expect(
      catalog.addLocation.mock.calls.every(([input]) => input.dryRun),
    ).toBe(true);
  });

  it('does not reuse a different location type after an ambiguous add failure', async () => {
    const catalog = client();
    catalog.getLocationByRef
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ type: 'file', target: catalogInfoUrl });
    catalog.addLocation.mockImplementation(async input => {
      if (input.dryRun) return { entities: [entity] };
      throw Object.assign(new Error('response lost'), { status: 503 });
    });
    await expect(run(catalog, 1)).rejects.toThrow(
      /phase=add-location.*HTTP 503/,
    );
  });

  it('selects an application named generated-* alongside the generated Location entity', async () => {
    const catalog = client();
    catalog.addLocation.mockImplementation(async input => ({
      entities: input.dryRun
        ? [
            {
              apiVersion: 'backstage.io/v1alpha1',
              kind: 'Location',
              metadata: { name: 'generated-location' },
            },
            { ...entity, metadata: { name: 'generated-orders' } },
          ]
        : [],
    }));
    await expect(run(catalog, 1, 'generated-orders')).resolves.toMatchObject({
      entityRef: 'component:default/generated-orders',
      registrationState: 'registered',
    });
  });
});
