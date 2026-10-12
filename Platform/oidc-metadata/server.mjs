import http from 'node:http';

const metadataUrl =
  process.env.KEYCLOAK_METADATA_URL ??
  'http://keycloak:8080/realms/backstage/.well-known/openid-configuration';
const metadataPath = '/realms/backstage/.well-known/openid-configuration';

// Keycloak 26 advertises revocation on the browser hostname even with a dynamic
// backchannel. Preserve issuer/login URLs and route only server-side revocation
// through the same internal origin used for discovery.
export function withInternalRevocation(metadata, upstreamUrl) {
  const endpoint = new URL(metadata.revocation_endpoint);
  const upstream = new URL(upstreamUrl);
  endpoint.protocol = upstream.protocol;
  endpoint.host = upstream.host;
  return { ...metadata, revocation_endpoint: endpoint.toString() };
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://metadata.local').pathname;
  if (req.method !== 'GET' || (path !== metadataPath && path !== '/healthz')) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  try {
    const response = await fetch(metadataUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Upstream metadata unavailable');
    const metadata = withInternalRevocation(await response.json(), metadataUrl);
    if (path === '/healthz') {
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(metadata));
  } catch {
    res.writeHead(502).end(JSON.stringify({ error: 'Keycloak metadata unavailable' }));
  }
});

server.listen(8080, '0.0.0.0');
process.on('SIGTERM', () => server.close());
