# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Validate deployment configuration without starting containers or contacting a worker."""
import json
import os
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]


def configuration(environment=None, arguments=None):
    # Do not load local credentials or .env files into configuration tests.
    env = {key: os.environ[key] for key in ('PATH', 'HOME') if key in os.environ}
    command = [
        'docker', 'compose', '--env-file', '/dev/null',
        '-f', 'apps/agents/compose.yaml', '-f', 'apps/agents/compose.firecracker.yaml',
        *(arguments or []), 'config', '--format', 'json',
    ]
    result = subprocess.run(command, cwd=ROOT, env={**env, **(environment or {})},
                            capture_output=True, text=True, check=True, timeout=30)
    return json.loads(result.stdout)


class ComposeTests(unittest.TestCase):
    def test_defaults_keep_the_existing_matrix_domain_and_canonical_socket(self):
        config = configuration()
        self.assertEqual(config['name'], 'element-agents')
        environment = config['services']['agents']['environment']
        self.assertEqual(environment['MATRIX_SERVER_NAME'], 'clawdia-lab.local')
        self.assertEqual(environment['FIRECRACKER_LAB_SOCKET'], '/run/firecracker-lab/worker.sock')

    def test_distinct_project_names_isolate_both_default_volumes(self):
        configs = [
            configuration(),
            configuration({'ELEMENT_AGENTS_PROJECT_NAME': 'element-agents-review-a'}),
            configuration(arguments=['-p', 'element-agents-review-b']),
        ]
        self.assertEqual([config['name'] for config in configs],
                         ['element-agents', 'element-agents-review-a', 'element-agents-review-b'])
        for volume in ('agents-data', 'synapse-data'):
            names = []
            for config in configs:
                with self.subTest(project=config['name'], volume=volume):
                    entry = config['volumes'][volume]
                    self.assertEqual(entry['name'], config['name'] + '_' + volume)
                    self.assertFalse(entry.get('external', False))
                    names.append(entry['name'])
            self.assertEqual(len(set(names)), len(configs))

    def test_explicit_existing_volumes_and_socket_are_reused(self):
        config = configuration({
            'ELEMENT_AGENTS_STATE_VOLUME': 'clawdia-element-first-slice_agents-data',
            'ELEMENT_AGENTS_SYNAPSE_VOLUME': 'clawdia-element-first-slice_synapse-data',
            'ELEMENT_AGENTS_EXTERNAL_VOLUMES': 'true',
            'FIRECRACKER_LAB_SOCKET_DIR': '/run/clawdia-firecracker-lab',
        })
        for volume in ('agents-data', 'synapse-data'):
            self.assertEqual(config['volumes'][volume],
                             {'name': 'clawdia-element-first-slice_' + volume, 'external': True})
        bind = next(mount for mount in config['services']['agents']['volumes'] if mount['type'] == 'bind')
        self.assertEqual(bind['source'], '/run/clawdia-firecracker-lab')
        self.assertEqual(bind['target'], '/run/firecracker-lab')
        self.assertTrue(bind['read_only'])

    def test_canonical_allowlist_precedence_includes_an_explicit_empty_value(self):
        cases = [
            ({'CLAWDIA_ALLOWED_USERS': '@legacy:test'}, '@legacy:test'),
            ({'CLAWDIA_ALLOWED_USERS': '@legacy:test', 'ELEMENT_AGENTS_ALLOWED_USERS': ''}, ''),
            ({'CLAWDIA_ALLOWED_USERS': '@legacy:test', 'ELEMENT_AGENTS_ALLOWED_USERS': '@current:test'}, '@current:test'),
        ]
        for environment, expected in cases:
            with self.subTest(environment=environment):
                config = configuration(environment)
                self.assertEqual(config['services']['agents']['environment']['ELEMENT_AGENTS_ALLOWED_USERS'], expected)

    def test_anthropic_settings_are_forwarded_with_the_service_defaults(self):
        environment = configuration()['services']['agents']['environment']
        self.assertEqual(environment['PI_ANTHROPIC_AUTH'], 'api_key')
        self.assertEqual(environment['ANTHROPIC_API_KEY'], '')
        self.assertEqual(environment['ANTHROPIC_PROXY_URL'], 'http://anthropic-proxy:8788')
        self.assertEqual(environment['ANTHROPIC_PROXY_KEY'], '')
        self.assertNotIn('PI_ANTHROPIC_OAUTH_FILE', environment)
        explicit = {
            'PI_ANTHROPIC_AUTH': 'proxy',
            'ANTHROPIC_API_KEY': 'sk-ant-api03-compose-fixture',
            'ANTHROPIC_PROXY_URL': 'http://anthropic-proxy-lab:8788',
            'ANTHROPIC_PROXY_KEY': 'compose-fixture-proxy-key-0123456789abcdef',
        }
        environment = configuration(explicit)['services']['agents']['environment']
        for key, value in explicit.items():
            with self.subTest(key=key):
                self.assertEqual(environment[key], value)

    def test_model_tiers_delegation_and_artifacts_are_forwarded_and_off_by_default(self):
        environment = configuration()['services']['agents']['environment']
        for key in ('PI_MODEL_TIERS', 'ELEMENT_AGENTS_DELEGATION', 'ELEMENT_AGENTS_FACTORY_BINDINGS', 'ELEMENT_AGENTS_ARTIFACTS'):
            with self.subTest(key=key):
                self.assertEqual(environment[key], '')
        explicit = {
            'PI_MODEL_TIERS': '{"hard":"claude-sonnet-5-5","simple":"claude-sonnet-5-5"}',
            'ELEMENT_AGENTS_DELEGATION': '1',
            'ELEMENT_AGENTS_FACTORY_BINDINGS': '{"00000000-0000-4000-8000-000000000000":"principal"}',
            'ELEMENT_AGENTS_ARTIFACTS': '1',
        }
        environment = configuration(explicit)['services']['agents']['environment']
        for key, value in explicit.items():
            with self.subTest(key=key):
                self.assertEqual(environment[key], value)

    def test_anthropic_proxy_runs_only_with_its_profile_on_an_internal_network_with_its_own_volume(self):
        self.assertNotIn('anthropic-proxy', configuration()['services'])
        key = 'compose-fixture-proxy-key-0123456789abcdef'
        config = configuration({'ANTHROPIC_PROXY_KEY': key}, ['--profile', 'anthropic'])
        proxy = config['services']['anthropic-proxy']
        agents = config['services']['agents']
        self.assertEqual(proxy['environment']['ANTHROPIC_PROXY_KEY'], key)
        self.assertEqual(agents['environment']['ANTHROPIC_PROXY_KEY'], key)
        self.assertNotIn('ports', proxy)
        self.assertEqual(proxy['stop_grace_period'], '45s')
        self.assertEqual(set(proxy['networks']), {'anthropic-internal', 'anthropic-egress'})
        self.assertIn('anthropic-internal', agents['networks'])
        self.assertIn('default', agents['networks'])
        self.assertNotIn('anthropic-internal', config['services']['synapse'].get('networks', {}))
        self.assertTrue(config['networks']['anthropic-internal']['internal'])
        [mount] = proxy['volumes']
        self.assertEqual((mount['source'], mount['target']), ('anthropic-proxy-data', '/data'))
        self.assertEqual(config['volumes']['anthropic-proxy-data']['name'], 'element-agents_anthropic-proxy-data')
        self.assertNotIn('anthropic-proxy-data', [m['source'] for m in agents['volumes'] if m['type'] == 'volume'])

if __name__ == '__main__':
    unittest.main()
