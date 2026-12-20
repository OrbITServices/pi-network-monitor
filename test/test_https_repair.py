import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location(
    'configure_https', pathlib.Path(__file__).resolve().parents[1] / 'scripts/configure-https.py')
https = importlib.util.module_from_spec(spec)
spec.loader.exec_module(https)

OLD = 'pi-monitor1.local {\n    tls internal\n    encode zstd gzip\n    reverse_proxy 127.0.0.1:3000\n}\n'
STOCK = ':80 {\n root * /usr/share/caddy\n file_server\n}\n'


class HttpsRepairTests(unittest.TestCase):
    def test_legacy_and_generated_local_config_recognized(self):
        self.assertEqual(https.classify_config(OLD), ('local', ['pi-monitor1.local']))
        generated = https.local_content('pi-monitor2.local', ['192.168.99.49'])
        self.assertIn('auto_https disable_redirects', generated)
        self.assertIn('https://pi-monitor2.local, https://192.168.99.49 {', generated)
        self.assertIn('http://:80 {\n    reverse_proxy 127.0.0.1:3000', generated)
        self.assertEqual(https.classify_config(generated), ('local', ['pi-monitor2.local']))
        self.assertEqual(https.classify_config(STOCK), ('stock', []))

    def test_preserves_custom_public_pem_and_other_proxy_configuration(self):
        for config in [
            'monitor.example.com {\n reverse_proxy 127.0.0.1:3000\n}',
            OLD.replace('tls internal', 'tls /cert /key'),
            OLD + '\nexample.com {\n reverse_proxy 127.0.0.1:9000\n}',
            OLD.replace('encode zstd gzip', 'header X-Custom true'),
            OLD.replace('127.0.0.1:3000', '127.0.0.1:3001'),
            '{\n admin off\n}\n' + OLD
        ]:
            self.assertEqual(https.classify_config(config)[0], 'custom')

    def test_detects_actual_hostname_and_lan_ips(self):
        entries = [
            {'ifname':'eth0','addr_info':[{'family':'inet','scope':'global','local':'192.168.99.49'},
                                        {'family':'inet','scope':'global','local':'10.1.2.3'}]},
            {'ifname':'docker0','addr_info':[{'family':'inet','scope':'global','local':'172.17.0.1'}]},
            {'ifname':'wlan0','addr_info':[{'family':'inet','scope':'global','local':'169.254.2.1'}]}
        ]
        with patch.object(https.socket, 'gethostname', return_value='pi-monitor3.local'), \
             patch.object(https, 'run', return_value=json.dumps(entries)):
            self.assertEqual(https.local_hostname(), 'pi-monitor3.local')
            self.assertEqual(https.lan_addresses(), ['10.1.2.3','192.168.99.49'])
        with patch.object(https, 'run', return_value='[]'):
            with self.assertRaisesRegex(ValueError, 'No active LAN'):
                https.lan_addresses()

    def test_repair_replaces_stale_ip_and_keeps_local_name_alias(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            config = base/'Caddyfile'
            config.write_text(https.local_content('old-monitor.local',['192.168.1.100']))
            with patch.object(https, 'BASE', base), patch.object(https, 'CONFIG', config), \
                 patch.object(https.shutil, 'which', return_value='/usr/bin/caddy'), \
                 patch.object(https, 'local_hostname', return_value='pi-monitor1.local'), \
                 patch.object(https, 'lan_addresses', return_value=['192.168.99.49']), \
                 patch.object(https, 'apply_config') as apply:
                https.repair_local()
                content = apply.call_args.args[0]
                self.assertIn('https://pi-monitor1.local, https://old-monitor.local, https://192.168.99.49', content)
                self.assertNotIn('192.168.1.100', content)
                config.write_text('example.com {\n reverse_proxy 127.0.0.1:3000\n}')
                apply.reset_mock()
                https.repair_local()
                apply.assert_not_called()

    def test_validation_failure_and_reload_failure_preserve_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            config = base/'Caddyfile'
            config.write_text(OLD)
            new = https.local_content('pi-monitor1.local',['192.168.99.49'])
            with patch.object(https, 'BASE', base), patch.object(https,'CONFIG',config), \
                 patch.object(https.os, 'chown'), patch.object(https.grp, 'getgrnam',return_value=Mock(gr_gid=1)):
                def invalid(args):
                    if 'validate' in args:
                        raise RuntimeError('validation failed')
                with patch.object(https,'run',side_effect=invalid):
                    with self.assertRaisesRegex(RuntimeError,'validation failed'):
                        https.apply_config(new)
                self.assertEqual(config.read_text(), OLD)
                self.assertEqual(list(base.glob('Caddyfile.orb-backup-*')), [])
                reloaded = []
                def bad_reload(args):
                    if 'reload' in args:
                        reloaded.append(config.read_text())
                        if len(reloaded) == 1:
                            raise RuntimeError('reload failed')
                with patch.object(https, 'run', side_effect=bad_reload):
                    with self.assertRaisesRegex(RuntimeError,'reload failed'):
                        https.apply_config(new)
                self.assertEqual(reloaded, [new, OLD])
                self.assertEqual(config.read_text(), OLD)
                self.assertEqual(len(list(base.glob('Caddyfile.orb-backup-*'))), 1)

    def test_success_and_idempotent_repair(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            config = base/'Caddyfile'
            config.write_text(OLD)
            new = https.local_content('pi-monitor1.local',['192.168.99.49'])
            with patch.object(https, 'BASE', base), patch.object(https,'CONFIG',config), \
                 patch.object(https.os, 'chown'), patch.object(https.grp, 'getgrnam',return_value=Mock(gr_gid=1)), \
                 patch.object(https, 'run') as run:
                https.apply_config(new)
                self.assertEqual(config.read_text(), new)
                self.assertEqual(len(list(base.glob('Caddyfile.orb-backup-*'))), 1)
                https.apply_config(new)
                self.assertEqual(len(list(base.glob('Caddyfile.orb-backup-*'))), 1)
                self.assertEqual(run.call_args.args[0], [https.SYSTEMCTL,'reload','caddy'])


if __name__ == '__main__':
    unittest.main()
