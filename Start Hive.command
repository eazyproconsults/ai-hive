#!/bin/bash
# Double-click to start Hive on a Mac.
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "Hive needs Node.js, a free program. Opening the download page..."
  echo "Install the LTS version, then double-click \"Start Hive\" again."
  open "https://nodejs.org/en/download"
  read -r -p "Press Enter to close this window."
  exit 1
fi
node bin/hive.js
