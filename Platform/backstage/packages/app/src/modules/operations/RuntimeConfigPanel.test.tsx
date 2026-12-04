import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestApiProvider } from '@backstage/frontend-test-utils';
import { discoveryApiRef, fetchApiRef } from '@backstage/core-plugin-api';
import {
  REVEAL_MS,
  RuntimeConfigPanel,
  runtimeNameError,
  runtimeValueError,
} from './RuntimeConfigPanel';

const BASE = 'https://portal.test/api/ai-ops/projects/orders/runtime';

function reply(body: unknown, status = 200) {
  return { ok: status < 300, status, json: async () => body };
}

function renderPanel(fetch: jest.Mock) {
  return render(
    <TestApiProvider
      apis={[
        [discoveryApiRef, { getBaseUrl: async () => 'https://portal.test/api/ai-ops' }],
        [fetchApiRef, { fetch }],
      ]}
    >
      <RuntimeConfigPanel appName="orders" />
    </TestApiProvider>,
  );
}

const microState = {
  kind: 'microservice',
  configured: true,
  services: [
    { service: 'api', version: 3, updatedAt: '2026-12-04T10:00:00Z', keys: ['DB_PASSWORD', 'LOG_LEVEL'] },
    { service: 'worker', version: 1, keys: [] },
  ],
};

describe('runtime name and value rules', () => {
  it('mirrors the server rules', () => {
    expect(runtimeNameError('LOG_LEVEL')).toBeUndefined();
    expect(runtimeNameError('log')).toMatch(/A-Z/);
    expect(runtimeNameError('PORT')).toMatch(/reserved/);
    expect(runtimeNameError('PLATFORM_X')).toMatch(/reserved/);
    expect(runtimeValueError('a\nb')).toMatch(/single line/);
    expect(runtimeValueError('x'.repeat(2049))).toMatch(/2048/);
  });
});

describe('RuntimeConfigPanel', () => {
  afterEach(() => jest.useRealTimers());

  it('lists names with hidden values', async () => {
    const fetch = jest.fn().mockResolvedValue(reply(microState));
    renderPanel(fetch);
    expect(await screen.findByText('DB_PASSWORD')).toBeInTheDocument();
    expect(screen.getByText('LOG_LEVEL')).toBeInTheDocument();
    expect(screen.getAllByText('••••••••')).toHaveLength(2);
    expect(fetch).toHaveBeenCalledWith(BASE, expect.anything());
  });

  it('reveals a value and hides it again after the timeout', async () => {
    jest.useFakeTimers();
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(reply(microState))
      .mockResolvedValueOnce(reply({ value: 's3cr3t' }));
    renderPanel(fetch);
    await screen.findByText('DB_PASSWORD');
    fireEvent.click(screen.getAllByText('Reveal')[0]);
    expect(await screen.findByTestId('value-DB_PASSWORD')).toHaveTextContent('s3cr3t');
    expect(fetch).toHaveBeenLastCalledWith(
      `${BASE}/api/reveal`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ key: 'DB_PASSWORD' }) }),
    );
    act(() => {
      jest.advanceTimersByTime(REVEAL_MS + 1);
    });
    expect(screen.queryByTestId('value-DB_PASSWORD')).not.toBeInTheDocument();
  });

  it('validates a new name before saving and sends the listing version', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(reply(microState))
      .mockResolvedValueOnce(reply({ version: 4 }))
      .mockResolvedValue(reply(microState));
    renderPanel(fetch);
    await screen.findByText('DB_PASSWORD');
    fireEvent.click(screen.getByText('Add variable'));
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'port' } });
    expect(screen.getByText('PORT is reserved by the platform')).toBeInTheDocument();
    expect(screen.getByText('Save').closest('button')).toBeDisabled();
    fireEvent.change(name, { target: { value: 'feature_x' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'on' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        `${BASE}/api/vars/FEATURE_X`,
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ value: 'on', version: 3 }) }),
      ),
    );
    expect(await screen.findByText(/Saved FEATURE_X/)).toBeInTheDocument();
  });

  it('reloads and explains a concurrent change', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(reply(microState))
      .mockResolvedValueOnce(reply({ error: 'changed' }, 409))
      .mockResolvedValue(reply(microState));
    renderPanel(fetch);
    await screen.findByText('DB_PASSWORD');
    fireEvent.click(screen.getAllByText('Delete')[0]);
    fireEvent.click(screen.getAllByText('Delete').at(-1)!);
    expect(await screen.findByText(/Someone else changed these variables/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      `${BASE}/api/vars/DB_PASSWORD?version=3`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('applies the selected microservice and shows the restart', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(reply(microState))
      .mockResolvedValueOnce(reply({ kind: 'microservice', restarted: ['api'] }));
    renderPanel(fetch);
    await screen.findByText('DB_PASSWORD');
    fireEvent.click(screen.getByText('Apply'));
    expect(await screen.findByText('Restarted: api')).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith(
      `${BASE}/apply`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ service: 'api' }) }),
    );
  });

  it('links to the CI run after applying a monolith', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(
        reply({ kind: 'monolithic', configured: true, services: [{ service: 'app', version: 0, keys: [] }] }),
      )
      .mockResolvedValueOnce(reply({ kind: 'monolithic', workflowUrl: 'https://github.com/o/orders/actions/workflows/ci.yaml' }));
    renderPanel(fetch);
    expect(await screen.findByText('No variables yet.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Service')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Apply'));
    expect((await screen.findByText('Follow the run')).closest('a')).toHaveAttribute(
      'href',
      'https://github.com/o/orders/actions/workflows/ci.yaml',
    );
  });

  it('explains when the platform has not enabled runtime config', async () => {
    renderPanel(jest.fn().mockResolvedValue(reply({ kind: 'monolithic', configured: false, services: [] })));
    expect(await screen.findByText(/Runtime config is not configured/)).toBeInTheDocument();
  });
});
