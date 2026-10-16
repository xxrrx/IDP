#!/usr/bin/env python3
"""Idempotently add the Backstage groups mapper and configured bootstrap admin.

Reads private credentials locally. It never changes other users or prints tokens.
Realm import does not update existing realms, so run this on existing installations.
"""
import json
import os
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

PLATFORM = Path(__file__).resolve().parents[1]


def private_env():
    values = {}
    for line in (PLATFORM / '.env').read_text().splitlines():
        if line.strip() and not line.lstrip().startswith('#') and '=' in line:
            key, value = line.split('=', 1)
            values[key] = value.strip().strip('\"\'')
    return values


def main():
    env = private_env()
    origin = 'http://127.0.0.1:8081'
    token_data = urllib.parse.urlencode({
        'grant_type': 'password', 'client_id': 'admin-cli',
        'username': env['KEYCLOAK_ADMIN_USER'], 'password': env['KEYCLOAK_ADMIN_PASSWORD'],
    }).encode()
    with urllib.request.urlopen(urllib.request.Request(origin + '/realms/master/protocol/openid-connect/token', data=token_data), timeout=15) as response:
        token = json.load(response)['access_token']

    def api(path, method='GET', body=None):
        request = urllib.request.Request(origin + '/admin/realms/backstage' + path,
            method=method, data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = response.read()
            return json.loads(payload) if payload else None

    clients = api('/clients?clientId=backstage')
    if len(clients) != 1:
        raise RuntimeError('Expected exactly one Backstage client')
    client = clients[0]
    before = api('/clients/' + client['id'])
    backup_dir = PLATFORM / '.secrets'
    backup_dir.mkdir(mode=0o700, exist_ok=True)
    backup = backup_dir / 'backstage-client-before-thuc.json'
    if not backup.exists():
        fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump(before, stream)
    mapper = {'name': 'groups', 'protocol': 'openid-connect',
        'protocolMapper': 'oidc-group-membership-mapper', 'config': {
            'full.path': 'true', 'id.token.claim': 'true', 'access.token.claim': 'true',
            'userinfo.token.claim': 'true', 'claim.name': 'groups'}}
    matching = [m for m in api('/clients/' + client['id'] + '/protocol-mappers/models') if m['name'] == 'groups']
    if matching:
        mapper['id'] = matching[0]['id']
        api('/clients/' + client['id'] + '/protocol-mappers/models/' + mapper['id'], 'PUT', mapper)
    else:
        api('/clients/' + client['id'] + '/protocol-mappers/models', 'POST', mapper)
    groups = [g for g in api('/groups?search=platform-admins&exact=true') if g['name'] == 'platform-admins']
    if not groups:
        api('/groups', 'POST', {'name': 'platform-admins'})
        groups = [g for g in api('/groups?search=platform-admins&exact=true') if g['name'] == 'platform-admins']
    users = api('/users?exact=true&username=' + urllib.parse.quote(env['KEYCLOAK_BACKSTAGE_USER'], safe=''))
    if len(users) != 1 or users[0].get('email') != 'backstage@local.test' or not users[0].get('enabled'):
        raise RuntimeError('Configured bootstrap administrator identity was not verified')
    api('/users/' + users[0]['id'] + '/groups/' + groups[0]['id'], 'PUT')
    print('Backstage groups mapper configured; configured bootstrap administrator membership verified. Private client backup preserved.')


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as error:
        raise SystemExit('Keycloak administration failed: HTTP ' + str(error.code)) from None
    except Exception as error:
        raise SystemExit('Keycloak configuration failed: ' + type(error).__name__) from None
