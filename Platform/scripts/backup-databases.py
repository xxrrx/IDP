#!/usr/bin/env python3
"""Private custom-format database backups; no database credentials in arguments."""
import hashlib
import os
from pathlib import Path
import subprocess
from datetime import datetime, timezone

PLATFORM = Path(__file__).resolve().parents[1]


def main():
    target = PLATFORM / '.backups' / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    target.mkdir(parents=True, mode=0o700)
    os.chmod(target.parent, 0o700)
    for database, user_var, password_var in [
        ('backstage', 'BACKSTAGE_DB_USER', 'BACKSTAGE_DB_PASSWORD'),
        ('keycloak', 'KEYCLOAK_DB_USER', 'KEYCLOAK_DB_PASSWORD'),
    ]:
        path = target / (database + '.dump')
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            subprocess.run(['docker', 'compose', 'exec', '-T', 'postgres', 'sh', '-c',
                'export PGPASSWORD="$' + password_var + '"; exec pg_dump -U "$' + user_var + '" -d ' + database + ' -Fc'],
                cwd=PLATFORM, stdout=stream, stderr=subprocess.DEVNULL, check=True)
        print(database + ': saved privately; sha256=' + hashlib.sha256(path.read_bytes()).hexdigest())
    print('Backup directory: ' + str(target))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        raise SystemExit('Backup failed: ' + type(error).__name__ + '; inspect private backup directory') from None
