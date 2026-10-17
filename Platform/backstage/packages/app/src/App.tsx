import { createApp } from '@backstage/frontend-defaults';
import catalogPlugin from '@backstage/plugin-catalog/alpha';
import kubernetesPlugin from '@backstage/plugin-kubernetes/alpha';
import { navModule } from './modules/nav';
import { homeModule } from './modules/home';
import { signInModule } from './modules/signin';
import {
  operationsPlugin,
  operationsCatalogModule,
} from './modules/operations';

export const appFeatures = [
  catalogPlugin,
  kubernetesPlugin,
  navModule,
  homeModule,
  signInModule,
  operationsPlugin,
  operationsCatalogModule,
];

export default createApp({ features: appFeatures });
