import {
  createFrontendModule,
  createFrontendPlugin,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import { EntityContentBlueprint } from '@backstage/plugin-catalog-react/alpha';
import { useEntity } from '@backstage/plugin-catalog-react';
import { OperationsPanel } from './OperationsPanel';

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
  return <OperationsPanel appName={entity.metadata.name} />;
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
  ],
});
