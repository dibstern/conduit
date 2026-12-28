#!/usr/bin/env bash
# Model-check every rule once and compare against the coverage record in SKILL.md.
# Exit 0: every row matched. 1: a guard or teeth row broke. 2: a known finding no longer
# reproduces (maybe fixed: update SKILL.md). 3: TLC errored or is not installed.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
tlc="$(git -C "$here" rev-parse --show-toplevel)/scripts/tlc.sh"

# spec | rule | expected | constant overrides | what the row means
rows=(
	"ForegroundShutdown|RestartKeepsChildren|PASS||guard: exit 75 only when every child was kept"
	"ForegroundShutdown|AnsweredStopStays|PASS||guard: Shutdown answers from the Keeper's decision (F1 fixed)"
	"ForegroundShutdown|StopIsFull|PASS||guard: exit 0 stops every child unless SIGKILLed"
	"ForegroundShutdown|SignalAloneKeeps|PASS||guard: a signal alone exits 75 and keeps every child"
	"ForegroundShutdown|AnsweredStopStays|FAIL|AnswerAfterDecision=FALSE|teeth: Shutdown answers before the decision"
	"ForegroundShutdown|StopIsFull|FAIL|FirstWins=FALSE|teeth: the Keeper changes its decision"
	"ForegroundShutdown|RestartKeepsChildren|FAIL|FirstWins=FALSE|teeth: the Keeper changes its decision"
	"ForegroundShutdown|SignalAloneKeeps|FAIL|ReadsRequest=FALSE|teeth: finalizers kill unconditionally"
	"ProjectWakes|WakeNotLost|FAIL||finding F2: a failed wake open leaves waking=true"
	"ProjectWakes|QueueNoDuplicates|PASS||guard: the waking flag dedupes wakes"
	"ProjectWakes|NoCrossProjectWait|FAIL||finding F3: routing waits on another project's build"
	"ProjectWakes|WakeNotLost|PASS|Failures=FALSE|without failures no wake is lost (K >= projects)"
	"ProjectWakes|WakeNotLost|FAIL|Failures=FALSE K=1|teeth: sliding queue smaller than pending projects"
	"ProjectWakes|WakeNotLost|PASS|ResetOnFail=TRUE|a fix that clears waking on failure holds"
	"ProjectWakes|NoCrossProjectWait|PASS|Projects={p1}|F3 needs two projects"
	"KeeperLink|OneStoreHolder|PASS||guard: the server lease excludes a killed Keeper's daemon"
	"KeeperLink|ListeningBeforeConnection|PASS||guard: listening answers serving before any connection"
	"KeeperLink|NoRefusedWhileServing|PASS||guard: a second Keeper leaves a live CLI socket alone"
	"KeeperLink|OneStoreHolder|FAIL|LeaseGuards=FALSE|teeth: takeover without the lease"
	"KeeperLink|OneStoreHolder|PASS|LeaseGuards=FALSE KeeperDies=FALSE|two generations need a killed Keeper"
	"KeeperLink|ListeningBeforeConnection|FAIL|ListenFirst=FALSE|teeth: held CLI connections passed on serving"
	"KeeperLink|NoRefusedWhileServing|FAIL|ProbeSocket=FALSE|teeth: a second Keeper unlinks the live socket"
	"KeeperReplace|OneStoreHolder|PASS||guard: a Replace never has two generations in the store"
	"KeeperReplace|NoRefused|PASS||guard: no refused connection across a Replace and its failures"
	"KeeperReplace|HeldForNext|PASS||guard: after warmed, new connections wait for the candidate"
	"KeeperReplace|OneCandidate|PASS||guard: back-to-back Replaces coalesce"
	"KeeperReplace|StopIsFull|PASS||guard: a stop during a Replace still stops every child"
	"KeeperReplace|NeverEmpty|PASS||guard: a running Keeper always has a generation"
	"KeeperReplace|CrashRestarts|PASS||guard: a generation lost after one said it started is restarted"
	"KeeperReplace|OnlyStopKills|PASS||guard: a crash, its restart and a self-update keep the runners"
	"KeeperReplace|OneStoreHolder|PASS|LeaseGuards=FALSE|waiting for the old generation's exit alone excludes"
	"KeeperReplace|OneStoreHolder|PASS|WaitForExit=FALSE|the server lease alone excludes"
	"KeeperReplace|OneStoreHolder|FAIL|WaitForExit=FALSE LeaseGuards=FALSE|teeth: takeOver before the old exits, without the lease"
	"KeeperReplace|NoRefused|FAIL|KeepOldPort=FALSE|teeth: a port change closes the old port before binding"
	"KeeperReplace|HeldForNext|FAIL|HoldFirst=FALSE|teeth: routing goes on to the generation stepping down"
	"KeeperReplace|OneCandidate|FAIL|Coalesce=FALSE|teeth: a replace during a Replace spawns another candidate"
	"KeeperReplace|StopIsFull|FAIL|RoutedStops=FALSE|teeth: ask{stop} from the generation stepping down for a Replace"
	"KeeperReplace|NeverEmpty|FAIL|SettlesOnExit=FALSE|teeth: the Keeper outlives its last generation"
	"KeeperReplace|CrashRestarts|FAIL|RestartsLost=FALSE|teeth: the Keeper exits 1 when its serving generation crashes"
	"KeeperReplace|OnlyStopKills|FAIL|UpdateKeeps=FALSE|teeth: a self-update steps down stopping the children"
)

work="$(mktemp -d)"
trap 'wait; rm -rf "$work"' EXIT
guard_broke=0
finding_gone=0
harness=0

# One TLC run per row, so one violation cannot hide another. Output goes to $work/<row number>/.
run_row() { # row number
	local run="$work/$1" spec rule expected overrides meaning
	IFS='|' read -r spec rule expected overrides meaning <<<"${rows[$1]}"
	mkdir "$run"
	cp "$here/$spec.tla" "$run/"
	{
		echo "CONSTANTS"
		awk '/^CONSTANTS/{on=1;next} /^[A-Z]+[ \t]*$|^SPECIFICATION|^INVARIANT/{on=0} on && /=/' "$here/$spec.cfg" |
			while IFS='=' read -r name value; do
				name="$(echo "$name" | tr -d ' \t')"
				for o in $overrides; do [ "${o%%=*}" = "$name" ] && value="${o#*=}"; done
				echo "    $name = $value"
			done
		echo "SPECIFICATION Spec"
		echo "INVARIANTS TypeOK $rule"
	} >"$run/run.cfg"
	(cd "$run" && "$tlc" -config run.cfg -workers 1 -metadir "$run/meta" "$spec.tla" >out.txt 2>&1)
	echo $? >"$run/rc"
}
for i in "${!rows[@]}"; do
	while [ "$(jobs -rp | wc -l)" -ge 8 ]; do sleep 0.05; done
	run_row "$i" &
done
wait

for i in "${!rows[@]}"; do
	IFS='|' read -r spec rule expected overrides meaning <<<"${rows[$i]}"
	out="$work/$i/out.txt"
	[ "$(cat "$work/$i/rc")" = 127 ] && cat "$out" && exit 3
	if grep -q "Invariant $rule is violated" "$out"; then got=FAIL
	elif grep -q "No error has been found" "$out"; then got=PASS
	else got=ERROR; fi
	label="$spec $rule${overrides:+ [$overrides]}"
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
