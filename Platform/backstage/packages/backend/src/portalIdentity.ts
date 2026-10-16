import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { stringifyEntityRef } from '@backstage/catalog-model';
import { AuthenticationError } from '@backstage/errors';
import {
  oidcAuthenticator,
  OidcAuthResult,
} from '@backstage/plugin-auth-backend-module-oidc-provider';
import {
  authProvidersExtensionPoint,
  AuthResolverContext,
  createOAuthProviderFactory,
  createSignInResolverFactory,
  OAuthAuthenticatorResult,
  SignInInfo,
} from '@backstage/plugin-auth-node';
import {
  identityKey,
  PortalRegistry,
  portalRegistryRef,
} from './portalRegistry';

export function createPortalSignInResolver(
  registry: PortalRegistry,
  issuer: string,
) {
  return async (
    info: SignInInfo<OAuthAuthenticatorResult<OidcAuthResult>>,
    ctx: AuthResolverContext,
  ) => {
    const claims = info.result.fullProfile.userinfo;
    const verified = info.result.fullProfile.tokenset.claims();
    if (
      !claims.sub ||
      typeof claims.sub !== 'string' ||
      claims.sub.length > 255 ||
      claims.sub !== verified.sub ||
      verified.iss !== issuer ||
      typeof verified.exp !== 'number' ||
      verified.exp <= Date.now() / 1000 ||
      claims.email_verified !== true ||
      typeof claims.email !== 'string' ||
      !claims.email ||
      claims.email.length > 254
    ) {
      throw new AuthenticationError(
        'Verified Keycloak subject, issuer and email are required',
      );
    }
    const { entity } = await ctx.findCatalogUser({
      filter: { kind: 'User', 'spec.profile.email': claims.email },
    });
    const entityRef = stringifyEntityRef(entity).toLowerCase();
    if (
      entity.kind.toLowerCase() !== 'user' ||
      /^user:[^/]+\/guest$/.test(entityRef)
    ) {
      throw new AuthenticationError('A non-guest catalog User is required');
    }
    const { ownershipEntityRefs } = await ctx.resolveOwnershipEntityRefs(
      entity,
    );
    const groups = ownershipEntityRefs.filter(
      ref => /^group:[^/]+\/.+/.test(ref) && !/^group:[^/]+\/guests$/.test(ref),
    );
    if (!groups.length)
      throw new AuthenticationError('A catalog owner group is required');
    const annotation = entity.metadata.annotations?.['portal.idp/keycloak-sub'];
    if (annotation && annotation !== claims.sub)
      throw new AuthenticationError(
        'Catalog subject binding does not match Keycloak',
      );
    // Admin status is supplied by the authenticated IdP, never from request input.
    const isAdmin =
      Array.isArray(claims.groups) &&
      claims.groups.includes('/platform-admins');
    const identity = { entityRef, issuer, subject: claims.sub, isAdmin };
    await registry.bindIdentity(identity);
    return ctx.issueToken({
      claims: {
        sub: entityRef,
        ent: ownershipEntityRefs,
        portal_identity: identityKey(identity),
      },
    });
  };
}

export default createBackendModule({
  pluginId: 'auth',
  moduleId: 'portal-oidc',
  register(reg) {
    reg.registerInit({
      deps: {
        providers: authProvidersExtensionPoint,
        registry: portalRegistryRef,
        config: coreServices.rootConfig,
      },
      async init({ providers, registry, config }) {
        providers.registerProvider({
          providerId: 'oidc',
          factory: createOAuthProviderFactory({
            authenticator: oidcAuthenticator,
            signInResolverFactories: {
              portalCatalogIdentity: createSignInResolverFactory({
                create: () =>
                  createPortalSignInResolver(
                    registry,
                    config.getString('portal.identity.issuer'),
                  ),
              }),
            },
          }),
        });
      },
    });
  },
});
