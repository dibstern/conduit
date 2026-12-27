#!/usr/bin/env bash
# Model-check every config and replay every rule against the real code, then compare each row
# with the baseline in SKILL.md. Needs the repo's dependencies installed (pnpm install).
# Exit 0: every row matched. 1: a guard, teeth or fix-sketch row broke. 2: a known finding no
# longer reproduces (maybe fixed: update SKILL.md). 3: TLC errored or is missing, or a replay
# could not run (transcript-interface.test.ts changed shape, or a replay test went missing).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"

# config | expected (PASS, or the rule that breaks) | kind | what the row means
models=(
	"FeedGrants.cfg|PASS|guard|a feed that beats its ViewSession goes live after supervise's back-off"
	"FeedGrants-drawer.cfg|DrawerFeedSettles|finding|F1: the drawer child's control feed is refused forever"
	"FeedGrants-reorder.cfg|SelectedFeedSettles|finding|F2: a stale ViewSession landing last cuts the open feed"
	"FeedGrants-norestart.cfg|SelectedFeedSettles|teeth|without supervise's restart the guard breaks"
	"HistoryPaging.cfg|HistoryLoads|finding|F3: every live envelope discards the older page"
	"HistoryPaging-nodiscard.cfg|NoResurrectedRow|teeth|without the discard a rewound row comes back"
	"HistoryPaging-removal.cfg|PASS|sketch|discarding only on removal satisfies both rules"
	"RunEndedBus.cfg|NoRunEndLost|finding|F4: the sliding bus drops a run end"
	"RunEndedBus-dropsignal.cfg|PASS|sketch|marking drops and re-reading ended runs satisfies both rules"
)
# replay file (in replays/) | test title | kind | what the row means
replays=(
	"feed-grants-guard.test.ts|a feed that beats its ViewSession goes live after one back-off|guard|SelectedFeedSettles in the real supervise and deliverEventStream"
	"feed-grants-findings.test.ts|drawer child Recaps feed on the control socket ends empty, every retry|finding|F1 in the real code"
	"feed-grants-findings.test.ts|a stale ViewSession landing last cuts the open session's feed for good|finding|F2 at the real server seam"
	"history-paging.block.ts|REPLAY HistoryPaging: a live update inside every page round trip discards every page|finding|F3 in the real transcript store"
	"run-ended-bus.test.ts|a receipt writer busy on run A never sees run B's end|finding|F4 with capacity 2"
	"run-ended-bus.test.ts|at the real capacity, one burst of 256 later events drops a run end|finding|F4 at capacity 256"
)

# Each replay runs from test/unit, next to the tests whose helpers it imports; deleted on exit.
guard_test=test/unit/server/zz-verify-event-delivery-guard.test.ts
grants_test=test/unit/server/zz-verify-event-delivery-feed-grants.test.ts
bus_test=test/unit/project-services/zz-verify-event-delivery-run-ended-bus.test.ts
history_test=test/unit/stores/zz-verify-event-delivery-history-paging.test.ts

work="$(mktemp -d)"
trap 'wait; rm -rf "$work"; (cd "$root" && rm -f "$guard_test" "$grants_test" "$bus_test" "$history_test")' EXIT
trap 'exit 130' INT TERM
cp "$here"/*.tla "$here"/*.cfg "$work/"
guard_broke=0
finding_gone=0
harness=0

compare() { # label expected got kind meaning
	if [ "$3" = "$2" ]; then
		echo "ok        $1: $3 ($4: $5)"
		return
	fi
	echo "MISMATCH  $1: expected $2, got $3 ($4: $5)"
	case "$3:$4" in
		ERROR:* | MISSING:*) harness=1 ;;
		*:finding) finding_gone=1 ;;
		*) guard_broke=1 ;;
	esac
}

# The replays run alongside the models; the rows below print in order.
cd "$root"
cp "$here/replays/feed-grants-guard.test.ts" "$guard_test"
cp "$here/replays/feed-grants-findings.test.ts" "$grants_test"
cp "$here/replays/run-ended-bus.test.ts" "$bus_test"
# The history replay reuses transcript-interface.test.ts's wire harness: insert the block there.
if ! awk -v block="$here/replays/history-paging.block.ts" '
	{ print }
	/^describe\("transcript feed interface", \(\) => \{$/ {
		while ((getline line < block) > 0) print line
		inserted = 1
	}
	END { exit !inserted }
' test/unit/stores/transcript-interface.test.ts >"$history_test"; then
	echo "MISMATCH  transcript-interface.test.ts changed shape; the history replay could not be inserted"
	harness=1
fi
# --allowOnly: the history block narrows its copied file with it.only; vitest refuses that under CI.
(
	CONDUIT_VITEST_CACHE_DIR=node_modules/.vite-formal-event-delivery \
		pnpm exec vitest run --allowOnly --reporter=json --outputFile="$work/replays.json" \
		"$guard_test" "$grants_test" "$bus_test" "$history_test" >"$work/vitest.out" 2>&1
	echo $? >"$work/vitest.rc"
) &

run_model() { # config
	local spec="${1%.cfg}"
	(cd "$work" && "$root/scripts/tlc.sh" -workers auto -metadir "$work/meta-$1" -config "$1" "${spec%%-*}.tla" >"$1.out" 2>&1)
	echo $? >"$work/$1.rc"
}
for row in "${models[@]}"; do
	while [ "$(jobs -rp | wc -l)" -ge 8 ]; do sleep 0.05; done
	run_model "${row%%|*}" &
done
wait

echo "== models (TLC)"
for row in "${models[@]}"; do
	IFS='|' read -r cfg expected kind meaning <<<"$row"
	out="$work/$cfg.out"
	[ "$(cat "$work/$cfg.rc")" = 127 ] && cat "$out" && exit 3
	broken="$(grep -m1 -oE 'Invariant [A-Za-z]+ is violated' "$out" | cut -d' ' -f2)"
	if [ -n "$broken" ]; then got="$broken"
	elif grep -q 'Temporal properties were violated' "$out"; then
		got="$(awk '/^PROPERTY/{printf "%s%s", sep, $2; sep=","}' "$work/$cfg")"
	elif grep -q 'No error has been found' "$out"; then got=PASS
	else got=ERROR; fi
	compare "$cfg" "$expected" "$got" "$kind" "$meaning"
	[ "$got" = ERROR ] && tail -c 1500 "$out"
	echo "          $(grep -oE '[0-9]+ distinct states found' "$out" | tail -n 1)"
done

echo "== replays (vitest, real code)"
vitest_rc="$(cat "$work/vitest.rc")"
if [ ! -s "$work/replays.json" ]; then
	tail -c 2000 "$work/vitest.out"
	harness=1
else
	node -e '
		// Only a failed expect() means the recorded behaviour changed; a throw means the replay broke.
		const asserted = (t) => t.failureMessages.every((m) => m.startsWith("AssertionError"));
		for (const file of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).testResults)
			for (const t of file.assertionResults)
				console.log(`${t.status === "failed" && !asserted(t) ? "errored" : t.status}\t${t.title}`)
	' "$work/replays.json" >"$work/replays.tsv"
	for row in "${replays[@]}"; do
		IFS='|' read -r src title kind meaning <<<"$row"
		status="$(awk -F'\t' -v t="$title" '$2 == t { print $1; exit }' "$work/replays.tsv")"
		case "$status" in passed) got=PASS ;; failed) got=FAIL ;; errored) got=ERROR ;; *) got=MISSING ;; esac
		compare "$src" PASS "$got" "$kind" "$meaning"
	done
	if awk -F'\t' '$1 != "passed" { found = 1 } END { exit !found }' "$work/replays.tsv"; then
		tail -c 2500 "$work/vitest.out"
	elif [ "$vitest_rc" -ne 0 ]; then
		echo "MISMATCH  vitest exited $vitest_rc with every replay passing (an unhandled error?)"
		tail -c 2500 "$work/vitest.out"
		harness=1
	fi
fi

if [ "$guard_broke" = 1 ]; then exit 1; fi
if [ "$harness" = 1 ]; then exit 3; fi
exit "$((finding_gone * 2))"
