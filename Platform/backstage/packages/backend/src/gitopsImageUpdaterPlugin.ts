import { coreServices, createBackendPlugin } from '@backstage/backend-plugin-api';
import { InputError } from '@backstage/errors';
import Router from 'express-promise-router';
import express from 'express';

import {
  createGitopsImageUpdater,
  GithubActionsOidcVerifier,
  GithubImageUpdaterClient,
} from './gitopsImageUpdater';
import { GithubSharedGitopsClient } from './scaffolderSharedGitops';

export default createBackendPlugin({
  pluginId: 'gitops-updater',
  register(env) {
    env.registerInit({
      deps: { config: coreServices.rootConfig, http: coreServices.httpRouter },
      async init({ config, http }) {
        const owner = config.getString('scaffolder.github.centralOwner');
        const repository = config.getString('scaffolder.gitops.repository');
        const branch = config.getOptionalString('scaffolder.gitops.branch') ?? 'main';
        const token = config.getString('scaffolder.gitops.token');
        const dockerHubAccount = config.getString('scaffolder.dockerHub.account');
        const audience = config.getString('scaffolder.gitops.oidcAudience');
        const shared = new GithubSharedGitopsClient(token);
        const update = createGitopsImageUpdater({
          owner, repository, branch, dockerHubAccount, audience,
          client: new GithubImageUpdaterClient(shared, token),
          verifier: new GithubActionsOidcVerifier(),
        });
        const router = Router();
        router.use(express.json({ limit: '16kb' }));
        router.post('/v1/images', async (req, res) => {
          try {
            const result = await update(req.header('authorization'), req.body);
            res.status(result.state === 'updated' ? 201 : 200).json(result);
          } catch (error) {
            if (error instanceof InputError) {
              res.status(403).json({ error: error.message });
              return;
            }
            throw error;
          }
        });
        http.use(router);
        http.addAuthPolicy({ path: '/v1/images', allow: 'unauthenticated' });
      },
    });
  },
});
