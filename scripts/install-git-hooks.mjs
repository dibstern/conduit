#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BEADS_MARKER = "# --- BEGIN BEADS INTEGRATION";

const LEFTHOOK_GATE = `# --- BEGIN CONDUIT LEFTHOOK GATE ---
# Lefthook must run before Beads so failures stop before Beads exports/stages state.
run_lefthook_pre_commit() {
  if [ "$LEFTHOOK" = "0" ] || [ "$LEFTHOOK" = "false" ]; then
    return 0
  fi

  # Run the gate on mise.toml's pinned toolchain. A shell with a stale Node on
  # PATH otherwise fails it misleadingly: pnpm only warns about the engine, and
  # Node 24's node:sqlite serves stale SELECT * columns after a migration.
  if command -v mise >/dev/null 2>&1; then
    eval "$(mise env -s bash)"
  fi

  if [ -n "$LEFTHOOK_BIN" ]; then
    "$LEFTHOOK_BIN" run pre-commit "$@"
  elif command -v lefthook >/dev/null 2>&1; then
    lefthook run pre-commit "$@"
  elif [ -x "node_modules/.bin/lefthook" ]; then
    node_modules/.bin/lefthook run pre-commit "$@"
  elif command -v pnpm >/dev/null 2>&1; then
    pnpm exec lefthook run pre-commit "$@"
  else
    echo >&2 "lefthook: not found; run pnpm install"
    return 127
  fi
}

run_lefthook_pre_commit "$@"
_lefthook_exit=$?
if [ "$_lefthook_exit" -ne 0 ]; then
  exit "$_lefthook_exit"
fi
# --- END CONDUIT LEFTHOOK GATE ---`;

const CHECK_UB_GATE = `# --- BEGIN CONDUIT CHECK:UB GATE ---
# A push to main must pass check:ub, scored in a clean worktree of the pushed
# commit (scripts/check-ub-push.mjs). Git's refs arrive on stdin; Beads reads
# them too, so they are replayed to it from a file. Every worktree shares this
# hook, so a checkout from before the driver existed skips it: a push to main
# has to be rebased onto main first, which brings the driver.
if [ "$CHECK_UB" != "0" ] && [ -f scripts/check-ub-push.mjs ]; then
  if command -v mise >/dev/null 2>&1; then
    eval "$(mise env -s bash)"
  fi
  _check_ub_refs="$(mktemp)"
  cat >"$_check_ub_refs"
  node scripts/check-ub-push.mjs <"$_check_ub_refs" || {
    _check_ub_exit=$?
    rm -f "$_check_ub_refs"
    exit "$_check_ub_exit"
  }
  exec <"$_check_ub_refs"
  rm -f "$_check_ub_refs"
fi
# --- END CONDUIT CHECK:UB GATE ---`;

const WORKTREE_GATE = `# --- BEGIN CONDUIT WORKTREE GATE ---
# Disk housekeeping, so it must never fail the checkout. A new worktree (the
# previous HEAD is all zeros) clones the main checkout's baseline PNGs, and
# every checkout prunes test caches that have sat idle for days.
if command -v node >/dev/null 2>&1; then
  case "$1" in
    *[!0]*) ;;
    *) [ -f scripts/clone-baselines.mjs ] && node scripts/clone-baselines.mjs >/dev/null 2>&1 ;;
  esac
  [ -f scripts/prune-idle-test-caches.mjs ] && node scripts/prune-idle-test-caches.mjs </dev/null >/dev/null 2>&1 &
fi
# --- END CONDUIT WORKTREE GATE ---`;

function commandExists(command) {
	return (
		spawnSync("sh", ["-c", `command -v ${command} >/dev/null 2>&1`], {
			stdio: "ignore",
		}).status === 0
	);
}

function run(command, args) {
	const result = spawnSync(command, args, { stdio: "inherit" });
	if (result.error) {
		console.warn(`hook install: ${command} failed: ${result.error.message}`);
		return false;
	}
	return result.status === 0;
}

/** Puts `gate` ahead of the Beads block in a Beads-managed hook. */
function ensureGate(root, hook, gate) {
	const relativePath = `.beads/hooks/${hook}`;
	const hookPath = join(root, relativePath);
	if (!existsSync(hookPath)) {
		throw new Error(`${relativePath} does not exist after Beads hook install`);
	}

	const text = readFileSync(hookPath, "utf8");
	const beadsIndex = text.indexOf(BEADS_MARKER);
	if (beadsIndex < 0) {
		throw new Error(`${relativePath} is missing the Beads integration marker`);
	}

	const beadsBlock = text.slice(beadsIndex).trimStart();
	const nextHook = `#!/usr/bin/env sh
${gate}
${beadsBlock}`;

	if (text !== nextHook) {
		writeFileSync(hookPath, nextHook);
		chmodSync(hookPath, 0o755);
	}
}

function main() {
	const root = process.cwd();

	if (commandExists("bd")) {
		const installed = run("bd", ["hooks", "install", "--beads", "--chain"]);
		if (!installed) {
			console.warn(
				"hook install: Beads hook install failed; leaving hooks unchanged",
			);
			return;
		}
		ensureGate(root, "pre-commit", LEFTHOOK_GATE);
		ensureGate(root, "pre-push", CHECK_UB_GATE);
		ensureGate(root, "post-checkout", WORKTREE_GATE);
		return;
	}

	if (commandExists("pnpm")) {
		run("pnpm", ["exec", "lefthook", "install"]);
	}
}

main();
