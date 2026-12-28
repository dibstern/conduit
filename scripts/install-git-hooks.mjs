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

const PRE_PUSH_GATES = `# Git's refs arrive on stdin. Each gate below and Beads read them, so they are
# replayed from a file.
_push_refs="$(mktemp)"
trap 'rm -f "$_push_refs"' EXIT
cat >"$_push_refs"

# --- BEGIN CONDUIT LOCAL MAIN GATE ---
# The remote's main only ever receives local main. A commit pushed straight from
# a worktree leaves local main behind, and the two split. Every worktree shares
# this hook, so the check lives here rather than in a script an older checkout
# lacks.
while read -r _ _push_sha _push_ref _; do
  if [ "$_push_ref" = refs/heads/main ] &&
    [ "$_push_sha" != "$(git rev-parse --verify --quiet refs/heads/main)" ]; then
    echo >&2 "push refused: only local main may be pushed to the remote's main."
    echo >&2 "Land your commits on local main, then run: git push origin main"
    echo >&2 "See 'Landing on main' in AGENTS.md."
    exit 1
  fi
done <"$_push_refs"
# --- END CONDUIT LOCAL MAIN GATE ---
# --- BEGIN CONDUIT CHECK:UB GATE ---
# A push to main must pass check:ub, scored in a clean worktree of the pushed
# commit (scripts/check-ub-push.mjs). A checkout from before the driver existed
# skips it.
if [ "$CHECK_UB" != "0" ] && [ -f scripts/check-ub-push.mjs ]; then
  if command -v mise >/dev/null 2>&1; then
    eval "$(mise env -s bash)"
  fi
  node scripts/check-ub-push.mjs <"$_push_refs" || exit
fi
# --- END CONDUIT CHECK:UB GATE ---
exec <"$_push_refs"`;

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
		ensureGate(root, "pre-push", PRE_PUSH_GATES);
		return;
	}

	if (commandExists("pnpm")) {
		run("pnpm", ["exec", "lefthook", "install"]);
	}
}

main();
