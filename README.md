# Pi Network Monitor

Lightweight Raspberry Pi network monitor.

## Features

- Network discovery using `arp-scan` where available
- Manual device add
- Monitor/unmonitor selected devices
- Ping checks
- Offline and recovery alerts
- SMTP email alerts
- Alert history
- SQLite database
- Systemd service
- Git-friendly update script

## Recommended hardware

- Raspberry Pi 3B+ minimum for client sites
- Raspberry Pi 4 or 5 preferred
- Wired Ethernet strongly recommended

## Install on Raspberry Pi OS Lite

```bash
sudo apt update
sudo apt install -y git nodejs npm arp-scan iputils-ping

cd /opt
sudo git clone https://github.com/YOURORG/pi-network-monitor.git
sudo chown -R $USER:$USER /opt/pi-network-monitor
cd /opt/pi-network-monitor

cp .env.example .env
nano .env

chmod +x install.sh update.sh
./install.sh
```

Open:

```text
http://PI-IP:3000
```

## Enable system service

```bash
sudo cp systemd/pi-network-monitor.service /etc/systemd/system/pi-network-monitor.service
sudo systemctl daemon-reload
sudo systemctl enable pi-network-monitor
sudo systemctl start pi-network-monitor
sudo systemctl status pi-network-monitor
```

## Update from Git

```bash
cd /opt/pi-network-monitor
git pull --ff-only origin main && bash update.sh
```

The first pull installs the updated updater itself. On subsequent releases
`bash update.sh` is sufficient.

The updater restarts the monitor and repairs the standard local Caddy setup
when Caddy is installed. It detects the Pi's current short hostname and active
LAN IPv4 addresses, generates internal TLS certificates for the detected host
and IPs, and serves HTTP on port 80 and HTTPS on port 443, both proxying to
`127.0.0.1:3000`. Existing local DNS aliases are retained. A later run refreshes
the IP list if DHCP has changed it.

The Caddyfile is validated before replacement, backed up, and restored if the
reload fails. Custom/multi-site Caddyfiles, public certificates and manually
supplied PEM certificates are left alone. The updater does not alter firewall
rules, Node's bind address, or existing monitoring data. When Caddy is absent
it reports that the repair was skipped. Make sure your LAN permits TCP 80 and
443, and trust Caddy's internal CA on administrator PCs if needed. HTTP does
not encrypt passwords; use HTTPS for sign-in and administration.

To test the HTTPS repair logic without changing the host's Caddy setup:
`python3 -m unittest discover -s test -p 'test_https_repair.py'`.

## Notes

Keep `.env` out of Git. Use `.env.example` for safe defaults only.


## Dashboard authentication

All dashboard pages (Dashboard, Devices, Alerts, Settings and CSV tools) and
device/settings mutations require an administrator session. Sign in using the
same credentials previously used for Advanced Settings and WordPress Reporting.
No password reset is required. Change the credentials under
Settings → Configure WordPress Reporting → Change Administrator Login.

The session is stored in a site-wide HttpOnly, SameSite cookie (Secure when
using HTTPS), locks after 15 minutes of inactivity, and expires after eight
hours or when the service restarts. The sidebar Log out button revokes the
session. Changing the password invalidates existing sessions. After ten failed
login attempts from the same client in five minutes, further attempts are
temporarily blocked. Mutating requests must originate from the same site.

Only the login page, its stylesheet, and the lightweight `/health` endpoint
are accessible without signing in. The monitor and outbound WordPress reporting
continue independently of browser login.

Factory-default credentials remain accepted for existing installations, but
they are publicly known. Change them before allowing untrusted clients access.
Use HTTPS for credentials and keep HTTP on a trusted local network only.

## Bulk CSV device import and export

Open **Devices → Manage CSV Devices** and sign in with the existing
administrator account. The factory default is accepted, with a reminder to
change it. Use HTTPS on a trusted network and change the default password
before exposing the monitor to untrusted networks.

Download the template, fill it in, save as UTF-8 CSV and upload it (or paste the
CSV). The template uses these columns:

```csv
name,ip,mac,check_type,check_port,monitored
Reception PC,192.168.1.10,,ping,,1
Printer,,aa:bb:cc:dd:ee:01,arp,,1
Web server,192.168.1.20,,tcp,443,1
```

- ARP: valid MAC, optional IP. Ping: valid IP. TCP: valid IP and port 1–65535.
- Optional name defaults to the MAC/IP; optional monitored defaults to 1 (on).
- Standard comma-separated CSV with quoted fields and UTF-8 BOM is accepted.
  Limits are 500 device rows and 100 KB per import; split larger exports.
- Preview reports new, updated, skipped and invalid rows without writing to the
  database. Confirm to import only new/eligible updated rows. The preview
  expires after 10 minutes, on logout, or after starting another preview.
- Default duplicate handling is skip. Optional update changes name and
  monitoring configuration only for an unambiguous matching identity. IP/MAC
  conflicts and repeated rows are skipped; stored device IDs, IPs, MACs,
  monitor state/history, and alerts are retained. Imported monitored devices
  use the existing check interval and failure threshold; no alert is sent by
  the import itself.
- Export contains all configured/discovered devices, including unmonitored
  ones. MAC-only ARP entries export with a blank IP. Names beginning with
  spreadsheet formula markers or apostrophes are escaped for safe CSV
  opening and round-trip import. No settings, status or alert history are exported.

No database migration or additional package is required. The normal Git update
script installs the feature; restart the service as usual.

Run tests with `npm test` (Node.js 18+).
