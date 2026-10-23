import { render, screen } from '@testing-library/react';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import { LiveWorkloadPanel } from './LiveWorkloadPanel';

describe('LiveWorkloadPanel', () => {
  it('shows the deployed image, rollout generation, timestamps and runtime image ID', async () => {
    const fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        observedAt: '2026-10-23T08:01:00Z',
        namespace: 'demo-orders',
        deployments: [
          {
            name: 'orders-api',
            desired: 1,
            ready: 1,
            available: 1,
            image: 'docker.io/platform/orders-api:abc123',
            generation: 4,
            observedGeneration: 4,
            createdAt: '2026-10-23T07:55:00Z',
            updatedAt: '2026-10-23T08:00:07Z',
          },
        ],
        pods: [
          {
            name: 'orders-api-abc',
            phase: 'Running',
            reason: '',
            createdAt: '2026-10-23T08:00:00Z',
            startedAt: '2026-10-23T08:00:03Z',
            containers: [
              {
                name: 'api',
                ready: true,
                restarts: 0,
                image: 'docker.io/platform/orders-api:abc123',
                imageId: 'docker-pullable://platform/orders-api@sha256:1234',
              },
            ],
          },
        ],
      }),
    });

    render(
      <TestApiProvider
        apis={[
          [
            discoveryApiRef,
            { getBaseUrl: async () => 'https://portal.test/api/ai-ops' },
          ],
          [fetchApiRef, { fetch }],
        ]}
      >
        <LiveWorkloadPanel appName="orders" service="api" />
      </TestApiProvider>,
    );

    expect(
      await screen.findAllByText(/docker\.io\/platform\/orders-api:abc123/),
    ).toHaveLength(2);
    expect(screen.getByText(/generation 4\/4/)).toBeInTheDocument();
    expect(
      screen.getByText(/docker-pullable:\/\/platform\/orders-api@sha256:1234/),
    ).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      'https://portal.test/api/ai-ops/projects/orders/workload?service=api',
    );
  });
});
