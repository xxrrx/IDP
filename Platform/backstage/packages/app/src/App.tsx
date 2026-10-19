import { createApp } from '@backstage/frontend-defaults';
import catalogPlugin from '@backstage/plugin-catalog/alpha';
import { navModule } from './modules/nav';
import { homeModule } from './modules/home';
import { signInModule } from './modules/signin';
import {
  operationsPlugin,
  operationsCatalogModule,
} from './modules/operations';
import { safeKubernetesPlugin } from './modules/kubernetes';

export const appFeatures = [
  catalogPlugin,
  safeKubernetesPlugin,
  navModule,
  homeModule,
  signInModule,
  operationsPlugin,
  operationsCatalogModule,
];

export default createApp({ features: appFeatures });
