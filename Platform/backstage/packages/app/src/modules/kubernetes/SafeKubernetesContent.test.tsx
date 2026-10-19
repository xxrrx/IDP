import { render, screen } from '@testing-library/react';
import { SafeKubernetesContent } from './SafeKubernetesContent';
import { useEntity } from '@backstage/plugin-catalog-react';
import { useKubernetesObjects } from '@backstage/plugin-kubernetes-react';

jest.mock('@backstage/plugin-catalog-react', () => ({
  useEntity: jest.fn(),
}));
jest.mock('@backstage/plugin-kubernetes-common', () => ({
  detectErrors: () => new Map(),
}));
jest.mock('@backstage/plugin-kubernetes-react', () => ({
  useKubernetesObjects: jest.fn(),
  DetectedErrorsContext: { Provider: ({ children }: any) => children },
  ErrorPanel: () => <div>cluster error panel</div>,
  ErrorReporting: () => <div>no pod errors</div>,
  Cluster: () => <div>cluster resources</div>,
}));
jest.mock('@backstage/core-components', () => ({
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
  Progress: () => <div>loading deployment status</div>,
}));

const mockedUseKubernetesObjects = jest.mocked(useKubernetesObjects);
const mockedUseEntity = jest.mocked(useEntity);

describe('SafeKubernetesContent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedUseEntity.mockReturnValue({
      entity: {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'Component',
        metadata: {
          name: 'orders',
          annotations: {
            'backstage.io/kubernetes-namespace': 'demo-orders',
            'backstage.io/kubernetes-label-selector': 'app.kubernetes.io/part-of=orders',
          },
        },
      },
    });
  });

  it('does not make a cluster-wide request for a legacy component without namespace metadata', () => {
    mockedUseEntity.mockReturnValue({
      entity: { apiVersion: 'backstage.io/v1alpha1', kind: 'Component', metadata: { name: 'k02micro-1013a' } },
    });
    render(<SafeKubernetesContent />);
    expect(screen.getByText('Kubernetes status is not configured')).toBeInTheDocument();
    expect(mockedUseKubernetesObjects).not.toHaveBeenCalled();
  });
  it('renders the explicit no-resource state', () => {
    mockedUseKubernetesObjects.mockReturnValue({
      loading: false,
      kubernetesObjects: { items: [] },
    });
    render(<SafeKubernetesContent />);
    expect(screen.getByText('No Kubernetes resources')).toBeInTheDocument();
  });

  it.each(['401 missing credentials', '403 forbidden'])('renders a safe permission error for %s', error => {
    mockedUseKubernetesObjects.mockReturnValue({ loading: false, error });
    render(<SafeKubernetesContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('Permission required for deployment status');
    expect(screen.getByRole('alert')).not.toHaveTextContent(error);
  });

  it('renders an actionable sanitized backend error', () => {
    const secretBearingError = '503 upstream failed: token=should-never-render';
    mockedUseKubernetesObjects.mockReturnValue({ loading: false, error: secretBearingError });
    render(<SafeKubernetesContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('Deployment status is temporarily unavailable');
    expect(screen.getByRole('alert')).toHaveTextContent('Reload this page to retry');
    expect(screen.getByRole('alert')).not.toHaveTextContent(secretBearingError);
  });
});
