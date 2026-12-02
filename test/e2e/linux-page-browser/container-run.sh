#!/usr/bin/env bash
# One scenario of page-browser-status.test.ts. Starts as root only to hide a
# library the browser links; the test runs as the conduit user, because
# Chromium refuses its sandbox as root.
set -Eeuo pipefail

scenario=$1
if [[ $scenario == missing-library ]]; then
  library=$(dpkg -L libnss3 | grep '/libnss3\.so$')
  mv "$library" "$library.hidden"
fi
cd /repo
# The install scenario downloads about 120 MB, which can outlast the 60 s default.
exec runuser -u conduit -- env HOME=/home/conduit \
  CONDUIT_LINUX_PAGE_BROWSER_SCENARIO="$scenario" \
  CONDUIT_LINUX_PAGE_BROWSER_CONFIG_DIR=/var/lib/conduit-e2e/config \
  CONDUIT_LINUX_PAGE_BROWSER_ARTIFACTS=/artifacts \
  npm_config_verify_deps_before_run=false pnpm_config_verify_deps_before_run=false \
  pnpm exec vitest run --config vitest.e2e.config.ts --testTimeout=300000 \
  test/e2e/linux-page-browser/
