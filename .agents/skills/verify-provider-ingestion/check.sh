#!/usr/bin/env bash
# verify-provider-ingestion: derive the model's code-shape switches from the
# real code, run TLC on the baseline and the known findings, then replay the
# findings against the real code.
#
#   bash .agents/skills/verify-provider-ingestion/check.sh            # baseline + findings + replays
#   bash .agents/skills/verify-provider-ingestion/check.sh --breaks   # also show every rule failing on a broken switch
#
# TLC 1.7.4 comes from scripts/tlc.sh; the replays need node_modules.
# Exit 0: the baseline passes, every known finding is still exactly as recorded,
# and both replays agree. 1: a guard or break row broke. 2: a known finding no
# longer reproduces (fixed? update SKILL.md). 3: TLC or a replay harness errored.
set -uo pipefail
skill="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$skill/../../.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/verify-provider-ingestion.XXXXXX")"
guard_broke=0 finding_gone=0 harness=0
# Keep the work dir (TLC outputs and traces) only when something did not match.
trap 'wait; [ "$guard_broke$finding_gone$harness" = 000 ] && rm -rf "$work"' EXIT
cp "$skill/OpenCodeIngestion.tla" "$work/"

# The replays against the real code run alongside the models; their results print last.
cd "$repo"
replays="replay-foreign-abort replay-repair-budget"
for replay in $replays; do
  (node_modules/.bin/tsx "$skill/$replay.ts" > "$work/$replay.log" 2>&1; echo $? > "$work/$replay.rc") &
done

# --- Anchors: each switch is TRUE only while the code still has the guard. ---
has() { perl -0777 -ne "exit(/$2/ ? 0 : 1)" "$repo/$1" && echo TRUE || echo FALSE; }
wiring=src/lib/provider/opencode/sse-wiring.ts
ingress=src/lib/domain/project-services/Services/opencode-runtime-ingress-service.ts
sse=src/lib/provider/opencode/sse-stream.ts
chain=$(has $wiring 'Effect\.andThen\(Fiber\.await\(previous\), handle\)')
bump=$(has $ingress 'this\.historyRevisions\.set\(\s*sessionId,\s*\(this\.historyRevisions\.get\(sessionId\) \?\? 0\) \+ 1,?\s*\);\s*const result = yield\* this\.sessionGate\(sessionId\)')
compare=$(has $ingress 'historyRevision !== \(this\.historyRevisions\.get\(sessionId\) \?\? 0\)')
revision=$([ "$bump$compare" = TRUETRUE ] && echo TRUE || echo FALSE)
endClears=$(has $sse '\/\/ Stream ended[^\n]*\n\s*if \(this\.running\) \{\s*this\.connected = false;')
abortClears=$(has $sse 'raw\.name === "AbortError" && !this\.staleTeardown\) \{[^}]*this\.connected = false')
echo "anchors: ChainAwaitsPrevious=$chain BackfillChecksRevision=$revision (bump=$bump compare=$compare) EndClearsConnected=$endClears AbortClearsConnected=$abortClears"

cfg() { # name N ForeignAbort Chain Revision EndClears AbortClears
  cat > "$work/$1.cfg" <<EOF
SPECIFICATION Spec
CONSTANTS
    N = $2
    MaxDrops = 2
    MaxAttempts = 3
    ForeignAbort = $3
    ChainAwaitsPrevious = $4
    BackfillChecksRevision = $5
    EndClearsConnected = $6
    AbortClearsConnected = $7
INVARIANTS
    TypeOK
    LiveInOrder
    NoLiveWriteLost
    HealthHonest
    GapRecovered
EOF
}
tlc() { # name -> prints "pass" or the first violated rule
  (cd "$work" && "$repo/scripts/tlc.sh" -workers auto -config "$1.cfg" \
    -metadir "meta-$1" OpenCodeIngestion.tla > "$1.out" 2>&1)
  local rule; rule=$(grep -oE 'Invariant [A-Za-z]+ is violated' "$work/$1.out" | head -1 | cut -d' ' -f2)
  if grep -q 'No error has been found' "$work/$1.out"; then echo pass
  elif [ -n "$rule" ]; then echo "$rule"
  elif grep -q 'Deadlock reached' "$work/$1.out"; then echo deadlock
  else echo "tlc-error"; fi
}

expect() { # name expected [finding]
  local got; got=$(tlc "$1")
  if [ "$got" = "$2" ]; then echo "ok    $1: $got"; return; fi
  echo "FAIL  $1: expected $2, got $got (trace: $work/$1.out)"
  if [ "$got" = tlc-error ]; then harness=1; tail -c 1500 "$work/$1.out"
  elif [ "${3:-}" = finding ] && [ "$got" = pass ]; then finding_gone=1
  else guard_broke=1; fi
}

cfg Baseline 3 FALSE "$chain" "$revision" "$endClears" "$abortClears"
expect Baseline pass

# Known findings. Each expectation flips to pass when its fix lands; then
# update SKILL.md's findings and this line together.
cfg ForeignAbort 3 TRUE "$chain" "$revision" "$endClears" "$abortClears"
[ "$abortClears$endClears" = TRUETRUE ] && expect ForeignAbort pass || expect ForeignAbort HealthHonest finding
cfg RepairBudget 4 FALSE "$chain" "$revision" "$endClears" "$abortClears"
expect RepairBudget GapRecovered finding

if [ "${1:-}" = "--breaks" ]; then
  cfg BreakChain 3 FALSE FALSE TRUE TRUE TRUE;        expect BreakChain LiveInOrder
  cfg BreakRevision 3 FALSE TRUE FALSE TRUE TRUE;     expect BreakRevision NoLiveWriteLost
  cfg BreakEndClears 3 FALSE TRUE TRUE FALSE TRUE;    expect BreakEndClears HealthHonest
  cfg BreakEndClearsGap 3 FALSE TRUE TRUE FALSE TRUE
  sed -i.bak '/HealthHonest/d' "$work/BreakEndClearsGap.cfg"; expect BreakEndClearsGap GapRecovered
fi

# Replays: exit 0 = the recorded finding still reproduces.
wait
for replay in $replays; do
  r=$(cat "$work/$replay.rc")
  grep -vE 'DEP0205|trace-deprecation|INFO' "$work/$replay.log" | tail -c 600
  case $r in
    0) echo "ok    $replay: finding reproduces" ;;
    2) echo "FAIL  $replay: finding no longer reproduces (fixed? update the skill)"; finding_gone=1 ;;
    *) echo "FAIL  $replay: harness error ($r)"; harness=1 ;;
  esac
done
[ "$guard_broke$finding_gone$harness" = 000 ] || echo "work dir: $work"
[ "$guard_broke" = 1 ] && exit 1
[ "$harness" = 1 ] && exit 3
exit $((finding_gone * 2))
