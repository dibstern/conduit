#!/bin/sh
# Check the permission-prompt model against the code. Run from anywhere in the repo:
#   .agents/skills/verify-interactions/check.sh            anchors, gate, known findings
#   .agents/skills/verify-interactions/check.sh break NAME the model with one guard broken
# Exit 0: baseline. 1: a guard is gone from the code, or a rule broke in the gate.
# 2: a known finding no longer shows in the model. 3: TLC errored or is not installed.
set -u
dir=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$dir" rev-parse --show-toplevel)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$dir/PermissionAnswer.tla" "$work/"

# tlc NAME FIX BREAK RULE... -> prints the result line, returns 0 when every rule holds
tlc() {
	name=$1 fix=$2 brk=$3
	shift 3
	{
		printf 'SPECIFICATION Spec\nCONSTANTS\n    MaxRestarts = 1\n    Fix = %s\n    Break = "%s"\nINVARIANTS\n    TypeOK\n' "$fix" "$brk"
		for rule in "$@"; do printf '    %s\n' "$rule"; done
	} >"$work/$name.cfg"
	(cd "$work" && "$root/scripts/tlc.sh" -workers 1 -deadlock \
		-config "$name.cfg" -metadir "$work/states-$name" PermissionAnswer.tla) >"$work/$name.out" 2>&1
	if grep -q "No error has been found" "$work/$name.out"; then
		echo "  $name: every rule holds ($(grep -o '[0-9]* distinct states found' "$work/$name.out" | tail -1))"
		return 0
	fi
	violated=$(grep -o "Invariant [A-Za-z]* is violated" "$work/$name.out")
	if [ -z "$violated" ]; then
		echo "  $name: TLC did not finish:"
		tail -c 1500 "$work/$name.out"
		exit 3
	fi
	echo "  $name: $violated in $(grep -c '^State [0-9]*:' "$work/$name.out") states. Path:"
	grep '^State [0-9]*:' "$work/$name.out" | sed 's/ line .*//; s/<//; s/>//; s/^/    /'
	return 1
}

safety="OneAnswerWins ProviderGetsWinningAnswer NoWaiterLeftHanging"

if [ "${1:-}" = break ]; then
	case "${2:-}" in
	admission | timeout-pending | ingest-redelivered | delete-only) ;;
	*) echo "usage: check.sh break admission|timeout-pending|ingest-redelivered|delete-only"; exit 1 ;;
	esac
	echo "Model with Break = \"$2\" (the ingestion fix on, so only the break shows):"
	# shellcheck disable=SC2086
	for rule in $safety; do tlc "break-$rule" TRUE "$2" $rule; done
	exit 0
fi

# 1. Anchors: each guard the model relies on, as text in the code. A missing anchor means the
#    code moved or a guard was dropped; the Break named in brackets models the dropped guard.
fail=0
anchor() {
	if ! grep -Fq -- "$3" "$root/$2"; then
		echo "ANCHOR GONE [$1] $2: $3"
		fail=1
	fi
}
echo "Anchors:"
anchor admission src/lib/provider/orchestration-engine.ts "status = 'pending'"
anchor timeout-pending src/lib/persistence/effect/run-ledger-store.ts "WHERE type = 'permission' AND status = 'pending'"
anchor timeout-pending src/lib/provider/run-ledger/run-ledger-decider.ts "interaction.resolved ||"
anchor timeout-one-write src/lib/domain/persistence/Services/run-ledger-scheduler.ts "yield* answerTimedOutPermissions("
anchor ingest-redelivered src/lib/domain/project-services/Services/provider-runtime-ingestion-service.ts 'stored.status === "resolved";'
anchor delete-only src/lib/provider/project-event-sink.ts "deps.pendingInteractions.resolvePermissionRequest("
anchor delete-only src/lib/domain/project-services/Services/pending-interaction-service.ts "Deferred.succeed(handle.waiter, response)"
anchor runner-late-answer src/lib/provider/runner/runner-sink-bindings.ts "binding.permissions.has(requestId)"
anchor finding-F1 src/lib/persistence/effect/projectors-effect.ts "WHERE id = \${event.data.id} AND session_id = \${event.sessionId} AND type = 'permission'"
# F1 also needs the resolve UPDATE to lack a status guard; the anchor above survives one appended to its line.
if grep -F -A3 "SET status = 'resolved', decision = \${event.data.decision}" \
	"$root/src/lib/persistence/effect/projectors-effect.ts" | grep -q "status = 'pending'"; then
	echo "ANCHOR GONE [finding-F1] projectors-effect.ts: the permission.resolved UPDATE now checks status = 'pending'"
	fail=1
fi
if [ "$fail" = 1 ]; then
	echo "A guard or finding anchor is gone. Read the diff at that spot, then run: check.sh break NAME"
	echo "for the bracketed name (or update the model and this list if the change is intended)."
	exit 1
fi
echo "  all present"

# 2. Gate: with the ingestion fix modelled, every safety rule must hold.
echo "Gate (Fix = TRUE):"
# shellcheck disable=SC2086
tlc gate TRUE none $safety || exit 1

# 3. Known findings at the sync commit: each must still break.
echo "Known findings (expected to break until fixed):"
gone=0
# finding NAME RULE: still reproduces only when TLC breaks RULE itself, not TypeOK or another rule.
finding() {
	tlc "$1" FALSE none "$2" && return 1
	[ "$violated" = "Invariant $2 is violated" ]
}
finding F1-OneAnswerWins OneAnswerWins || gone=1
finding F2-PromptSurvivesRestart PromptSurvivesRestart || gone=1
if [ "$gone" = 1 ]; then
	echo "A known finding no longer breaks. Update SKILL.md's baseline before trusting this run."
	exit 2
fi
echo "Baseline."
