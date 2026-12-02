#!/usr/bin/env bash
# Page browser launch diagnostics on Linux. Builds Debian bookworm with the
# repository's Node and pnpm, installs the real pinned chrome-headless-shell
# through conduit's installer, then runs each scenario in a fresh container:
#   sandbox-available    seccomp unconfined, so Chromium's sandbox starts (control)
#   missing-library      libnss3.so hidden before the daemon starts
#   sandbox-unavailable  no-user-namespaces.json refuses new user namespaces
# Each scenario's status JSON and log land in
# test-results/1h0n3-23-linux-page-browser/<run>/. Containers are always
# removed. CONDUIT_CONTAINER_CLI=podman runs it under Podman instead of Docker.
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../../.." && pwd)
cli=${CONDUIT_CONTAINER_CLI:-docker}
run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
image="conduit-1h0n3-23-page-browser:$run_id"
artifacts="$repo_root/test-results/1h0n3-23-linux-page-browser/$run_id"
mkdir -p "$artifacts"
context=$(mktemp -d "${TMPDIR:-/tmp}/conduit-1h0n3-23-context.XXXXXX")
containers=()
step="checking $cli access"
cleanup() {
  rc=$?
  trap - EXIT INT TERM
  set +e
  for container in "${containers[@]}"; do
    "$cli" rm --force "$container" >> "$artifacts/cleanup.log" 2>&1 \
      || { echo "FAIL: could not remove $container; see $artifacts/cleanup.log" >&2; rc=1; }
  done
  "$cli" image rm "$image" >> "$artifacts/cleanup.log" 2>&1
  rm -rf "$context"
  if (( rc == 0 )); then
    echo 'PASS: page browser diagnostics (control, missing library, sandbox unavailable).'
  else
    printf 'FAIL: %s (exit %s); see %s\n' "$step" "$rc" "$artifacts" >&2
  fi
  printf 'Artifacts: %s\n' "$artifacts"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"$cli" info > "$artifacts/runtime-info.log" 2>&1

step='copying a clean Linux build context'
mkdir -p "$context/repo"
# Never copy macOS native modules or host credential/config files.
COPYFILE_DISABLE=1 tar -C "$repo_root" --exclude=node_modules --exclude=dist --exclude=.git \
  --exclude=.beads --exclude=.claude --exclude=.claude.json --exclude=.codex \
  --exclude=.aws --exclude=.conduit --exclude=.opencode \
  --exclude=.env --exclude='.env.*' --exclude=.scratch --exclude=.worktrees \
  --exclude=test-results --exclude=./test/e2e/linux-service/artifacts \
  --exclude=./test/e2e/macos-service/artifacts \
  -cf - . | tar -C "$context/repo" -xf -
cp "$script_dir/Dockerfile" "$context/Dockerfile"
step='building Linux dependencies and installing the pinned browser'
echo "Building $image; log: $artifacts/build.log"
"$cli" build --tag "$image" "$context" > "$artifacts/build.log" 2>&1

run_scenario() {
  local scenario=$1 seccomp=$2
  local container="conduit-1h0n3-23-page-browser-$scenario-$run_id"
  step="running $scenario"
  echo "Running $scenario; log: $artifacts/$scenario.log"
  containers+=("$container")
  local scenario_rc=0
  # No host mounts, ports, credentials or config directories.
  "$cli" run --name "$container" --security-opt "seccomp=$seccomp" "$image" "$scenario" \
    > "$artifacts/$scenario.log" 2>&1 || scenario_rc=$?
  "$cli" cp "$container:/artifacts/." "$artifacts/" >> "$artifacts/cleanup.log" 2>&1
  (( scenario_rc == 0 )) || { tail -c 4000 "$artifacts/$scenario.log" >&2; return "$scenario_rc"; }
}
run_scenario sandbox-available unconfined
run_scenario missing-library unconfined
run_scenario sandbox-unavailable "$script_dir/no-user-namespaces.json"
