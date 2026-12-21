#!/usr/bin/env bash
# Model-check SteerPlacement.tla with TLC against the record in SKILL.md.
#   check.sh                          the baseline and the known findings
#   check.sh --breaks                 also every Break variant (each must fail its rule)
#   check.sh KEY=VALUE... [skip=RULE] one ad-hoc run; any CONSTANT in SteerPlacement.cfg
# Exit 0: every row matched (ad-hoc: every rule held). 1: a guard or Break row did not match
# (ad-hoc: a rule broke). 2: a known finding no longer reproduces. 3: TLC errored or is missing.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tlc="$(git -C "$here" rev-parse --show-toplevel)/scripts/tlc.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$here/SteerPlacement.tla" "$work/"

# check NAME OVERRIDE... -> prints PASS, the first rule that broke, ERROR, or MISSING (no TLC).
# TLC's output is in $work/NAME.out.
check() {
	local name=$1 cfg="$work/$1.cfg" out="$work/$1.out"
	shift
	cp "$here/SteerPlacement.cfg" "$cfg"
	for override in "$@"; do
		local key="${override%%=*}" value="${override#*=}"
		if [[ "$key" == skip ]]; then
			sed -i.bak -E "/^(INVARIANTS|PROPERTY) /s/ $value( |\$)/\1/" "$cfg"
			continue
		fi
		grep -qE "^ *$key = " "$cfg" || { echo "unknown constant: $key" >"$out"; echo ERROR; return; }
		[[ "$key" =~ ^(Break|Provider)$ ]] && value="\"${value//\"/}\""
		sed -i.bak -E "s/^( *$key = ).*/\1$value/" "$cfg"
	done
	(cd "$work" && "$tlc" -workers auto -config "$name.cfg" -metadir "$work/meta-$name" SteerPlacement.tla) >"$out" 2>&1
	[ $? -eq 127 ] && { echo MISSING; return; }
	local rule
	rule="$(grep -oE 'Invariant [A-Za-z]+ is violated' "$out" | head -1 | cut -d' ' -f2)"
	if grep -q 'No error has been found' "$out"; then echo PASS
	elif [ -n "$rule" ]; then echo "$rule"
	elif grep -q 'Temporal properties were violated' "$out"; then echo EverySteerShown
	else echo ERROR; fi
}

# Shortest counterexample as action names (read the full trace with /statechart).
path() { grep -E '^State [0-9]+: <' "$1" | sed -E 's/^State ([0-9]+): <([A-Za-z]+).*/    \1. \2/' | head -c 2000; }

if [ $# -gt 0 ] && [ "$1" != --breaks ]; then
	got="$(check adhoc "$@")"
	[ "$got" = MISSING ] && { cat "$work/adhoc.out"; exit 3; }
	grep -E 'distinct states found|Finished in' "$work/adhoc.out" | head -c 400
	echo "result: $got"
	case "$got" in
	PASS) exit 0 ;;
	ERROR) tail -c 2000 "$work/adhoc.out"; exit 3 ;;
	*) path "$work/adhoc.out"; exit 1 ;;
	esac
fi

# name | overrides | expected | what the row means ("finding" rows are known behaviours)
rows=(
	"claude|Provider=claude|PASS|guard: a Claude steer lands at started and its reply follows it"
	"cursor|Provider=cursor|PASS|guard: a Cursor steer lands at complete_delivered and the next delta starts its reply"
	"codex|Provider=codex|PASS|guard: a Codex steer lands at its echo and its reply follows it"
)
if [ "${1:-}" = --breaks ]; then
	rows+=(
		"noRotation-codex|Provider=codex Break=noRotation|ReplyUnderItsSteer|teeth: startCodexSteerReply removed from the Codex echo"
		"noRotation-cursor|Provider=cursor Break=noRotation|ReplyUnderItsSteer|teeth: steerDelivered no longer sets nextMessage"
		"placeAtReply|Provider=codex Steers={\"s1\"} Break=placeAtReply|OutputInLiveTurn|teeth: the turn/steer reply places the steer (before the fix)"
		"placeAtReply-two|Provider=codex Break=placeAtReply skip=OutputInLiveTurn|ReplyUnderItsSteer|teeth: placed at its reply, a second steer overtakes the first's echo"
	)
fi

guard_broke=0 finding_gone=0 harness=0
for row in "${rows[@]}"; do
	IFS='|' read -r name overrides expected meaning <<<"$row"
	start=$SECONDS
	# shellcheck disable=SC2086
	got="$(check "$name" $overrides)"
	[ "$got" = MISSING ] && { cat "$work/$name.out"; exit 3; }
	label="$name${overrides:+ [$overrides]}"
	if [ "$got" = "$expected" ]; then
		echo "ok        $label: $got, $((SECONDS - start))s ($meaning)"
		continue
	fi
	echo "MISMATCH  $label: expected $expected, got $got ($meaning)"
	if [ "$got" = ERROR ]; then harness=1; tail -c 1500 "$work/$name.out"
	elif [[ "$meaning" == finding* ]] && [ "$got" = PASS ]; then finding_gone=1
	else guard_broke=1; [ "$got" != PASS ] && path "$work/$name.out"; fi
done
[ "$guard_broke" = 1 ] && exit 1
[ "$harness" = 1 ] && exit 3
exit $((finding_gone * 2))
