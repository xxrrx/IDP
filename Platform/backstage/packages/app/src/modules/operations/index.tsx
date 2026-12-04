import {
  createFrontendModule,
  createFrontendPlugin,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import { EntityContentBlueprint } from '@backstage/plugin-catalog-react/alpha';
import { useEntity } from '@backstage/plugin-catalog-react';
import { OperationsPanel } from './OperationsPanel';
import { GithubActionsPanel } from './GithubActionsPanel';
import { GrafanaPanel } from './GrafanaPanel';
import { RuntimeConfigPanel } from './RuntimeConfigPanel';

export const operationsPlugin = createFrontendPlugin({
  pluginId: 'ai-ops',
  extensions: [
    PageBlueprint.make({
      params: {
        path: '/operations',
        title: 'Operations',
        loader: async () => {
          const { OperationsPage } = await import('./OperationsPanel');
          return <OperationsPage />;
        },
      },
    }),
  ],
});
function EntityOperations() {
  const { entity } = useEntity();
  return (
    <OperationsPanel
      appName={entity.metadata.name}
      isMonolithic={entity.metadata.annotations?.['portal.doan.dev/delivery'] === 'monolithic'}
    />
  );
}
function EntityActions() {
  const { entity } = useEntity();
  return (
    <GithubActionsPanel
      appName={entity.metadata.name}
      owner={typeof entity.spec?.owner === 'string' ? entity.spec.owner : undefined}
      isMonolithic={entity.metadata.annotations?.['portal.doan.dev/delivery'] === 'monolithic'}
    />
  );
}
function EntityGrafana() {
  const { entity } = useEntity();
  return <GrafanaPanel appName={entity.metadata.name} />;
}
function EntityRuntimeConfig() {
  const { entity } = useEntity();
  return <RuntimeConfigPanel appName={entity.metadata.name} />;
}
export const operationsCatalogModule = createFrontendModule({
  pluginId: 'catalog',
  extensions: [
    EntityContentBlueprint.make({
      name: 'operations',
      params: {
        path: '/operations',
        title: 'Operations',
        filter: 'kind:component',
        loader: async () => <EntityOperations />,
      },
    }),
    EntityContentBlueprint.make({
      name: 'github-actions',
      params: {
        path: '/github-actions',
        title: 'CI/CD',
        filter: 'kind:component',
        loader: async () => <EntityActions />,
      },
    }),
    EntityContentBlueprint.make({
      name: 'runtime-config',
      params: {
        path: '/runtime-config',
        title: 'Runtime config',
        filter: 'kind:component',
        loader: async () => <EntityRuntimeConfig />,
      },
    }),
    EntityContentBlueprint.make({
      name: 'grafana',
      params: {
        path: '/grafana',
        title: 'Grafana',
        filter: 'kind:component',
        loader: async () => <EntityGrafana />,
      },
    }),
  ],
});
