import kubernetesPlugin from '@backstage/plugin-kubernetes/alpha';
import { isKubernetesAvailable } from '@backstage/plugin-kubernetes';

export const safeKubernetesPlugin = kubernetesPlugin.withOverrides({
  extensions: [
    kubernetesPlugin
      .getExtension('entity-content:kubernetes/kubernetes')
      .override({
        params: defineParams =>
          defineParams({
            path: '/kubernetes',
            title: 'Kubernetes',
            group: 'deployment',
            filter: isKubernetesAvailable,
            loader: () =>
              import('./SafeKubernetesContent').then(module => (
                <module.SafeKubernetesContent />
              )),
          }),
      }),
  ],
});
