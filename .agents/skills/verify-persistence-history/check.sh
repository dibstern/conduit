#!/usr/bin/env bash
# One command for this skill: the code anchors, every rule of HeadMoveFiles.tla under both
# configs and each Break, and the replay against the real FolderTimeline, each compared with the
# baseline in SKILL.md. Exit 0: every row matched. 1: an anchor, guard or teeth row broke.
# 2: a known finding no longer reproduces (maybe fixed: update SKILL.md). 3: TLC, node or the
# replay harness errored, or a tool is not installed.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"
tlc="$root/scripts/tlc.sh"

# config | rule | expected | constant overrides | what the row means
rows=(
	"HeadMoveFiles|RecoveredFilesMatchHead|PASS||guard: crash-safe without interrupts"
	"HeadMoveFiles|SettledFilesMatchHead|PASS||guard: crash-safe without interrupts"
	"HeadMoveFiles|JournalledMoveKeepsReceipts|PASS||guard: crash-safe without interrupts"
	"HeadMoveFiles|UndoReturnsToPreMoveFiles|PASS||guard: crash-safe without interrupts"
	"HeadMoveFiles|NoStrandedReceiptAfterStartup|PASS||guard: crash-safe without interrupts"
	"HeadMoveFiles|NoStuckHeadMove|PASS||guard: crash-safe without interrupts"
	"Interrupt|SettledFilesMatchHead|FAIL||finding 1: half-moved folder while the daemon runs"
	"Interrupt|RecoveredFilesMatchHead|FAIL||finding 2: a restart reverts a landed move's files"
	"Interrupt|UndoReturnsToPreMoveFiles|FAIL||finding 3: undo restores a half-moved folder"
	"Interrupt|NoStuckHeadMove|FAIL||finding 4: sends held until restart"
	"Interrupt|JournalledMoveKeepsReceipts|PASS||guard: holds even with disconnects"
	"Interrupt|NoStrandedReceiptAfterStartup|PASS||guard: holds even with disconnects"
	"HeadMoveFiles|JournalledMoveKeepsReceipts|FAIL|Break=\"recoverAll\"|teeth: recovery ignores journalled"
	"HeadMoveFiles|RecoveredFilesMatchHead|FAIL|Break=\"recoverAll\"|teeth: recovery ignores journalled"
	"HeadMoveFiles|SettledFilesMatchHead|FAIL|Break=\"recoverAll\"|teeth: recovery ignores journalled"
	"HeadMoveFiles|NoStrandedReceiptAfterStartup|FAIL|Break=\"noRecovery\"|teeth: startup skips recoverRestores"
	"HeadMoveFiles|RecoveredFilesMatchHead|FAIL|Break=\"noRecovery\"|teeth: startup skips recoverRestores"
	"HeadMoveFiles|SettledFilesMatchHead|FAIL|Break=\"noRecovery\"|teeth: startup skips recoverRestores"
	"HeadMoveFiles|UndoReturnsToPreMoveFiles|FAIL|Break=\"noRecovery\"|teeth: startup skips recoverRestores"
	"HeadMoveFiles|JournalledMoveKeepsReceipts|FAIL|Break=\"journalFirst\"|teeth: journal before deletes and writes"
	"HeadMoveFiles|SettledFilesMatchHead|FAIL|Break=\"journalFirst\"|teeth: journal before deletes and writes"
	"HeadMoveFiles|NoStuckHeadMove|FAIL|Break=\"journalFirst\"|teeth: journal before deletes and writes"
	"HeadMoveFiles|RecoveredFilesMatchHead|FAIL|Break=\"journalFirst\"|teeth: journal before deletes and writes"
	"HeadMoveFiles|SettledFilesMatchHead|FAIL|Break=\"noRollBack\"|teeth: writeRestore without tapError(rollBack)"
	"HeadMoveFiles|UndoReturnsToPreMoveFiles|FAIL|Break=\"noRollBack\"|teeth: writeRestore without tapError(rollBack)"
	"HeadMoveFiles|RecoveredFilesMatchHead|FAIL|Break=\"noRollBack\"|teeth: writeRestore without tapError(rollBack)"
)

work="$(mktemp -d)"
replay=""
trap 'wait; rm -rf "$work"; [ -n "$replay" ] && rm -f "$replay"' EXIT
trap 'exit 130' INT TERM
guard_broke=0
finding_gone=0
harness=0

# A mismatch on a "finding" row means the bug may be fixed; on any other row, a guard broke.
report() { # label expected got meaning [output file]
	if [ "$3" = "$2" ]; then
		echo "ok        $1: $3 ($4)"
		return
	fi
	echo "MISMATCH  $1: expected $2, got $3 ($4)"
	if [ "$3" = ERROR ]; then harness=1; [ -n "${5:-}" ] && tail -c 1500 "$5"
	elif [[ "$4" == finding* ]]; then finding_gone=1
	else guard_broke=1; fi
}

# 1. The code still has the shapes the model's actions stand for.
(cd "$root" && node "$here/anchors.mjs") >"$work/anchors.txt" 2>&1
case $? in
0) echo "ok        anchors: every code shape the model relies on is present" ;;
1) guard_broke=1; echo "MISMATCH  anchors: the code moved under the model; re-read it, update HeadMoveFiles.tla"
	grep -A1 '^DRIFT' "$work/anchors.txt" | head -c 2000 ;;
*) harness=1; echo "MISMATCH  anchors: anchors.mjs errored"; tail -c 1500 "$work/anchors.txt" ;;
esac

# 2. Replay finding 2 against the real FolderTimeline, alongside the TLC runs.
replay="$root/test/unit/vph-replay-interrupt-retry-$$.test.ts"
cp "$here/replay-interrupt-retry.test.ts" "$replay"
(cd "$root" && NODE_ENV=test CONDUIT_VITEST_CACHE_DIR=node_modules/.vite-formal-persistence-history \
	pnpm exec vitest run --project unit --reporter=json \
	--outputFile="$work/vitest.json" "test/unit/$(basename "$replay")" >"$work/vitest.txt" 2>&1) &

# 3. Every rule, one TLC run each, so one violation cannot hide another. Output goes to
#    $work/<row number>/.
run_row() { # row number
	local run="$work/$1" config rule expected overrides meaning
	IFS='|' read -r config rule expected overrides meaning <<<"${rows[$1]}"
	mkdir "$run"
	cp "$here/HeadMoveFiles.tla" "$run/"
	{
		echo "SPECIFICATION Spec"
		echo "CONSTANTS"
		awk '/^CONSTANTS/{on=1;next} /^[A-Z]+[ \t]*$/{on=0} on && /=/' "$here/$config.cfg" |
			while IFS='=' read -r name value; do
				name="$(echo "$name" | tr -d ' \t')"
				for o in $overrides; do [ "${o%%=*}" = "$name" ] && value=" ${o#*=}"; done
				echo "  $name =$value"
			done
		echo "INVARIANT $rule"
	} >"$run/run.cfg"
	(cd "$run" && "$tlc" -config run.cfg -workers auto -metadir "$run/meta" HeadMoveFiles.tla >out.txt 2>&1)
	echo $? >"$run/rc"
}
for i in "${!rows[@]}"; do
	while [ "$(jobs -rp | wc -l)" -ge 8 ]; do sleep 0.05; done
	run_row "$i" &
done
wait

for i in "${!rows[@]}"; do
	IFS='|' read -r config rule expected overrides meaning <<<"${rows[$i]}"
	out="$work/$i/out.txt"
	# TLC missing: still report a broken anchor first (exit 1 outranks 3).
	[ "$(cat "$work/$i/rc")" = 127 ] && cat "$out" && exit $((guard_broke ? 1 : 3))
	if grep -q "Invariant $rule is violated" "$out"; then got=FAIL
	elif grep -q "No error has been found" "$out"; then got=PASS
	else got=ERROR; fi
	report "$config $rule${overrides:+ [$overrides]}" "$expected" "$got" "$meaning" "$out"
done

# The replay's last assertion is RecoveredFilesMatchHead, so an AssertionError is the finding
# reproducing; any other failure is the harness.
got="$(node -e '
	const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
	const tests = r.testResults.flatMap((f) => f.assertionResults);
	const failure = tests.flatMap((t) => t.failureMessages).join("\n");
	console.log(tests.length !== 1 ? "ERROR" : r.numPassedTests === 1 ? "PASS"
		: /AssertionError/.test(failure) ? "FAIL" : "ERROR");
' "$work/vitest.json" 2>/dev/null || echo ERROR)"
report "replay-interrupt-retry.test.ts RecoveredFilesMatchHead" FAIL "$got" \
	"finding 2: replayed on the real FolderTimeline" "$work/vitest.txt"

if [ "$guard_broke" = 1 ]; then exit 1; fi
if [ "$harness" = 1 ]; then exit 3; fi
exit "$((finding_gone * 2))"
