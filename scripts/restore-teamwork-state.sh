#!/usr/bin/env bash
# Restore the Teamwork orchestration checkpoint (gitignored .agents/teamwork/) from
# the tracked snapshot docs/handoff/teamwork-state.tar.gz. See HANDOFF.md.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
if [ -d .agents/teamwork ] && [ -n "$(ls -A .agents/teamwork 2>/dev/null)" ]; then
  echo ".agents/teamwork already exists and is non-empty; refusing to overwrite." >&2
  echo "Move it away first (mv .agents/teamwork .agents/teamwork.bak) if you want to restore." >&2
  exit 1
fi
mkdir -p .agents
tar -xzf docs/handoff/teamwork-state.tar.gz -C .agents
echo "Restored $(find .agents/teamwork -mindepth 1 -maxdepth 1 | wc -l) entries into .agents/teamwork/"
