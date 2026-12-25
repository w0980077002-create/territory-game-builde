#!/usr/bin/env bash
# Cloud containers start from a clean clone: install dependencies once so checks can run. Local machines are left alone.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
[ -d node_modules ] && exit 0
npm ci --ignore-scripts --no-audit --no-fund >/tmp/agent-npm-ci.log 2>&1 && echo "npm dependencies installed" \
  || echo "npm ci failed, see /tmp/agent-npm-ci.log"
exit 0
