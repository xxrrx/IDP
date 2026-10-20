import { AuthenticationError } from '@backstage/errors';
import { createPortalSignInResolver } from './portalIdentity';

const issuer = 'https://portal.example/realms/backstage';

describe('portalCatalogIdentity', () => {
  it('rejects an expired verified ID token before catalog resolution', async () => {
    const registry = { bindIdentity: jest.fn() };
    const context = {
      findCatalogUser: jest.fn(),
      resolveOwnershipEntityRefs: jest.fn(),
      issueToken: jest.fn(),
    };
    const resolver = createPortalSignInResolver(registry as any, issuer);
    const info = {
      result: {
        fullProfile: {
          userinfo: {
            sub: 'disposable-subject',
            email: 'developer@example.test',
            email_verified: true,
          },
          tokenset: {
            claims: () => ({
              sub: 'disposable-subject',
              iss: issuer,
              exp: Math.floor(Date.now() / 1000) - 1,
            }),
          },
        },
      },
    };

    await expect(resolver(info as any, context as any)).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    expect(context.findCatalogUser).not.toHaveBeenCalled();
    expect(registry.bindIdentity).not.toHaveBeenCalled();
    expect(context.issueToken).not.toHaveBeenCalled();
  });
});
