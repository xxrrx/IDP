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
import { portalRegistryRef } from './portalRegistry';
import { guardProjectAction } from './portalProjectGuard';
import { createRenderMonolithicAppAction } from './scaffolderMonolithicApp';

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
        registry: portalRegistryRef,
        auth: coreServices.auth,
      },
      async init({
        config,
        reader,
        catalog,
        scaffolderActions,
        registry,
        auth,
      }) {
        const render = createWorkspaceRender(
          ScmIntegrations.fromConfig(config),
          reader,
        );
        const gitopsToken = config.getOptionalString('scaffolder.gitops.token');
        scaffolderActions.addActions(
          createRenderMonolithicAppAction({
            registry,
            render,
            githubOwner: config.getOptionalString(
              'scaffolder.github.centralOwner',
            ),
            publicBaseUrl: config.getString('app.baseUrl'),
          }),
          createRenderMicroserviceAppAction({
            registry,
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
              `${config.getString(
                'backend.baseUrl',
              )}/api/gitops-updater/v1/images`,
            argocdPublicUrl: config.getOptionalString(
              'scaffolder.argocd.publicUrl',
            ),
            publicBaseUrl: config.getString('app.baseUrl'),
          }),
          guardProjectAction(
            createRenderMicroserviceGitopsAction({
              dockerHubAccount: config.getOptionalString(
                'scaffolder.dockerHub.account',
              ),
              publicBaseUrl: config.getString('app.baseUrl'),
            }),
            registry,
            'appName',
          ),
          guardProjectAction(
            createReserveSharedGitopsPathAction({
              registry,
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
            registry,
            'appName',
          ),
          guardProjectAction(
            createRetryingCatalogRegisterAction({
              serviceCredentials: () => auth.getOwnServiceCredentials(),
              catalog,
              integrations: ScmIntegrations.fromConfig(config),
              centralOwner: config.getOptionalString(
                'scaffolder.github.centralOwner',
              ),
            }),
            registry,
            'repositoryName',
          ),
        );
      },
    });
  },
});
