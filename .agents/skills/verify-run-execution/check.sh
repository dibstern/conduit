#!/usr/bin/env bash
# Read the guards from the reactor (sync-guards.mjs), model-check every rule once per row kind,
# and compare each result against the baseline in SKILL.md.
# Exit 0: every row matched. 1: a guard, anchor or teeth row broke. 2: a known finding no longer
# reproduces (maybe fixed: update SKILL.md). 3: TLC or node errored or is not installed.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"
tlc="$root/scripts/tlc.sh"

# kind | rule | expected | guards dropped from the ones found in the code | what the row means
rows=(
	"control|OneDeliveryAtATime|PASS||guard: a control row reaches the provider once at a time"
	"control|NoUnaskedRedelivery|PASS||guard: executingControls and the lease keep a running control row unclaimed"
	"control|NoSendAfterEnd|PASS||guard: markRunning claims only a pending or due row"
	"control|OneOutcomePerAttempt|PASS||guard: recordControlOutcome reports only while its claim holds the row"
	"control|TerminalStays|PASS||guard: an ended control row is never rewritten"
	"control|ReceiptAgrees|PASS||guard: the receipt a waiter polls reads its status from the row"
	"ledger|OneDeliveryAtATime|PASS||guard: the lease keeps a running cancel_request unclaimed (F1 fixed by 52f9478d1)"
	"ledger|NoUnaskedRedelivery|PASS||guard: no second interrupt without a retryable outcome (F1 fixed by 52f9478d1)"
	"ledger|NoSendAfterEnd|PASS||guard: markRunning claims only a pending row"
	"ledger|OneOutcomePerAttempt|PASS||guard: runLedgerEffect reports only while its claim holds the row"
	"ledger|TerminalStays|PASS||guard: an ended ledger row is never rewritten"
	"ledger|ReceiptAgrees|PASS||guard: ledger rows have no receipt to disagree"
	"legacy|OneDeliveryAtATime|PASS||guard: a legacy row never reaches the provider"
	"legacy|NoUnaskedRedelivery|PASS||guard: a legacy row never reaches the provider"
	"legacy|NoSendAfterEnd|PASS||guard: a legacy row never reaches the provider"
	"legacy|OneOutcomePerAttempt|FAIL||finding F4: the sweep cancels between executeRow's gate read and writeFailure, two outcomes for one attempt"
	"legacy|TerminalStays|PASS||guard: the arm keeps writeFailure off an ended legacy row"
	"legacy|ReceiptAgrees|PASS||guard: the receipt reads its status from the row"
	"control|OneOutcomePerAttempt|FAIL|ControlOutcome|teeth: recordControlOutcome reports without its held SELECT"
	"ledger|OneOutcomePerAttempt|FAIL|LedgerOutcome|teeth: runLedgerEffect reports without its held SELECT"
	"control|OneOutcomePerAttempt|FAIL|RefusalHeld|teeth: endRefusedRow reports a row that already ended"
	"ledger|OneDeliveryAtATime|FAIL|ReclaimForeignLease|teeth: a running cancel_request is reclaimed while its call is open"
	"control|NoSendAfterEnd|FAIL|ClaimStatus|teeth: markRunning claims a row the sweep already cancelled"
	"control|NoSendAfterEnd|PASS|ClaimCas|gap: ClaimStatus covers for ClaimCas, so no rule catches ClaimCas alone"
	"legacy|TerminalStays|FAIL|ArmSettles|teeth: settleOutboxRow rewrites an ended row for writeFailure's outcome"
	"control|ReceiptAgrees|FAIL|ReceiptDerived|teeth: the receipt reads the commit's stored status, not the row"
)

work="$(mktemp -d)"
trap 'wait; rm -rf "$work"' EXIT
guard_broke=0
finding_gone=0
harness=0

# sync-guards.mjs reads src/ relative to the repo root and writes RunExecution.tla plus one cfg per kind.
(cd "$root" && node "$here/sync-guards.mjs" "$work/gen") >"$work/sync.txt" 2>&1
sync_rc=$?
sed 's/^/sync-guards: /' "$work/sync.txt" | head -c 2000
case "$sync_rc" in
	0) ;;
	1) guard_broke=1; echo "MISMATCH  sync-guards: a guard is gone, writeFailure gained one, or recovery or the claim writes status again (read SKILL.md)" ;;
	*) echo "sync-guards failed (exit $sync_rc)"; exit 3 ;;
esac

# One TLC run per row, so one violation cannot hide another. Output goes to $work/<row number>/.
run_row() { # row number
	local run="$work/$1" kind rule expected drops meaning cfg guard
	IFS='|' read -r kind rule expected drops meaning <<<"${rows[$1]}"
	mkdir "$run"
	cp "$work/gen/RunExecution.tla" "$run/"
	cfg="$(grep -v '^INVARIANT' "$work/gen/$kind.cfg")"
	for guard in ${drops//,/ }; do
		cfg="$(sed -E "/Guards = /{s/\"$guard\"(, )?//;s/, \}/}/;}" <<<"$cfg")"
	done
	printf '%s\nINVARIANTS TypeOK %s\n' "$cfg" "$rule" >"$run/run.cfg"
	(cd "$run" && "$tlc" -config run.cfg -workers auto -metadir "$run/meta" RunExecution.tla >out.txt 2>&1)
	echo $? >"$run/rc"
}
for i in "${!rows[@]}"; do
	while [ "$(jobs -rp | wc -l)" -ge 8 ]; do sleep 0.05; done
	run_row "$i" &
done
wait

for i in "${!rows[@]}"; do
	IFS='|' read -r kind rule expected drops meaning <<<"${rows[$i]}"
	out="$work/$i/out.txt"
	# TLC missing: a broken sync-guards row still wins (exit 1 outranks 3).
	if [ "$(cat "$work/$i/rc")" = 127 ]; then cat "$out" >&2; exit $((guard_broke ? 1 : 3)); fi
	if grep -q "Invariant $rule is violated" "$out"; then got=FAIL
	elif grep -q "No error has been found" "$out"; then got=PASS
	else got=ERROR; fi
	label="$kind $rule${drops:+ [without $drops]}"
	if [ "$got" = "$expected" ]; then
		echo "ok        $label: $got ($meaning)"
	else
		echo "MISMATCH  $label: expected $expected, got $got ($meaning)"
		if [ "$got" = ERROR ]; then harness=1; tail -c 1500 "$out"
		elif [[ "$meaning" == finding* ]]; then finding_gone=1
		else guard_broke=1; fi
	fi
done
if [ "$guard_broke" = 1 ]; then exit 1; fi
if [ "$harness" = 1 ]; then exit 3; fi
exit "$((finding_gone * 2))"
