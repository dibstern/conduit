#!/bin/sh
# Check the question-answering model against the code. Run from anywhere in the repo:
#   .agents/skills/verify-question-answering/check.sh             anchors, gate, findings, replays
#   .agents/skills/verify-question-answering/check.sh break NAME  the model with one guard broken
# Exit 0: baseline. 1: a guard is gone from the code, a rule broke in the gate, or a guard
# replay failed. 2: a known finding no longer shows. 3: TLC errored or is not installed, or a
# replay could not run (needs the repo's dependencies: pnpm install).
set -u
dir=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$dir" rev-parse --show-toplevel)
work=$(mktemp -d)
# Each replay runs from test/unit, next to the tests whose helpers it imports; deleted on exit.
replay_ui=test/unit/components/zz-verify-question-answering-ui.test.ts
replay_input=test/unit/components/zz-verify-question-answering-input.test.ts
replay_draft=test/unit/domain/project-services/zz-verify-question-answering-messages.test.ts
trap 'wait; rm -rf "$work"; rm -f "$root/$replay_ui" "$root/$replay_input" "$root/$replay_draft"' EXIT
trap 'exit 130' INT TERM
cp "$dir/QuestionAnswering.tla" "$work/"

rules="DraftNeverLost StaleAnswerDiscarded OneAnswerPerQuestion AnsweredLeaves OneAnswerMessage"

# tlc NAME FIX BREAK RULE... -> prints the result line, returns 0 when every rule holds
tlc() {
	name=$1 fix=$2 brk=$3
	shift 3
	{
		printf 'SPECIFICATION Spec\nCONSTANTS\n    MaxReconnects = 1\n    Fix = %s\n    Break = "%s"\nINVARIANTS\n    TypeOK\n' "$fix" "$brk"
		for rule in "$@"; do printf '    %s\n' "$rule"; done
	} >"$work/$name.cfg"
	(cd "$work" && "$root/scripts/tlc.sh" -workers auto -deadlock \
		-config "$name.cfg" -metadir "$work/states-$name" QuestionAnswering.tla) >"$work/$name.out" 2>&1
	[ $? -eq 127 ] && cat "$work/$name.out" && exit 3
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

if [ "${1:-}" = break ]; then
	case "${2:-}" in
	shared-box | clear-on-send | keep-records | shared-text | late-mark | hold | open-without-row | \
		continuation-for-async | follow-up-without-call) ;;
	*)
		echo "usage: check.sh break shared-box|clear-on-send|keep-records|shared-text|late-mark|hold|"
		echo "                      open-without-row|continuation-for-async|follow-up-without-call"
		exit 1
		;;
	esac
	echo "Model with Break = \"$2\" (the F1 fix on, so only the break shows):"
	# shellcheck disable=SC2086
	for rule in $rules; do tlc "break-$rule" TRUE "$2" "$rule"; done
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
anchor late-mark src/lib/frontend/stores/permissions.svelte.ts "if (answers.has(key)) return Promise.resolve();"
anchor late-mark src/lib/frontend/stores/permissions.svelte.ts "answers.set(key, { answer, sent: false });"
anchor late-mark src/lib/frontend/stores/answering.svelte.ts "const sent = answerFor(answerKey(request)) !== undefined;"
anchor keep-records src/lib/frontend/stores/answering.svelte.ts "for (const key of pendingKeys) if (!keys.has(key)) records.delete(key);"
anchor keep-records src/lib/persistence/effect/projectors-effect.ts "provider_process_id = excluded.provider_process_id, provider_request_id = excluded.provider_request_id"
anchor shared-text src/lib/frontend/stores/answering.svelte.ts "records.get(answerKey(request)) ?? {"
anchor shared-text src/lib/frontend/components/input/InputArea.svelte "{#key answerKey(answering)}"
anchor shared-text src/lib/frontend/components/input/AnswerComposer.svelte "if (ok && answerState(request).questions[tab]?.text === sent) writeText(request, tab, \"\");"
anchor shared-box src/lib/frontend/components/input/AnswerComposer.svelte "oninput={(event) => writeText(request, progress.tab, event.currentTarget.value)}"
anchor clear-on-send src/lib/frontend/components/input/InputArea.svelte "const clearOnSend = textOverride === undefined && delivery !== \"steer\";"
anchor clear-on-send src/lib/frontend/components/input/InputArea.svelte "composerDraft.sendSucceeded(sentToSessionId, delivery === \"steer\", textOverride === undefined, unsentDraft)"
anchor open-without-row src/lib/frontend/utils/turns.ts "return tool.name === \"AskUserQuestion\" && question?.delivery === \"async\";"
anchor hold src/lib/frontend/stores/turn-panel.svelte.ts "handBacks.some((tool) => isOpenHandBack(tool, pendingQuestionFor(tool.id)))"
anchor continuation-for-async src/lib/frontend/utils/turns.ts "input?.[\"delivery\"] === undefined &&"
anchor follow-up-without-call src/lib/frontend/utils/turns.ts "/^async-question:[^:]+:(.+)\$/"
anchor follow-up-without-call src/lib/handlers/permissions.ts "commandId: \`async-question:\${question.requestId}\${question.toolCallId ? \`:\${question.toolCallId}\` : \"\"}\`,"
anchor follow-up-without-call src/lib/provider/codex/codex-item-mapper.ts "toolUseId: item.id,"
anchor finding-F1 src/lib/handlers/prompt.ts "text: input.draftText ?? text,"
anchor finding-F1 src/lib/domain/project-services/Services/input-drafts.ts "WHERE draft_key IN (\${keyOf(key)}, \${keyOf(actualKey)}, \${sessionId}) AND text = \${text}\`"
anchor finding-F1 src/lib/frontend/components/input/InputArea.svelte "...(textOverride === undefined ? { draftText } : {}),"
if [ "$fail" = 1 ]; then
	echo "A guard or finding anchor is gone. Read the diff at that spot, then run: check.sh break NAME"
	echo "for the bracketed name (or update the model and this list if the change is intended)."
	exit 1
fi
echo "  all present"

# The replays (4) run alongside the model runs (2 and 3).
cp "$dir/replays/answering.test.ts" "$root/$replay_ui"
cp "$dir/replays/input-area.test.ts" "$root/$replay_input"
cp "$dir/replays/messages-and-drafts.test.ts" "$root/$replay_draft"
(
	cd "$root" && CONDUIT_VITEST_CACHE_DIR=node_modules/.vite-formal-question-answering \
		pnpm exec vitest run --reporter=json --outputFile="$work/replays.json" \
		"$replay_ui" "$replay_input" "$replay_draft" >"$work/vitest.out" 2>&1
	echo $? >"$work/vitest.rc"
) &

# 2. Gate: with the F1 fix modelled, every rule must hold.
echo "Gate (Fix = TRUE):"
# shellcheck disable=SC2086
tlc gate TRUE none $rules || exit 1

# 3. Known findings at the sync commit: each must still break, on its own rule.
echo "Known findings (expected to break until fixed):"
gone=0
finding() {
	tlc "$1" FALSE none "$2" && return 1
	[ "$violated" = "Invariant $2 is violated" ]
}
finding F1-DraftNeverLost DraftNeverLost || gone=1

# 4. Replays against the real code: guard rows must pass at the sync commit and fail with
#    their break applied; finding rows pass while the finding still reproduces.
echo "Replays (vitest, real code):"
wait
vitest_rc=$(cat "$work/vitest.rc")
if [ ! -s "$work/replays.json" ]; then
	tail -c 2000 "$work/vitest.out"
	exit 3
fi
node -e '
	// Only a failed expect() means the recorded behaviour changed; a throw means the replay broke.
	const asserted = (t) => t.failureMessages.every((m) => m.startsWith("AssertionError"));
	for (const file of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).testResults)
		for (const t of file.assertionResults)
			console.log(`${t.status === "failed" && !asserted(t) ? "errored" : t.status}\t${t.title}`)
' "$work/replays.json" >"$work/replays.tsv"
broke=0
while IFS="$(printf '\t')" read -r result title; do
	case "$title" in F1*) kind=finding ;; *) kind=guard ;; esac
	if [ "$result" = passed ]; then
		echo "  ok        $title"
	else
		echo "  MISMATCH  $title: $result"
		case "$result:$kind" in
		errored:*) broke=3 ;;
		*:finding) [ "$broke" = 0 ] && broke=2 ;;
		*) broke=1 ;;
		esac
	fi
done <"$work/replays.tsv"
[ "$(wc -l <"$work/replays.tsv")" -ge 10 ] || { echo "  MISMATCH  a replay went missing"; broke=3; }
# Vitest fails a run on an unhandled error even when every row passed.
[ "$vitest_rc" != 0 ] && [ "$broke" = 0 ] && { echo "  MISMATCH  vitest failed outside the rows"; broke=3; }
if [ "$broke" != 0 ]; then
	tail -c 2500 "$work/vitest.out"
	exit "$broke"
fi
if [ "$gone" = 1 ]; then
	echo "A known finding no longer breaks. Update SKILL.md's baseline before trusting this run."
	exit 2
fi
echo "Baseline."
