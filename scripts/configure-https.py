#!/usr/bin/env python3
"""Restricted root-only Caddy configuration and safe local HTTPS repair."""
import datetime
import grp
import ipaddress
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile

BASE = pathlib.Path('/etc/caddy')
CONFIG = BASE / 'Caddyfile'
CADDY = '/usr/bin/caddy'
SYSTEMCTL = '/usr/bin/systemctl'
PROXY = 'reverse_proxy 127.0.0.1:3000'
ENCODE = 'encode zstd gzip'


def run(args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=45)
    if result.returncode:
        lines = (result.stderr or result.stdout or '').splitlines()
        important = [line for line in lines if 'error' in line.lower() or 'failed' in line.lower()]
        raise RuntimeError(' | '.join((important or lines)[-4:])[-1200:] or 'Command failed')
    return result.stdout


def valid_hostname(host):
    return (len(host) <= 253 and
            all(re.fullmatch(r'[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?', label)
                for label in host.split('.')))


def is_local_name(host):
    return host.lower().endswith('.local') and valid_hostname(host)


def ipv4(value):
    try:
        address = ipaddress.IPv4Address(value)
        if not (address.is_loopback or address.is_link_local or address.is_multicast or address.is_unspecified):
            return str(address)
    except (ValueError, TypeError):
        pass
    return None


def local_hostname():
    host = socket.gethostname().split('.')[0].lower() + '.local'
    if not is_local_name(host):
        raise ValueError('Invalid system hostname; Caddy configuration not changed.')
    return host


def lan_addresses():
    # iproute2 returns assigned IPv4 addresses, not IPs guessed from DNS.
    output = run(['ip', '-j', '-4', 'addr', 'show', 'up', 'scope', 'global'])
    addresses = set()
    for interface in json.loads(output):
        name = interface.get('ifname', '')
        # Avoid container-only bridges/veths; actual LAN bridges (e.g. br0) work.
        if name == 'lo' or name.startswith(('docker', 'veth', 'cni', 'virbr', 'br-')):
            continue
        for info in interface.get('addr_info', []):
            if info.get('family') == 'inet' and info.get('scope') == 'global':
                address = ipv4(info.get('local'))
                if address:
                    addresses.add(address)
    if not addresses:
        raise ValueError('No active LAN IPv4 address detected; Caddy configuration not changed.')
    return sorted(addresses, key=ipaddress.IPv4Address)


def active_lines(content):
    return [line.strip() for line in content.splitlines()
            if line.strip() and not line.lstrip().startswith('#')]


def classify_config(content):
    """Allow only stock or the exact simple local Orb proxy layouts.

    Reject public TLS, PEM, mixed sites, unknown directives and global options,
    even when a previous Orb management marker exists.
    Return (kind, existing local DNS aliases).
    """
    lines = active_lines(content)
    if lines == [':80 {', 'root * /usr/share/caddy', 'file_server', '}']:
        return 'stock', []
    if lines[:3] == ['{', 'auto_https disable_redirects', '}']:
        lines = lines[3:]
    aliases = []
    https_seen = http_seen = False
    while lines:
        start = lines.pop(0)
        if not start.endswith(' {'):
            return 'custom', []
        try:
            end = lines.index('}')
        except ValueError:
            return 'custom', []
        directives, lines = lines[:end], lines[end + 1:]
        if len(set(directives)) != len(directives):
            return 'custom', []
        site = start[:-2].strip()
        if site in ('http://:80', ':80'):
            if http_seen or set(directives) not in ({PROXY}, {PROXY, ENCODE}):
                return 'custom', []
            http_seen = True
            continue
        if https_seen or set(directives) not in ({PROXY, 'tls internal'}, {PROXY, 'tls internal', ENCODE}):
            return 'custom', []
        for raw in site.split(','):
            host = raw.strip()
            if host.startswith('https://'):
                host = host[len('https://'):]
            if host == ':443' or ipv4(host):
                continue
            if not is_local_name(host):
                return 'custom', []
            aliases.append(host.lower())
        https_seen = True
    return ('local', aliases) if https_seen else ('custom', [])


def local_content(host, addresses, aliases=()):
    names = list(dict.fromkeys([host] + list(aliases) + list(addresses)))
    sites = ', '.join('https://' + name for name in names)
    return ('# Managed by Orb Pi Network Monitor (local HTTP/HTTPS)\n'
            '{\n    auto_https disable_redirects\n}\n\n'
            f'{sites} {{\n    tls internal\n    {ENCODE}\n    {PROXY}\n}}\n\n'
            f'http://:80 {{\n    {PROXY}\n}}\n')


def apply_config(content):
    BASE.mkdir(exist_ok=True)
    if CONFIG.is_symlink() or (CONFIG.exists() and not CONFIG.is_file()):
        raise ValueError('Caddyfile is not a regular file; refusing to replace it.')
    with tempfile.NamedTemporaryFile(mode='w', dir=BASE, prefix='.orb-', delete=False) as f:
        f.write(content)
        staged = pathlib.Path(f.name)
    try:
        run([CADDY, 'fmt', '--overwrite', str(staged)])
        run([CADDY, 'validate', '--config', str(staged), '--adapter', 'caddyfile'])
        if CONFIG.exists() and staged.read_bytes() == CONFIG.read_bytes():
            run([SYSTEMCTL, 'enable', '--now', 'caddy'])
            # A previous interrupted run may have written the file but not applied it.
            run([SYSTEMCTL, 'reload', 'caddy'])
            return
        backup = None
        if CONFIG.exists():
            previous = CONFIG.stat()
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d%H%M%S%f')
            backup = BASE / ('Caddyfile.orb-backup-' + stamp)
            shutil.copy2(CONFIG, backup)
            os.chown(backup, previous.st_uid, previous.st_gid)
            print('Caddyfile backup: ' + str(backup))
        os.chown(staged, 0, grp.getgrnam('caddy').gr_gid)
        os.chmod(staged, 0o640)
        os.replace(staged, CONFIG)
        try:
            run([SYSTEMCTL, 'enable', '--now', 'caddy'])
            run([SYSTEMCTL, 'reload', 'caddy'])
        except Exception:
            if backup:
                # Restore the original content and ownership, retain the backup.
                with tempfile.NamedTemporaryFile(dir=BASE, prefix='.orb-restore-', delete=False) as f:
                    restore = pathlib.Path(f.name)
                try:
                    shutil.copy2(backup, restore)
                    os.chown(restore, previous.st_uid, previous.st_gid)
                    os.replace(restore, CONFIG)
                finally:
                    restore.unlink(missing_ok=True)
            else:
                CONFIG.unlink(missing_ok=True)
            try:
                run([SYSTEMCTL, 'reload', 'caddy'])
            except Exception as rollback_error:
                print('WARNING: Caddy rollback reload failed: ' + str(rollback_error), file=sys.stderr)
            raise
    finally:
        staged.unlink(missing_ok=True)


def repair_local():
    if not shutil.which('caddy'):
        print('Caddy not installed; local HTTP/HTTPS repair skipped. Run setup-https.sh if required.')
        return
    if CONFIG.is_symlink() or (CONFIG.exists() and not CONFIG.is_file()):
        print('Custom Caddyfile path detected; local repair skipped.')
        return
    kind, aliases = classify_config(CONFIG.read_text()) if CONFIG.exists() else ('stock', [])
    if kind == 'custom':
        print('Custom/public-certificate Caddyfile detected; local repair skipped to preserve it.')
        return
    host = local_hostname()
    addresses = lan_addresses()
    apply_config(local_content(host, addresses, aliases))
    (BASE / 'orb-monitor-managed').touch(mode=0o600, exist_ok=True)
    print('HTTP/HTTPS configured: ' + ', '.join('https://' + name for name in [host] + addresses))
    print('HTTP also available on port 80. Use HTTPS for passwords and administrator access.')


def main():
    if os.geteuid() != 0 or len(sys.argv) != 3:
        raise ValueError('root and exactly two arguments required')
    mode, host = sys.argv[1:]
    if mode == 'repair' and host == 'auto':
        repair_local()
        return
    if mode not in ('local', 'public'):
        raise ValueError('Unsupported certificate mode')
    if not valid_hostname(host):
        raise ValueError('Invalid hostname')
    if mode == 'local' and not is_local_name(host):
        raise ValueError('Local mode requires .local')
    if mode == 'public' and (is_local_name(host) or '.' not in host):
        raise ValueError('Public mode requires public FQDN')
    if not shutil.which('caddy'):
        raise ValueError('Install Caddy first: sudo apt install caddy')
    marker = BASE / 'orb-monitor-managed'
    if CONFIG.exists() and not marker.exists():
        if classify_config(CONFIG.read_text())[0] not in ('stock', 'local'):
            raise ValueError('Custom Caddyfile detected; refusing to overwrite it.')
    if mode == 'local':
        content = local_content(host, lan_addresses())
    else:
        content = f'{host} {{\n    {ENCODE}\n    {PROXY}\n}}\n'
    apply_config(content)
    marker.touch(mode=0o600, exist_ok=True)
    print('HTTPS proxy configured. Application port 3000 binding is unchanged.')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
