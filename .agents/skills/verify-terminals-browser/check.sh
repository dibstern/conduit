#!/usr/bin/env bash
# Model-check ServerGate.tla rule by rule, replay the real proxy, and compare both against the
# baseline in SKILL.md. Exit 0: every row matched. 1: a guard or teeth row broke. 2: a known
# finding no longer reproduces (maybe fixed: update SKILL.md). 3: TLC or the replay errored,
# or a tool is missing. When several apply, the lowest of 1, 3, 2 wins in that order.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"
tlc="$root/scripts/tlc.sh"

# cfg | rule | expected (PASS, or FAIL@<steps> for the shortest path) | mutation | what the row means
rows=(
	"ServerGate|OwnCheckBeforeRelay|PASS||guard: each request's own check vouches before relay/splice"
	"ServerGate|OnlyServerReceives|FAIL@9||finding: check-then-connect race hands the request to another process"
	"ServerGate|OwnCheckBeforeRelay|FAIL@7|skip-own-check|teeth: ReqDecides connects without its own check"
	"ServerGateFixed|OwnCheckBeforeRelay|PASS||fix sketch (PeerCheck) keeps the guard"
	"ServerGateFixed|OnlyServerReceives|PASS||fix sketch (PeerCheck) closes the finding"
)

work="$(mktemp -d)"
trap 'wait; rm -rf "$work"' EXIT
guard_broke=0
finding_gone=0
harness=0
# Records one row's outcome. $1 expected, $2 got, $3 label, $4 meaning.
judge() {
	if [ "$2" = "$1" ]; then
		echo "ok        $3: $2 ($4)"
		return
	fi
	echo "MISMATCH  $3: expected $1, got $2 ($4)"
	if [ "$2" = ERROR ]; then harness=1
	elif [[ "$4" == finding* ]]; then finding_gone=1
	else guard_broke=1; fi
}

# The replay runs the real publicProxy and sessionPolicy, with curl as the browser. It runs
# alongside the model runs; its rows print last.
(cd "$root" && pnpm exec tsx "$here/replay-server-gate.ts" >"$work/replay.txt" 2>&1; echo $? >"$work/replay.rc") &

# One TLC run per row. Output goes to $work/<row number>/; no rc file means the mutation no longer applies.
run_row() { # row number
	local run="$work/$1" cfg rule expected mutation meaning
	IFS='|' read -r cfg rule expected mutation meaning <<<"${rows[$1]}"
	mkdir "$run"
	cp "$here/ServerGate.tla" "$run/"
	if [ "$mutation" = skip-own-check ]; then
		# ReqDecides always goes to "connecting", as if `requests` skipped `still?.host === address`.
		sed -i.orig 's/IF saw\[r\]\.listed \/\\ saw\[r\]\.holder = "Server"/IF TRUE/' "$run/ServerGate.tla"
		cmp -s "$run/ServerGate.tla" "$run/ServerGate.tla.orig" && return
	fi
	{
		sed -n '/^CONSTANTS/,/^SPECIFICATION/p' "$here/$cfg.cfg" | grep -v '^SPECIFICATION'
		echo "SPECIFICATION Spec"
		echo "INVARIANTS TypeOK $rule"
	} >"$run/run.cfg"
	(cd "$run" && "$tlc" -config run.cfg -workers 1 -metadir "$run/meta" ServerGate.tla >out.txt 2>&1)
	echo $? >"$run/rc"
}
for i in "${!rows[@]}"; do run_row "$i" & done
wait

for i in "${!rows[@]}"; do
	IFS='|' read -r cfg rule expected mutation meaning <<<"${rows[$i]}"
	out="$work/$i/out.txt"
	if [ ! -f "$work/$i/rc" ]; then
		judge "$expected" ERROR "$cfg $rule [$mutation]" "$meaning: the mutation no longer applies; edit it to match ReqDecides"
		continue
	fi
	[ "$(cat "$work/$i/rc")" = 127 ] && cat "$out" && exit 3
	if grep -q "Invariant $rule is violated" "$out"; then
		got="FAIL@$(($(grep -cE '^State [0-9]+:' "$out") - 1))"
	elif grep -q "No error has been found" "$out"; then got=PASS
	else got=ERROR; fi
	judge "$expected" "$got" "$cfg $rule${mutation:+ [$mutation]}" "$meaning"
	[ "$got" = ERROR ] && tail -c 1500 "$out"
done

replay_rc="$(cat "$work/replay.rc")"
guard="$(grep -oE '^OwnCheckBeforeRelay: (holds|BROKEN)' "$work/replay.txt" | sed 's/.*: //')"
finding="$(grep -oE '^OnlyServerReceives finding: (reproduced|NOT reproduced)' "$work/replay.txt" | sed 's/.*: //')"
if [ -z "$guard" ] || [ -z "$finding" ] || [ "$replay_rc" -gt 2 ]; then
	judge "holds" ERROR "replay" "the replay crashed or its output changed (exit $replay_rc)"
	tail -c 2000 "$work/replay.txt"
else
	judge holds "$guard" "replay OwnCheckBeforeRelay" "guard: the real recheck refuses /b after the port moves"
	judge reproduced "$finding" "replay OnlyServerReceives" "finding: the real relay and splice reach the other process"
fi

if [ "$guard_broke" = 1 ]; then exit 1; fi
if [ "$harness" = 1 ]; then exit 3; fi
exit "$((finding_gone * 2))"
