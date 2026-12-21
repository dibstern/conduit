---
name: verify-steer-placement
description: Model-check with TLA+ where a steered message and the replies around it land in the transcript. Codex places a steer at its item/started echo and starts its reply there (startCodexSteerReply), Claude at the command's "started", Cursor at complete_delivered with nextMessage; the projector orders messages by first insert and the browser splits turns at each user message (segmentTurns). Use before changing steer placement or reply rotation in any of those runners, or when a steered message renders after its reply, a reply renders under the wrong steer, or a turn's activity is not split at a steer.
---

# verify-steer-placement

`SteerPlacement.tla` models one open run on a native-steer provider: the prompt, its reply, and the steers the user sends while it runs. The truth is what the model had read when it wrote each output. The transcript is the messages table in ordinal order: `nextOrdinal` is set at a message's first insert and never moves. The browser splits that order into turns at each user message, and only the last turn is live. Every output is checked against both.

## When it applies

Run it when a change touches a file in the coverage record below, or when you are chasing a steer that renders after its reply, a reply under the wrong steer, or a turn activity block that keeps running across a steer. OpenCode queues steers instead (`steering: "queue"`), so it is out of scope.

## How to run

```bash
pnpm verify:formal verify-steer-placement                                         # check.sh, then covered files changed since the sync commit
bash .agents/skills/verify-steer-placement/check.sh                               # one row per provider
bash .agents/skills/verify-steer-placement/check.sh --breaks                      # also every Broken variant below
bash .agents/skills/verify-steer-placement/check.sh Provider=codex Break=placeAtReply   # one ad-hoc run
bash .agents/skills/verify-steer-placement/check.sh Provider=codex 'Steers={"s1"}' skip=OutputInLiveTurn
```

`check.sh` with no arguments runs one TLC check per row and compares each to this file. Exit 0: every row matched. 1: a guard or Break row did not match. 2: a finding no longer reproduces, so update this file. 3: TLC errored or is not installed. TLC 1.7.4 comes from `scripts/tlc.sh`, which says how to install it if it is missing. Each row takes a second or two (408 distinct states).

For an ad-hoc run, any constant in `SteerPlacement.cfg` can be overridden as `KEY=VALUE` (`Provider` and `Break` take bare words), and `skip=RULE` drops one rule. It exits 0 when every rule holds and 1 when one breaks, printing the rule and the counterexample's step names.

Read a full counterexample, or draw the state chart, with `/statechart`. `Chart.cfg` is the small bound that fits its chart budget (Codex, one steer), and `view.mjs` is the plain-words view module for it.

## Rules

1. **ReplyUnderItsSteer**: every output renders in the turn of the message the model was answering when it wrote it.
2. **OutputInLiveTurn**: output lands in the live turn: when it is stored, no user message sits below it.
3. **EverySteerShown** (liveness): every steer the provider accepts reaches the transcript.

## Broken variants

Each must fail. If one passes, the model no longer reaches that code path: fix the model before trusting the baseline.

| Break | Real-code edit it mirrors | Fails |
|---|---|---|
| `noRotation` (Codex) | `codex-runner-payload.ts` echo handler: drop the `startCodexSteerReply` call, so output after the echo extends the reply above the steer | ReplyUnderItsSteer |
| `noRotation` (Cursor) | `cursor-turn-events.ts` `steerDelivered`: drop `this.nextMessage = true` | ReplyUnderItsSteer |
| `placeAtReply` (one steer) | `codex-runner-payload.ts` `steer`: emit `place-user-message` when the `turn/steer` reply returns (the code before 2026-12-21) | OutputInLiveTurn |
| `placeAtReply` (two steers) | the same; `skip=OutputInLiveTurn` | ReplyUnderItsSteer |

## Findings

None open. Fixed on 2026-12-21, now the `placeAtReply` rows:

- Codex placed a steer at its `turn/steer` reply. The app-server client settles a reply's Deferred straight from the reader (`client.ts` ~L224), while notifications wait in a queue (~L194). Output Codex wrote before it read the steer could still be handled after the reply, so it streamed into the reply above the steer: a turn that no longer rendered as live, while the steer's empty turn did.
- With two steers, the second steer's reply could be handled before the first steer's queued echo. The second steer then landed above the first steer's reply, so that reply rendered under the wrong steer. This holds even if steer requests are serialized.

Codex now places the steer at its echo, as Claude and Cursor place theirs when the provider reads them. A steer stays in the composer until it lands (`turn.svelte.ts` `showsAtOnce`).

## Coverage record

Sync commit: `a6a1c6335`. Move it forward only after you have confirmed the model still describes the code at the new commit: re-read each row below and rerun `check.sh --breaks`.

Covered files: `src/lib/provider/codex/codex-runner-payload.ts`, `src/lib/provider/codex/codex-item-mapper.ts`, `src/lib/provider/codex/app-server/client.ts`, `src/lib/provider/cursor/cursor-runner-payload.ts`, `src/lib/provider/cursor/cursor-turn-events.ts`, `src/lib/provider/claude/claude-runner-payload.ts`, `src/lib/provider/claude/claude-event-translator.ts`, `src/lib/persistence/effect/projectors-effect.ts`, `src/lib/frontend/utils/turns.ts`.

| Model action | Real code |
|---|---|
| `Init` | the prompt is placed and its reply created when the turn starts (`codex-runner-payload.ts` `acceptInput` ~L617-645) |
| `YouSteer` | Codex `steer` sends `turn/steer` (~L1411); Claude's prompt queue; Cursor's steer send (`cursor-runner-payload.ts` ~L458-475) |
| `ModelReadsSteers` | the provider reads every waiting steer at its next model call and echoes each: Codex `item/started` userMessage with `clientId`, Claude command `started`, Cursor `complete_delivered` |
| `ModelWrites` | a delta, reasoning or message item on the provider's stream |
| `ReplyHandled` | the Codex `turn/steer` reply (`client.ts` ~L207-224); places nothing unless `Break=placeAtReply` |
| `EchoHandled` | Codex: `place-user-message`, then `startCodexSteerReply` (`codex-runner-payload.ts` ~L1078-1123, `codex-item-mapper.ts` ~L775). Claude: `placeUserMessageEffect(unplaced)` at started (`claude-runner-payload.ts` ~L2993). Cursor: `place-user-message` (~L490) and `steerDelivered` (`cursor-turn-events.ts` ~L233-237) |
| `OutputHandled` | the message output is written to; Claude starts one per SDK message id (`claude-event-translator.ts`), Cursor when `nextMessage` is set |
| `Place` | `message.created` for an existing id keeps its ordinal (`projectors-effect.ts` `nextOrdinal` ~L179, upsert ~L1302) |
| `TurnOf`, `InLastTurn` | `turns.ts` `segmentTurns` (~L241) |

Bounds: 2 steers, 3 outputs, one open run. Weak fairness on reading steers and on conduit handling every reply, echo and output. The model assumes Claude's `started` arrives between API messages and Cursor's `complete_delivered` arrives in order with its stream.

## Real bug or modeling error

Replay the counterexample against the code, step by step, through the rows above. It is a real bug only if every step is something the code allows, in that order. If a step does something the code forbids, or skips a guard the code has, the model is wrong: fix the action and cite the line. The regression test `steer echoes the second input once on the executing turn` (`test/integration/daemon/codex-control.test.ts`) holds Codex's echo behind a timestamp gate, which is how to replay a Codex path.

## Updating the model

When you change covered code, change the matching action in the same commit and cite the new line. Add a `Break` value for any new guard and a row for it in `check.sh`, check that it fails, then check that the baseline passes. Keep every model element tied to a file and symbol.

## Not covered

- Tools: the projector keys `tool.completed` by part id, so a tool stays with the message it started in.
- Interrupts and Stop. An accepted Codex steer whose echo never comes is unplaced; if its turn fails, `runner-turn-failure.ts` returns it to the queue.
- A Codex turn that Codex itself starts for a steer after the host turn ended (`wake`): `acceptInput` creates an empty reply before the steer's echo places it.
- Turn-row ownership and cost. Claude's assistant messages after a steer stay parented to the prompt, because `currentUserMessageId` does not move for a placed steer.
- Continuation steers, which reuse a cut-off message.
