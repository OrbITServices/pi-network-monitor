#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "$(id -u)" -eq 0 ]; then
  echo "Run as your normal Pi Monitor account, not root." >&2
  exit 1
fi

npm install --omit=dev --no-package-lock

if systemctl cat pi-network-monitor.service >/dev/null 2>&1; then
  sudo systemctl restart pi-network-monitor
  echo "Pi Network Monitor service restarted."
else
  echo "Updated files. Service not installed; restart the app manually. Caddy left unchanged."
  exit 0
fi

# Upgrade the root-owned GUI helper without changing sudoers or granting
# sudo access to scripts inside the writable checkout.
if command -v caddy >/dev/null 2>&1; then
  echo "Checking local HTTP/HTTPS configuration..."
  sudo install -d -m 755 /usr/local/libexec/orb-monitor
  sudo install -o root -g root -m 755 scripts/configure-https.py /usr/local/libexec/orb-monitor/configure-https.py
  if ! sudo /usr/local/libexec/orb-monitor/configure-https.py repair auto; then
    echo "Application updated (including CSV tools), but Caddy repair failed. Check the output above; existing Caddy configuration was retained/restored." >&2
    exit 1
  fi
else
  echo "Caddy is not installed; HTTP/HTTPS repair skipped. Run setup-https.sh if needed."
fi

echo "Update complete. CSV import/export: Devices > Manage CSV Devices."
