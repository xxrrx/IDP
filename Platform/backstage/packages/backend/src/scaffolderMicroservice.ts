import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { ScmIntegrations } from '@backstage/integration';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';

import {
  createRenderMicroserviceAppAction,
  createWorkspaceRender,
} from './scaffolderMicroserviceApp';
import { createRenderMicroserviceGitopsAction } from './scaffolderMicroserviceGitops';
import {
  createReserveSharedGitopsPathAction,
  GithubSharedGitopsClient,
} from './scaffolderSharedGitops';
import { createRetryingCatalogRegisterAction } from './scaffolderCatalogRegister';

export default createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'microservice-render',
  register(reg) {
    reg.registerInit({
      deps: {
        config: coreServices.rootConfig,
        reader: coreServices.urlReader,
        catalog: catalogServiceRef,
        scaffolderActions: scaffolderActionsExtensionPoint,
      },
      async init({ config, reader, catalog, scaffolderActions }) {
        const render = createWorkspaceRender(
          ScmIntegrations.fromConfig(config),
          reader,
        );
        const gitopsToken = config.getOptionalString('scaffolder.gitops.token');
        scaffolderActions.addActions(
          createRenderMicroserviceAppAction({
            render,
            githubOwner: config.getOptionalString(
              'scaffolder.github.centralOwner',
            ),
            sharedGitopsRepo: config.getOptionalString(
              'scaffolder.gitops.repository',
            ),
            dockerHubAccount: config.getOptionalString(
              'scaffolder.dockerHub.account',
            ),
            gitopsUpdaterUrl:
              config.getOptionalString('scaffolder.gitops.updaterUrl') ??
              `${config.getString('backend.baseUrl')}/api/gitops-updater/v1/images`,
          }),
          createRenderMicroserviceGitopsAction({
            dockerHubAccount: config.getOptionalString(
              'scaffolder.dockerHub.account',
            ),
          }),
          createReserveSharedGitopsPathAction({
            owner: config.getOptionalString('scaffolder.github.centralOwner'),
            repository: config.getOptionalString(
              'scaffolder.gitops.repository',
            ),
            branch:
              config.getOptionalString('scaffolder.gitops.branch') ?? 'main',
            client: gitopsToken
              ? new GithubSharedGitopsClient(gitopsToken)
              : undefined,
            token: gitopsToken,
          }),
          createRetryingCatalogRegisterAction({
            catalog,
            integrations: ScmIntegrations.fromConfig(config),
            centralOwner: config.getOptionalString(
              'scaffolder.github.centralOwner',
            ),
          }),
        );
      },
    });
  },
});
