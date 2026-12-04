"""Exercise automatic Monolithic allocation through the real helper."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.getuid() == 0, 'allocator requires root-owned allocations')
class AllocateTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='mono-alloc-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'apps'
        self.root.mkdir(mode=0o755)
        self.settings = Path(self.temp.name) / 'allocator.conf'
        self.write_settings(port_min=41000, port_max=41003)
        existing = self.root / 'existing'
        existing.mkdir(mode=0o755)
        (existing / 'deploy.conf').write_text(
            'MONO_IMAGE_REPO=docker.io/platform/existing\n'
            'MONO_HOST_PORT=41000\nMONO_DOCKER_NETWORK=bridge\nMONO_VOLUME_NAME=none\n')
        self.env = {
            **os.environ,
            'MONO_LOCAL_TEST': '1',
            'MONO_TEST_CONFIG_ROOT': str(self.root),
            'MONO_TEST_ALLOCATOR_CONF': str(self.settings),
            'MONO_TEST_ALLOCATOR': str(HERE / 'allocate.sh'),
        }
        self.env.pop('SUDO_USER', None)

    def write_settings(self, port_min, port_max, limit=200, extra=''):
        self.settings.write_text(
            f'MONO_IMAGE_ACCOUNT=platform\nMONO_PORT_MIN={port_min}\n'
            f'MONO_PORT_MAX={port_max}\nMONO_DOCKER_NETWORK=bridge\n'
            f'MONO_MAX_ALLOCATIONS={limit}\n{extra}')
        self.settings.chmod(0o644)

    def allocate(self, service, busy=''):
        return subprocess.run(
            ['bash', str(HERE / 'host-helper.sh'), 'allocate', service],
            env={**self.env, 'MONO_TEST_BUSY_PORTS': busy},
            capture_output=True, text=True, timeout=10)

    def test_allocates_next_free_port_skipping_listening_ports(self):
        result = self.allocate('orders', busy='41001')
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report, {'state': 'allocated', 'created': True, 'port': 41002,
            'imageRepository': 'docker.io/platform/orders', 'network': 'bridge'})
        config = self.root / 'orders' / 'deploy.conf'
        self.assertEqual(config.stat().st_uid, 0)
        self.assertEqual(oct(config.stat().st_mode & 0o777), '0o644')
        self.assertIn('MONO_HOST_PORT=41002\n', config.read_text())

    def test_runtime_secrets_mode_is_written_only_when_enabled(self):
        self.allocate('plain')
        self.assertNotIn('MONO_RUNTIME_SECRETS', (self.root / 'plain' / 'deploy.conf').read_text())
        self.write_settings(port_min=41000, port_max=41003, extra='MONO_RUNTIME_SECRETS=vault\n')
        result = self.allocate('withvault')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('MONO_RUNTIME_SECRETS=vault\n', (self.root / 'withvault' / 'deploy.conf').read_text())
        self.write_settings(port_min=41000, port_max=41003, extra='MONO_RUNTIME_SECRETS=plain\n')
        bad = self.allocate('badmode')
        self.assertNotEqual(bad.returncode, 0)
        self.assertFalse((self.root / 'badmode').exists())

    def test_is_idempotent(self):
        first = json.loads(self.allocate('orders').stdout)
        second = json.loads(self.allocate('orders').stdout)
        self.assertTrue(first['created'])
        self.assertFalse(second['created'])
        self.assertEqual(first['port'], second['port'])

    def test_allocation_replaces_unallocated_state(self):
        before = subprocess.run(['bash', str(HERE / 'host-helper.sh'), 'status', 'orders'],
            env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(json.loads(before.stdout)['state'], 'unallocated')
        self.allocate('orders')
        self.assertTrue((self.root / 'orders' / 'deploy.conf').is_file())

    def test_range_exhaustion_fails_without_writing(self):
        self.write_settings(port_min=41000, port_max=41001)
        result = self.allocate('orders', busy='41001')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('No free port', result.stderr)
        self.assertFalse((self.root / 'orders').exists())

    def test_allocation_limit(self):
        self.write_settings(port_min=41000, port_max=41003, limit=1)
        result = self.allocate('orders')
        self.assertIn('Allocation limit reached', result.stderr)

    def test_rejects_invalid_names_and_writable_settings(self):
        for name in ['../etc', 'Orders', 'a--b', 'x;id', 'orders-']:
            self.assertNotEqual(self.allocate(name).returncode, 0, name)
        self.settings.chmod(0o666)
        result = self.allocate('orders')
        self.assertIn('Allocator settings invalid', result.stderr)

    def test_deploy_key_cannot_allocate(self):
        result = subprocess.run(['bash', str(HERE / 'host-helper.sh'), '--ssh'],
            env={**self.env, 'SSH_ORIGINAL_COMMAND': 'allocate orders'},
            capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Invalid deployment request', result.stderr)
        self.assertFalse((self.root / 'orders').exists())

    def test_control_key_cannot_deploy(self):
        result = subprocess.run(['bash', str(HERE / 'host-helper.sh'), '--ssh-control'],
            env={**self.env, 'SSH_ORIGINAL_COMMAND': 'deploy orders sha256:' + 'b' * 64 + ' ' + 'a' * 40},
            capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Invalid control request', result.stderr)


if __name__ == '__main__':
    unittest.main()
