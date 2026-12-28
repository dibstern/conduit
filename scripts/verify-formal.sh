#!/usr/bin/env bash
# Run each formal verification skill's check (.agents/skills/verify-*/check.sh) and list the
# covered files that changed since the skill's sync commit.
# Usage: scripts/verify-formal.sh [verify-skill-name...]   (default: every skill with a check.sh)
# Exit 0 when every check matched its recorded baseline. Drift is reported, not failed: it means
# the model needs another look against the code (each SKILL.md says how), not that it is wrong.
set -u
cd "$(git rev-parse --show-toplevel)"
if [ $# -gt 0 ]; then skills=("$@"); else
	skills=()
	for check in .agents/skills/verify-*/check.sh; do skills+=("$(basename "$(dirname "$check")")"); done
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'for job in $(jobs -p); do kill -- "-$job" 2>/dev/null; done; wait; exit 130' INT TERM

# Every check runs at once; the loop below reports them in order. Each is its own process group
# (set -m), so stopping this script also stops the TLC runs and replays under it.
set -m
run_check() { # skill
	local start=$SECONDS rc
	bash ".agents/skills/$1/check.sh" >"$work/$1.log" 2>&1 &
	trap "wait $!" TERM
	wait $!
	rc=$?
	echo "$rc $((SECONDS - start))" >"$work/$1.rc"
}
# macOS bash sometimes warns "child setpgid" here although the group exists.
for skill in "${skills[@]}"; do { run_check "$skill" & } 2>/dev/null; done
wait
set +m

bad=0
for skill in "${skills[@]}"; do
	dir=".agents/skills/$skill"
	# The coverage record: a "Sync commit: `<sha>`" line and the full src/ paths in SKILL.md.
	sync="$(grep -m1 -oE 'Sync commit: [*`]*[0-9a-f]{7,40}' "$dir/SKILL.md" 2>/dev/null | grep -oE '[0-9a-f]{7,40}$')"
	covered=($(grep -oE 'src/[A-Za-z0-9_./-]+\.(ts|svelte|mjs)' "$dir/SKILL.md" 2>/dev/null | sort -u))
	if [ ! -f "$dir/check.sh" ] || [ -z "$sync" ] || [ ${#covered[@]} -eq 0 ]; then
		echo "$skill  BROKEN SKILL: needs check.sh, a 'Sync commit: \`<sha>\`' line and full src/ paths in SKILL.md"
		bad=1
		continue
	fi
	log="$work/$skill.log"
	read -r rc seconds <"$work/$skill.rc" || rc=3
	if [ "$rc" -eq 0 ]; then
		echo "$skill  ok (${seconds}s)"
	else
		bad=1
		echo "$skill  FAILED (exit $rc; the exit codes are in $dir/SKILL.md)"
		# Rows that broke first: TLC's own output can push them out of a plain tail.
		grep -E 'MISMATCH' "$log" | head -c 2000 | sed 's/^/    /'
		echo "    last output:"
		tail -c 2000 "$log" | sed 's/^/      /'
	fi
	changed="$(git diff --name-only "$sync" -- "${covered[@]}" 2>&1)"
	[ -n "$changed" ] && echo "    drift since $sync, re-confirm the model against:" && echo "$changed" | sed 's/^/      /'
done
exit "$bad"
