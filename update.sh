#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
echo "Updating Pi Network Monitor..."
git pull --ff-only origin main
# Run the freshly pulled implementation (rather than the remainder of the
# pre-update script) so subsequent changes take effect on this very run.
exec bash scripts/apply-update.sh
