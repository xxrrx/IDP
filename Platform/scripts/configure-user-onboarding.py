#!/usr/bin/env python3
"""Idempotently enable one-step developer onboarding.

After this runs once, an admin only creates the user in Keycloak (realm
`backstage`, email verified). Keycloak puts every new user into the default
group `backstage-users`, and Backstage mirrors that group into catalog Users
within about a minute. No org.yaml edit, Git review or restart is needed.

It configures:
  * group `backstage-users` and makes it a realm default group;
  * confidential client `backstage-catalog-sync` with a service account that
    may only view/query users and groups (no write roles);
  * KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET in .env if not already set (backup kept).

It never prints tokens or secrets. Recreate Backstage afterwards:
  docker compose up -d backstage
"""
import json
import os
from pathlib import Path
import shutil
import time
import urllib.error
import urllib.parse
import urllib.request

PLATFORM = Path(__file__).resolve().parents[1]
ENV = PLATFORM / '.env'
REALM = 'backstage'
GROUP = 'backstage-users'
CLIENT_ID = 'backstage-catalog-sync'
READ_ROLES = ['view-users', 'query-users', 'query-groups']


def private_env():
    values = {}
    for line in ENV.read_text().splitlines():
        if line.strip() and not line.lstrip().startswith('#') and '=' in line:
            key, value = line.split('=', 1)
            values[key] = value.strip().strip('"\'')
    return values


def main():
    env = private_env()
    origin = os.environ.get('KEYCLOAK_LOCAL_URL', 'http://127.0.0.1:8081')
    token_data = urllib.parse.urlencode({
        'grant_type': 'password', 'client_id': 'admin-cli',
        'username': env['KEYCLOAK_ADMIN_USER'], 'password': env['KEYCLOAK_ADMIN_PASSWORD'],
    }).encode()
    with urllib.request.urlopen(urllib.request.Request(
            origin + '/realms/master/protocol/openid-connect/token', data=token_data), timeout=15) as response:
        token = json.load(response)['access_token']

    def api(path, method='GET', body=None):
        request = urllib.request.Request(
            origin + '/admin/realms/' + REALM + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = response.read()
            return json.loads(payload) if payload else None

    # 1. Group + realm default group.
    def find_group():
        return [g for g in api('/groups?search=' + GROUP + '&exact=true') if g['name'] == GROUP]
    groups = find_group()
    if not groups:
        api('/groups', 'POST', {'name': GROUP})
        groups = find_group()
    group_id = groups[0]['id']
    if not any(g['id'] == group_id for g in api('/default-groups')):
        api('/default-groups/' + group_id, 'PUT')
    print(f'Group {GROUP} exists and is a realm default group')

    # 2. Read-only service-account client.
    clients = api('/clients?clientId=' + CLIENT_ID)
    if not clients:
        api('/clients', 'POST', {
            'clientId': CLIENT_ID, 'name': 'Backstage catalog user mirror',
            'enabled': True, 'protocol': 'openid-connect', 'publicClient': False,
            'clientAuthenticatorType': 'client-secret', 'serviceAccountsEnabled': True,
            'standardFlowEnabled': False, 'implicitFlowEnabled': False,
            'directAccessGrantsEnabled': False, 'frontchannelLogout': False,
        })
        clients = api('/clients?clientId=' + CLIENT_ID)
    client = clients[0]
    if not client.get('serviceAccountsEnabled') or client.get('publicClient'):
        raise RuntimeError('Existing catalog sync client is not a confidential service account')
    service_user = api('/clients/' + client['id'] + '/service-account-user')
    management = api('/clients?clientId=realm-management')[0]
    wanted = [api('/clients/' + management['id'] + '/roles/' + name) for name in READ_ROLES]
    mapped = {r['name'] for r in api('/users/' + service_user['id'] + '/role-mappings/clients/' + management['id'])}
    missing = [r for r in wanted if r['name'] not in mapped]
    if missing:
        api('/users/' + service_user['id'] + '/role-mappings/clients/' + management['id'], 'POST', missing)
    extra = mapped - set(READ_ROLES)
    if extra:
        raise RuntimeError('Catalog sync service account has unexpected roles: ' + ', '.join(sorted(extra)))
    print(f'Client {CLIENT_ID} has read-only roles: ' + ', '.join(READ_ROLES))

    # 3. Secret into .env only when absent.
    if not env.get('KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET'):
        secret = api('/clients/' + client['id'] + '/client-secret')['value']
        backup = ENV.with_name('.env.bak.' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()))
        shutil.copy2(ENV, backup)
        lines = [line for line in ENV.read_text().splitlines()
                 if not line.startswith('KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET=')]
        lines.append('KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET=' + secret)
        ENV.write_text('\n'.join(lines) + '\n')
        print(f'Wrote KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET to .env (backup {backup.name})')
    else:
        print('KEYCLOAK_CATALOG_SYNC_CLIENT_SECRET already set; unchanged')
    print('Next: docker compose up -d backstage')


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as error:
        raise SystemExit('Keycloak administration failed: HTTP ' + str(error.code)) from None
    except Exception as error:
        raise SystemExit('Onboarding configuration failed: ' + type(error).__name__ + ': ' + str(error)[:200]) from None
