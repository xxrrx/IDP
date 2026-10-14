import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { ScmIntegrations } from '@backstage/integration';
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

export default createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'microservice-render',
  register(reg) {
    reg.registerInit({
      deps: {
        config: coreServices.rootConfig,
        reader: coreServices.urlReader,
        scaffolderActions: scaffolderActionsExtensionPoint,
      },
      async init({ config, reader, scaffolderActions }) {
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
        );
      },
    });
  },
});
