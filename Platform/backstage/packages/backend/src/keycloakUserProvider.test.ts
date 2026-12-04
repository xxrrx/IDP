import {
  catalogUserName,
  KeycloakUserProvider,
  toUserEntities,
} from './keycloakUserProvider';

const base = {
  baseUrl: 'http://keycloak:8080',
  realm: 'backstage',
  catalogGroup: 'backstage-users',
};
const empty = { emails: new Set<string>(), names: new Set<string>() };
const alice = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'alice',
  email: 'Alice@Example.com',
  emailVerified: true,
  enabled: true,
  firstName: 'Alice',
  lastName: 'Nguyen',
};

describe('catalogUserName', () => {
  it.each([
    ['alice', 'alice'],
    ['Alice.Nguyen', 'alice.nguyen'],
    ['alice@example.com', 'alice-example.com'],
    ['__x__', 'x'],
    ['@@@', undefined],
  ])('%s -> %s', (input, expected) => {
    expect(catalogUserName(input)).toBe(expected);
  });
});

describe('toUserEntities', () => {
  it('maps a verified member with the Keycloak subject binding', () => {
    const { entities } = toUserEntities([alice], base, empty);
    expect(entities).toEqual([
      expect.objectContaining({
        kind: 'User',
        metadata: expect.objectContaining({
          name: 'alice',
          annotations: expect.objectContaining({
            'portal.idp/keycloak-sub': alice.id,
          }),
        }),
        spec: {
          profile: { displayName: 'Alice Nguyen', email: 'alice@example.com' },
          memberOf: ['backstage-users'],
        },
      }),
    ]);
  });

  it.each([
    { enabled: false },
    { emailVerified: false },
    { email: undefined },
    { id: 'not-a-uuid' },
  ])('skips unusable account %p', override => {
    expect(
      toUserEntities([{ ...alice, ...override }], base, empty).entities,
    ).toEqual([]);
  });

  it('leaves users defined by another catalog source alone', () => {
    const byEmail = toUserEntities([alice], base, {
      emails: new Set(['alice@example.com']),
      names: new Set(),
    });
    const byName = toUserEntities([alice], base, {
      emails: new Set(),
      names: new Set(['alice']),
    });
    expect(byEmail.entities).toEqual([]);
    expect(byName.entities).toEqual([]);
    expect(byEmail.skipped).toEqual(['alice']);
  });

  it('never emits two users with the same name or email', () => {
    const twin = {
      ...alice,
      id: '22222222-2222-2222-2222-222222222222',
      username: 'ALICE',
      email: 'other@example.com',
    };
    expect(toUserEntities([alice, twin], base, empty).entities).toHaveLength(1);
  });
});

describe('KeycloakUserProvider', () => {
  function json(body: unknown, status = 200) {
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }

  it('syncs the group members as a full mutation', async () => {
    const fetchFn = jest.fn((url: string) => {
      if (url.endsWith('/token')) return json({ access_token: 't' });
      if (url.includes('/groups?search='))
        return json([{ id: 'g1', name: 'backstage-users' }]);
      if (url.includes('/groups/g1/members')) return json([alice]);
      return json({}, 404);
    });
    const applyMutation = jest.fn();
    const provider = new KeycloakUserProvider({
      ...base,
      clientId: 'backstage-catalog-sync',
      clientSecret: 's',
      keycloakGroup: 'backstage-users',
      logger: { info: jest.fn() } as any,
      fetchFn: fetchFn as any,
    });
    await provider.connect({ applyMutation, refresh: jest.fn() });
    await provider.run();
    expect(applyMutation).toHaveBeenCalledWith({
      type: 'full',
      entities: [
        expect.objectContaining({
          locationKey: 'portal-keycloak-users:backstage',
        }),
      ],
    });
    const tokenCall = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(tokenCall[1].body)).toContain(
      'grant_type=client_credentials',
    );
  });

  it('keeps the previous catalog state when Keycloak fails', async () => {
    const applyMutation = jest.fn();
    const provider = new KeycloakUserProvider({
      ...base,
      clientId: 'c',
      clientSecret: 's',
      keycloakGroup: 'backstage-users',
      logger: { info: jest.fn() } as any,
      fetchFn: (() => json({}, 401)) as any,
    });
    await provider.connect({ applyMutation, refresh: jest.fn() });
    await expect(provider.run()).rejects.toThrow('HTTP 401');
    expect(applyMutation).not.toHaveBeenCalled();
  });
});
