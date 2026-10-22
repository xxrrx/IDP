import { DockerHubPublicRepoClient } from './dockerHubPublicRepo';

const publicInfo = {
  name: 'orders-mono',
  namespace: 'registry-user',
  is_private: false,
};

describe('DockerHubPublicRepoClient', () => {
  it('reuses an existing public repository without logging in', async () => {
    const request = jest.fn(async () =>
      new Response(JSON.stringify(publicInfo), { status: 200 }),
    );
    await expect(
      new DockerHubPublicRepoClient(request).ensurePublic(
        'registry-user',
        'orders-mono',
        'sensitive-pat',
      ),
    ).resolves.toBe('docker.io/registry-user/orders-mono');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('creates a public repository and verifies anonymous visibility', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: 'sensitive-bearer' }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 201 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(publicInfo), { status: 200 }),
      );
    await expect(
      new DockerHubPublicRepoClient(request).ensurePublic(
        'registry-user',
        'orders-mono',
        'sensitive-pat',
      ),
    ).resolves.toBe('docker.io/registry-user/orders-mono');
    const create = request.mock.calls[2];
    expect(JSON.parse(create[1].body).is_private).toBe(false);
    expect(create[1].headers.Authorization).toBe('Bearer sensitive-bearer');
    expect(request.mock.calls[3][1].headers).not.toHaveProperty(
      'Authorization',
    );
  });

  it('rejects a private repository without changing its visibility', async () => {
    const request = jest.fn(async () =>
      new Response(JSON.stringify({ ...publicInfo, is_private: true }), {
        status: 200,
      }),
    );
    await expect(
      new DockerHubPublicRepoClient(request).ensurePublic(
        'registry-user',
        'orders-mono',
        'sensitive-pat',
      ),
    ).rejects.toThrow('not public');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
