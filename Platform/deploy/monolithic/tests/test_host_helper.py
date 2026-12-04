"""Exercise the real host helper against a private fake Docker CLI."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


@unittest.skipUnless(os.getuid() == 0, 'host helper requires root-owned allocations')
class DockerAvailabilityTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mono-host-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        allocation = self.root / 'orders'
        allocation.mkdir(mode=0o700)
        (allocation / 'deploy.conf').write_text(
            'MONO_IMAGE_REPO=docker.io/platform/orders\n'
            'MONO_HOST_PORT=18081\nMONO_DOCKER_NETWORK=bridge\n'
        )
        docker = self.root / 'docker'
        docker.write_text('''#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALL_LOG"
if [[ "$*" == 'network inspect bridge' ]]; then exit 0; fi
if [[ "$1 $2" == 'container ls' ]]; then
  if [[ $DOCKER_MODE == unavailable ]]; then exit 1; fi
  if [[ $DOCKER_MODE == inspect-error ]]; then echo abc123; fi
  exit 0
fi
if [[ "$1 $2" == 'container inspect' ]]; then exit 1; fi
echo 'Unexpected Docker command' >&2
exit 1
''')
        docker.chmod(0o700)
        self.env = {
            **os.environ,
            'PATH': f'{self.root}:{os.environ["PATH"]}',
            'MONO_LOCAL_TEST': '1',
            'MONO_TEST_CONFIG_ROOT': str(self.root),
            'CALL_LOG': str(self.root / 'calls'),
        }
        self.helper = Path(__file__).resolve().parents[1] / 'host-helper.sh'

    def invoke(self, mode, *args):
        return subprocess.run(
            ['bash', str(self.helper), *args],
            env={**self.env, 'DOCKER_MODE': mode},
            capture_output=True, text=True, timeout=5,
        )

    def test_daemon_outage_does_not_report_absent(self):
        result = self.invoke('unavailable', 'status', 'orders')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertIn('Docker host unavailable', result.stderr)

    def test_empty_successful_inventory_reports_absent(self):
        result = self.invoke('absent', 'status', 'orders')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['state'], 'absent')

    def test_deploy_stops_before_mutation_when_daemon_unavailable(self):
        result = self.invoke('unavailable', 'orders', 'sha256:' + 'b' * 64, 'a' * 40)
        self.assertNotEqual(result.returncode, 0)
        calls = (self.root / 'calls').read_text().splitlines()
        self.assertFalse(any(call.startswith(('run ', 'rm ', 'pull ')) for call in calls))
        self.assertIn('Docker host unavailable', result.stderr)


FAKE_DOCKER = r"""#!/usr/bin/env bash
# Minimal Docker for full deploy runs. State: $STATE_DIR/{sha,envsha}.
printf '%s\n' "$*" >> "$CALL_LOG"
case "$1 $2" in
  'network inspect') exit 0 ;;
  'container ls') [[ -f $STATE_DIR/sha ]] && echo c0ffee; exit 0 ;;
  'image inspect') echo '["platform/orders@sha256:'"$(printf 'b%.0s' {1..64})"'"]'; exit 0 ;;
  'rm -f') rm -f "$STATE_DIR/sha" "$STATE_DIR/envsha"; exit 0 ;;
esac
if [[ $1 == inspect ]]; then
  case "$3" in
    *mono.managed*) echo true ;;
    *mono.source-sha*) cat "$STATE_DIR/sha" ;;
    *mono.runtime-env-sha*) cat "$STATE_DIR/envsha" 2>/dev/null || echo '<no value>' ;;
    *'.Image'*) echo "sha256:$(printf 'd%.0s' {1..64})" ;;
  esac
  exit 0
fi
if [[ $1 == run ]]; then
  shift
  while [[ $# -gt 1 ]]; do
    case $1 in
      --label) case $2 in
          mono.source-sha=*) echo "${2#*=}" > "$STATE_DIR/sha" ;;
          mono.runtime-env-sha=*) echo "${2#*=}" > "$STATE_DIR/envsha" ;;
        esac; shift ;;
      --env-file) echo "$2" > "$STATE_DIR/envfile-path"; cp "$2" "$STATE_DIR/envfile-content"; shift ;;
    esac
    shift
  done
  exit 0
fi
echo "Unexpected Docker command: $*" >&2
exit 1
"""

FAKE_CURL = r"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ['CURL_LOG'], 'a') as log:
    log.write(json.dumps(args) + '\n')
url = [a for a in args if a.startswith('http')][-1]
out = args[args.index('-o') + 1] if '-o' in args else None
state = os.environ['STATE_DIR']
mode = os.environ.get('VAULT_MODE', 'ok')
if ':18081/' in url:
    if url.endswith('/health'):
        print('{"status":"ok"}')
    else:
        sha = open(os.path.join(state, 'sha')).read().strip()
        print(json.dumps({'version': sha}))
    sys.exit(0)
code, body = 500, {}
if url.endswith('/v1/auth/approle/login'):
    req = json.loads(sys.stdin.read())
    if req.get('role_id') == 'role-1234' and req.get('secret_id') == 'secret-5678':
        code, body = 200, {'auth': {'client_token': 'hvs.TESTTOKEN'}}
    else:
        code = 400
    if mode == 'sealed':
        code, body = 503, {'errors': ['Vault is sealed']}
elif url.endswith('/v1/auth/token/revoke-self'):
    code = 204
    open(os.path.join(state, 'revoked'), 'w').write('yes')
elif '/v1/kv/data/apps/mono/' in url:
    header = open(args[args.index('-H') + 1][1:]).read()
    if 'hvs.TESTTOKEN' not in header:
        code = 403
    elif mode == 'missing':
        code = 404
    else:
        data = json.loads(os.environ.get('VAULT_DATA', '{}'))
        code, body = 200, {'data': {'data': data}}
if out:
    with open(out, 'w') as f:
        json.dump(body, f)
if '-w' in args:
    sys.stdout.write(str(code))
sys.exit(0)
"""


@unittest.skipUnless(os.getuid() == 0, 'host helper requires root-owned allocations')
class RuntimeSecretsTest(unittest.TestCase):
    SHA = 'a' * 40
    DIGEST = 'sha256:' + 'b' * 64

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mono-runtime-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o755)
        self.state = self.root / 'state'
        self.state.mkdir()
        allocation = self.root / 'orders'
        allocation.mkdir(mode=0o755)
        self.conf = allocation / 'deploy.conf'
        self.write_conf('MONO_RUNTIME_SECRETS=vault\nMONO_VAULT_ADDR=http://vault.test:8200\n')
        creds = self.root / 'creds'
        creds.mkdir(mode=0o750)
        for name, value in (('role-id', 'role-1234'), ('secret-id', 'secret-5678')):
            path = creds / f'mono-runtime.{name}'
            path.write_text(value + '\n')
            path.chmod(0o640)
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        for name, body in (('docker', FAKE_DOCKER), ('curl', FAKE_CURL)):
            (bin_dir / name).write_text(body)
            (bin_dir / name).chmod(0o755)
        self.env = {
            **os.environ,
            'PATH': f'{bin_dir}:{os.environ["PATH"]}',
            'MONO_LOCAL_TEST': '1',
            'MONO_TEST_CONFIG_ROOT': str(self.root),
            'MONO_TEST_VAULT_CRED_DIR': str(creds),
            'CALL_LOG': str(self.root / 'calls'),
            'CURL_LOG': str(self.root / 'curl'),
            'STATE_DIR': str(self.state),
            'TMPDIR': str(self.root),
        }
        self.helper = Path(__file__).resolve().parents[1] / 'host-helper.sh'

    def write_conf(self, extra):
        self.conf.write_text(
            'MONO_IMAGE_REPO=docker.io/platform/orders\n'
            'MONO_HOST_PORT=18081\nMONO_DOCKER_NETWORK=bridge\n' + extra
        )
        self.conf.chmod(0o644)

    def deploy(self, data=None, mode='ok', sha=None):
        env = {**self.env, 'VAULT_MODE': mode, 'VAULT_DATA': json.dumps(data or {})}
        for name in ('calls', 'curl'):
            (self.root / name).unlink(missing_ok=True)
        for name in ('envfile-path', 'envfile-content', 'revoked'):
            (self.state / name).unlink(missing_ok=True)
        return subprocess.run(
            ['bash', str(self.helper), 'orders', self.DIGEST, sha or self.SHA],
            env=env, capture_output=True, text=True, timeout=60,
        )

    def calls(self):
        path = self.root / 'calls'
        return path.read_text().splitlines() if path.exists() else []

    def mutations(self):
        return [c for c in self.calls() if c.startswith(('run ', 'rm ', 'pull '))]

    def test_disabled_allocation_keeps_previous_behaviour(self):
        self.write_conf('')
        result = self.deploy({'LOG_LEVEL': 'info'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / 'curl').read_text().count('/v1/'))
        self.assertFalse((self.state / 'envfile-path').exists())
        self.assertEqual((self.state / 'envsha').read_text().strip(), 'none')

    def test_variables_reach_container_through_temporary_env_file(self):
        result = self.deploy({'LOG_LEVEL': 'info', 'DB_PASSWORD': 'p=ss word#1'})
        self.assertEqual(result.returncode, 0, result.stderr)
        content = (self.state / 'envfile-content').read_text().splitlines()
        self.assertEqual(sorted(content), ['DB_PASSWORD=p=ss word#1', 'LOG_LEVEL=info'])
        self.assertRegex((self.state / 'envsha').read_text().strip(), r'^[0-9a-f]{64}$')
        env_path = Path((self.state / 'envfile-path').read_text().strip())
        self.assertFalse(env_path.exists(), 'env file must be removed after deploy')
        self.assertFalse(env_path.parent.exists(), 'work dir must be removed after deploy')
        self.assertTrue((self.state / 'revoked').exists(), 'Vault token must be revoked')
        curl_log = (self.root / 'curl').read_text()
        for secret in ('hvs.TESTTOKEN', 'secret-5678', 'role-1234', 'p=ss word#1'):
            self.assertNotIn(secret, curl_log, f'{secret} leaked into curl arguments')
            self.assertNotIn(secret, '\n'.join(self.calls()), f'{secret} leaked into docker arguments')
            self.assertNotIn(secret, result.stdout + result.stderr)

    def test_missing_vault_entry_deploys_without_env_file(self):
        result = self.deploy(mode='missing')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.state / 'envfile-path').exists())
        self.assertEqual((self.state / 'envsha').read_text().strip(), 'none')

    def test_sealed_vault_keeps_existing_container(self):
        self.assertEqual(self.deploy({'LOG_LEVEL': 'info'}).returncode, 0)
        result = self.deploy({'LOG_LEVEL': 'debug'}, mode='sealed', sha='c' * 40)
        self.assertEqual(result.returncode, 1)
        self.assertIn('existing container retained', result.stderr)
        self.assertEqual(self.mutations(), [])
        self.assertEqual((self.state / 'sha').read_text().strip(), self.SHA)

    def test_invalid_variables_are_rejected_before_docker(self):
        cases = {
            'reserved variable name: PORT': {'PORT': '1'},
            'invalid variable name: lower': {'lower': 'x'},
            'value of MULTI contains a line break': {'MULTI': 'a\nb'},
            'value of NUM is not a string': {'NUM': 5},
            'more than 64': {f'K{i}': 'v' for i in range(65)},
        }
        for message, data in cases.items():
            with self.subTest(message):
                result = self.deploy(data)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(message, result.stderr)
                self.assertEqual(self.mutations(), [])

    def test_changed_variables_redeploy_same_release(self):
        self.assertEqual(self.deploy({'LOG_LEVEL': 'info'}).returncode, 0)
        same = self.deploy({'LOG_LEVEL': 'info'})
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertIn('Already healthy', same.stdout)
        self.assertEqual(self.mutations(), [])
        changed = self.deploy({'LOG_LEVEL': 'debug'})
        self.assertEqual(changed.returncode, 0, changed.stderr)
        self.assertIn('Deploy healthy', changed.stdout)
        self.assertTrue(any(c.startswith('run ') for c in self.calls()))
        self.assertEqual((self.state / 'envfile-content').read_text().strip(), 'LOG_LEVEL=debug')

    def test_unknown_mode_and_writable_credentials_fail_closed(self):
        self.write_conf('MONO_RUNTIME_SECRETS=plain\n')
        self.assertEqual(self.deploy().returncode, 2)
        self.write_conf('MONO_RUNTIME_SECRETS=vault\n')
        Path(self.env['MONO_TEST_VAULT_CRED_DIR'], 'mono-runtime.secret-id').chmod(0o666)
        result = self.deploy({'A': 'b'})
        self.assertEqual(result.returncode, 1)
        self.assertIn('credentials writable', result.stderr)
        self.assertEqual(self.mutations(), [])


if __name__ == '__main__':
    unittest.main()
