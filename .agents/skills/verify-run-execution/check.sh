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
	"control|NoUnaskedRedelivery|PASS||guard: executingControls keeps recovery off a running control row"
	"control|OneOutcomePerAttempt|PASS||guard: recordControlOutcome writes one final outcome"
	"control|TerminalStays|PASS||guard: an ended control row is never rewritten"
	"control|ReceiptAgrees|PASS||guard: the receipt a waiter polls matches the row"
	"ledger|OneDeliveryAtATime|FAIL||finding F1: recovery resets a running cancel_request, second interrupt while the first is open"
	"ledger|NoUnaskedRedelivery|FAIL||finding F1: the provider gets the interrupt again with no retryable outcome"
	"ledger|OneOutcomePerAttempt|PASS||guard: runLedgerEffect's single guarded outcome write"
	"ledger|TerminalStays|PASS||guard: an ended ledger row is never rewritten"
	"ledger|ReceiptAgrees|PASS||guard: ledger rows have no receipt to disagree"
	"legacy|OneDeliveryAtATime|PASS||guard: a legacy row never reaches the provider"
	"legacy|NoUnaskedRedelivery|PASS||guard: a legacy row never reaches the provider"
	"legacy|OneOutcomePerAttempt|FAIL||finding F4: heldStarts claim plus writeFailure give two outcomes for one attempt"
	"legacy|TerminalStays|PASS||guard: an ended legacy row is never rewritten"
	"legacy|ReceiptAgrees|PASS||guard: the receipt matches the row"
	"control|OneOutcomePerAttempt|FAIL|ControlOutcome|teeth: recordControlOutcome without its status and attempt WHERE"
	"control|NoUnaskedRedelivery|FAIL|RecoverySkipsRun|teeth: prepareRecovery resets a control row a fiber is executing"
	"control|ReceiptAgrees|FAIL|SweepReceipt|teeth: refuseProjectCommand fails the row but not its receipt"
	"control|TerminalStays|FAIL|ClaimStatus|teeth: markRunning claims a row that already ended"
	"control|TerminalStays|PASS|ClaimCas|gap: ClaimStatus covers for ClaimCas, so no rule catches ClaimCas alone"
	"ledger|OneOutcomePerAttempt|FAIL|LedgerOutcome|teeth: runLedgerEffect's outcome write without its guard"
)

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
guard_broke=0
finding_gone=0
harness=0

# sync-guards.mjs reads src/ relative to the repo root and writes RunExecution.tla plus one cfg per kind.
(cd "$root" && node "$here/sync-guards.mjs" "$work/gen") >"$work/sync.txt" 2>&1
sync_rc=$?
sed 's/^/sync-guards: /' "$work/sync.txt" | head -c 2000
case "$sync_rc" in
	0) ;;
	1) guard_broke=1; echo "MISMATCH  sync-guards: a guard is gone from the code, or writeFailure gained one (read SKILL.md)" ;;
	*) echo "sync-guards failed (exit $sync_rc)"; exit 3 ;;
esac

for row in "${rows[@]}"; do
	IFS='|' read -r kind rule expected drops meaning <<<"$row"
	run="$work/run"
	mkdir -p "$run"
	cp "$work/gen/RunExecution.tla" "$run/"
	cfg="$(grep -v '^INVARIANT' "$work/gen/$kind.cfg")"
	for guard in ${drops//,/ }; do
		cfg="$(sed -E "/Guards = /{s/\"$guard\"(, )?//;s/, \}/}/;}" <<<"$cfg")"
	done
	printf '%s\nINVARIANTS TypeOK %s\n' "$cfg" "$rule" >"$run/run.cfg"
	(cd "$run" && "$tlc" -config run.cfg -workers auto -metadir "$run/meta" RunExecution.tla >"$run/out.txt" 2>&1)
	tlc_rc=$?
	# TLC missing: a broken sync-guards row still wins (exit 1 outranks 3).
	if [ "$tlc_rc" -eq 127 ]; then cat "$run/out.txt" >&2; exit $((guard_broke ? 1 : 3)); fi
	if grep -q "Invariant $rule is violated" "$run/out.txt"; then got=FAIL
	elif grep -q "No error has been found" "$run/out.txt"; then got=PASS
	else got=ERROR; fi
	label="$kind $rule${drops:+ [without $drops]}"
	if [ "$got" = "$expected" ]; then
		echo "ok        $label: $got ($meaning)"
	else
		echo "MISMATCH  $label: expected $expected, got $got ($meaning)"
		if [ "$got" = ERROR ]; then harness=1; tail -c 1500 "$run/out.txt"
		elif [[ "$meaning" == finding* ]]; then finding_gone=1
		else guard_broke=1; fi
	fi
	rm -rf "$run"
done
if [ "$guard_broke" = 1 ]; then exit 1; fi
if [ "$harness" = 1 ]; then exit 3; fi
exit "$((finding_gone * 2))"
