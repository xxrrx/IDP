import { render, waitFor } from '@testing-library/react';
import kubernetesPlugin from '@backstage/plugin-kubernetes/alpha';
import App, { appFeatures } from './App';

describe('App', () => {
  it('registers Kubernetes deployment status on catalog entities', () => {
    expect(appFeatures).toContain(kubernetesPlugin);
  });

  it('should render', async () => {
    process.env = {
      NODE_ENV: 'test',
      APP_CONFIG: [
        {
          data: {
            app: { title: 'Test' },
            backend: { baseUrl: 'http://localhost:7007' },
            techdocs: {
              storageUrl: 'http://localhost:7007/api/techdocs/static/docs',
            },
          },
          context: 'test',
        },
      ] as any,
    };

    const rendered = render(App.createRoot());

    await waitFor(() => {
      expect(rendered.baseElement).toBeInTheDocument();
    });
  });
});
