#!/bin/bash
# Double-click to start Hive on Linux.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Hive needs Node.js, a free program. Opening the download page..."
  echo "Install the LTS version, then double-click \"Start Hive\" again."
  xdg-open "https://nodejs.org/en/download" 2>/dev/null
  read -r -p "Press Enter to close this window."
  exit 1
fi
node bin/hive.js
