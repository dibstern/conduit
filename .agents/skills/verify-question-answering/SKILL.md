---
name: verify-question-answering
description: Model-check answering questions in one browser tab with TLA+ - the Answering module (answering.svelte.ts), the approvals rows and answers in permissions.svelte.ts, the Question dock, Answer mode and the Answer box, "Send as a message instead", the parked composer draft, and the Answer messages that turns.ts derives - raced by questions settled elsewhere, a reconnect, a second question docking and the Codex async follow-up. Replays every guard against the real stores, components and helpers. Use when changing dockedRequests, writeText, submitAnswers, declineQuestion, the records cleanup effect, sendAnswer or answerFor, InputArea's answering/sendMessage/clearOnSend, AnswerComposer's sendAsMessage, isOpenHandBack, isAnsweredQuestion, asyncAnsweredQuestions, asyncAnswerFollowUp, prompt.ts draftText, or input-drafts.ts send. Also use when asked whether an answer can be sent twice, whether typed text can reach the wrong question, or whether answering can lose the composer draft.
---

# Verify question answering

One session in one browser tab, with two questions: an async Codex question ("Answer anytime") and a blocking one, so the blocking one takes the dock whenever both are pending. The tab holds the pending rows from the approvals subscription, the typed answer records, the answers in flight and the draft the reader parked in the composer. Answer mode and the dock are derived from that state, as in the code. These interleave: a question is asked and its row arrives; another tab, a timeout or a stopped turn settles it and question.resolved arrives; the reader types, submits, dismisses or sends the text as a message, and each call succeeds, fails or loses its reply; the connection drops and the snapshot replays the pending rows; the server admits a message, which clears a matching draft and retires older async questions; the transcript receives the tool result and the async follow-up. Each step is one handler run between awaits. The server is one abstract actor: the first answer wins, and question.resolved reaches every tab. `QuestionAnswering.tla` explores every interleaving, with at most one reconnect.

## Rules

| Rule | Plain sentence | Harm if broken |
|---|---|---|
| `DraftNeverLost` | However Answer mode ends, the parked draft comes back unchanged, in the tab and on the server. | The reader's half-written message is gone after answering a question. |
| `StaleAnswerDiscarded` | A typed answer never outlives its pending row, and no answer goes out with text typed for another question. | An old answer reappears on a later question, or one question's text answers another. |
| `OneAnswerPerQuestion` | This tab has at most one answer per answerKey that has not failed, whether from Enter, a click, Dismiss, the Q&A card or a replayed row. | Two answers race; the second is refused and its error shows on an answered question. |
| `AnsweredLeaves` | At rest, a settled question has no row, no dock, no Answer mode, no open hand-back in the transcript and no Turn held open. | The old `hold()` bug: a Turn or dock stays open for a question nobody waits on. |
| `OneAnswerMessage` | At rest, each answered question has exactly one Answer message (the blocking question's Continuation, or the async question's follow-up), and an unanswered one has none. | The answer shows twice, or not at all. |

`TypeOK` holds too.

## Baseline at the sync commit

`StaleAnswerDiscarded`, `OneAnswerPerQuestion`, `AnsweredLeaves`, `OneAnswerMessage` and `TypeOK` hold. One known finding breaks; it is not a regression.

**F1, `DraftNeverLost` (6 states).** "Send as a message instead" clears a parked composer draft whose text equals the typed answer. Filed as bead `conduit-test-l1xk8`.
1. A blocking question is asked (`Ask`); the composer holds a parked draft "yes".
2. Its row arrives and docks; Answer mode takes the composer over (`RowArrives`).
3. The reader types "yes" in the Answer box (`ReaderTypes`).
4. "Send as a message instead": `AnswerComposer.svelte` `sendAsMessage` calls `InputArea.svelte` `sendMessage(text)`, which starts with `clearOnSend = false` but still names the session's `draftKey` and omits `draftText` (`SendAsMessage`).
5. The server admits it (`MessageAdmitted`): `handlers/prompt.ts` sets the draft to `{ key: input.draftKey ?? session, text: input.draftText ?? text }`, so `session-inbox.ts` `decideSubmit` runs `input-drafts.ts` `send`, whose `UPDATE input_drafts SET text = '' WHERE draft_key IN (...) AND text = <message text>` empties the parked draft and publishes it. The tab's `composer-draft/state.ts` `ServerTextReceived` takes the pushed "" because the text is synced and "" is not in flight, so the composer is empty when the question leaves.

Every override send (Continue., `/compact`, `/goal clear`) has the same shape, so any of them clears an identical parked draft. Replayed: **yes, by seam**. `F1 server` drives the real `InputDraftsTag.send` against SQLite with no `draftText` and sees the draft cleared; `F1 client` drives the real composer-draft reducer through the override send and the pushed "" and sees the composer emptied. The two seams were not driven together in one running daemon. `Fix = TRUE` sketches a fix: a message sent from the Answer box names no draft to clear. Omitting `draftKey` alone is not enough, because `prompt.ts` defaults the key to the session. With the fix every rule holds. Not implemented.

## Does my change touch this?

Yes if the diff touches a symbol in the coverage record, or changes: how a pending row maps to a dock or Answer mode; when an answer record is written, cleared or deleted; when `sendAnswer` marks an answer and when the controls read that mark; what the approvals snapshot does to rows and records; what an override send tells the server about the composer draft, or what the server clears; how the transcript decides a question is open or answered; what the async follow-up's `commandId` carries.

## Run

```bash
pnpm verify:formal verify-question-answering
```

It runs `check.sh`, then lists the covered files that changed since the sync commit. `bash .agents/skills/verify-question-answering/check.sh` runs the check alone. TLC comes from `scripts/tlc.sh`, which says how to install it if it is missing. The check takes about ten seconds and does four things:
1. **Anchors.** Greps each guard the model relies on. `ANCHOR GONE [name]` means the code moved or a guard was dropped. Read the diff there, then run `check.sh break name` to see what the dropped guard allows (names: `shared-box`, `clear-on-send`, `keep-records`, `shared-text`, `late-mark`, `hold`, `open-without-row`, `continuation-for-async`, `follow-up-without-call`). For `finding-F1`, read the change: if it fixes F1, follow "Update" below.
2. **Gate.** With `Fix = TRUE`, every rule must hold (1,199,427 distinct states, a few seconds).
3. **Known findings.** F1 must still break `DraftNeverLost`, with the path above.
4. **Replays.** Copies `replays/*.test.ts` into `test/unit/` as `zz-verify-question-answering-*` (deleted on exit) and runs them with vitest. Each guard row is titled with its break and must pass; it fails when that break is applied to the code. The `F1` rows pass while F1 reproduces.

Exit 0 is the baseline. 1: an anchor is gone, the gate broke, or a guard replay failed. 2: a known finding no longer breaks (in TLC or its replay), so update this file. 3: TLC errored or is not installed, or a replay threw instead of failing an assertion, or Vitest failed the run outside the rows (run `pnpm install`).

Then read the model with the pstack `/statechart` skill, on copies in a scratch folder outside the repo: `QuestionAnswering.tla` with `QuestionAnswering.cfg` and the view `view.mjs`. The model is far past the chart's 500-state budget, so it draws only bug paths: on the cfg as written, exactly F1's path above, with the other rules reported as not checked (its reruns stop at 100,000 states; the gate above checks them). To read a guard, give it a scratch cfg with `Fix = TRUE`, one `Break` and that break's rule. Read every TLC result through it.

## Real bug or modeling error

- The model breaks a rule. Map each step of the path to its code through the action comments. If a step that the model splits is one synchronous run in the code (one Svelte flush, one reducer step, one write transaction), or a guard the code has is missing from the action, the model is wrong: fix the action.
- An anchor is gone but `check.sh break` holds every rule. The guard may be redundant now. Check the code before deleting the anchor.
- A guard replay fails while every anchor is present: the code changed the behaviour without touching the guard's text. Read the failing assertion; it names the break.
- Both the path and the code agree: a real bug. Report the numbered path in code terms, as above, add a replay row titled `F<n>`, and file it.

## Update when the change is intended

1. Edit the action that stands for the changed code. Keep one model step per handler run that another actor can interleave with: a subscription envelope applied, an rpc call and its reply, a server write transaction, a pushed draft, one user event.
2. Never weaken a rule to make a run pass. If a fix closes F1, fold `Fix` into `MessageAdmitted`, set the baseline to every rule holding, drop F1 from `check.sh` and flip the `F1` replay rows into guards of the fix.
3. Update the anchors in `check.sh` to the new guard text, and the replays to the new seams.
4. Rerun `check.sh` and `/statechart`. Move the sync commit forward only after confirming that the model matches the code at the new commit.

## Coverage record

Sync commit: `3159c0f7a` (model, anchors and replays confirmed against this commit).

Breaks, each shown failing in the model (with `Fix = TRUE`, against its rule) and in running code (applied to the code, against the replays):

| Break | What it drops | Rule it breaks (TLC path) | Replayed |
|---|---|---|---|
| `shared-box` | the Answer box is its own field, not the composer | `DraftNeverLost`, 5 states: ask, row arrives, settled elsewhere, type | yes: the Answer box's `oninput` also writing the composer draft fails `shared-box` |
| `clear-on-send` | an override send keeps the composer draft (`clearOnSend`, `sendSucceeded`'s clear) | `DraftNeverLost`, 8 states: ask, row, ask, type, send as message, admitted, reply | yes: treating the override as a typed send fails `clear-on-send` |
| `keep-records` | the cleanup effect deletes a record whose row left | `StaleAnswerDiscarded`, 6 states: ask, row, settled elsewhere, type, question.resolved | yes: dropping the delete, or keeping old keys alive, fails `keep-records` |
| `shared-text` | records are keyed by `answerKey` | `StaleAnswerDiscarded`, 7 states: two asks, two rows, type, submit | yes: one shared key fails `shared-text` |
| `late-mark` | `sendAnswer` records the answer before the call and returns early if one is there | `OneAnswerPerQuestion`, 5 states: ask, row, submit, submit | yes: removing the early return and the early mark fails `late-mark` |
| `hold` | (the removed `panel.hold`) answering from Q&A pins the Turn open | `AnsweredLeaves`, 11 states, ending with the Turn held after both questions settled | no: the hold was removed in `ea5842ef3`, so there is nothing to break; the anchor keeps the Turn panel's open check on `isOpenHandBack` |
| `open-without-row` | a completed async question is open only while its row is pending | `AnsweredLeaves`, 5 states: ask, settled elsewhere, result, reconnect | yes: reading `delivery` from the tool input fails `open-without-row` |
| `continuation-for-async` | `isAnsweredQuestion`'s delivery check | `OneAnswerMessage`, 7 states: the async answer leads a Continuation and has its follow-up | yes: dropping the check fails `continuation-for-async` |
| `follow-up-without-call` | the follow-up's `commandId` carries the call id | `OneAnswerMessage`, 6 states: the follow-up pairs with nothing | yes: dropping `:<call id>` fails `follow-up-without-call` |

Proven on a scratch break of the check itself: removing `if (answers.has(key)) return Promise.resolve();` from `permissions.svelte.ts` made `check.sh` exit 1 with `ANCHOR GONE [late-mark]`. Keeping every anchor but carrying the old keys into the cleanup effect's `keys` made it exit 1 with `MISMATCH keep-records`. After each revert it exited 0.

Covered files (the table's paths are under `src/lib/`):
`src/lib/frontend/stores/answering.svelte.ts`, `src/lib/frontend/stores/permissions.svelte.ts`, `src/lib/frontend/stores/approvals.ts`, `src/lib/frontend/transport/subscription-state.ts`, `src/lib/frontend/components/input/InputArea.svelte`, `src/lib/frontend/components/input/AnswerComposer.svelte`, `src/lib/frontend/components/input/QuestionDock.svelte`, `src/lib/frontend/stores/composer-draft/state.ts`, `src/lib/frontend/utils/turns.ts`, `src/lib/frontend/stores/turn-panel.svelte.ts`, `src/lib/handlers/permissions.ts`, `src/lib/handlers/prompt.ts`, `src/lib/domain/project-services/Services/session-inbox.ts`, `src/lib/domain/project-services/Services/input-drafts.ts`, `src/lib/server/ws-rpc/conversation.ts`, `src/lib/persistence/effect/projectors-effect.ts`, `src/lib/provider/codex/codex-item-mapper.ts`.

| Model element | Code |
|---|---|
| `server`, `Ask`, `Elsewhere`, `ServerTakes`, `Settle` | the server as one actor: question.asked and question.resolved; `handlers/permissions.ts` answer handling (`resolveAsyncQuestion`, `asyncAnswerFollowUp`); `persistence/effect/projectors-effect.ts` question.asked `ON CONFLICT` keeps the row's details |
| `RowArrives`, `ResolvedArrives`, `Reconnect` | `frontend/stores/approvals.ts` supervise and resubscribe; `frontend/transport/subscription-state.ts` reduce (upsert, remove, snapshot); in-flight calls fail on the drop |
| `rows`, `Docked`, `Answering` | `frontend/stores/permissions.svelte.ts` `pendingQuestions`; `frontend/stores/answering.svelte.ts` `dockedRequests`; `frontend/components/input/InputArea.svelte` `answering` |
| `records`, `form`, `Clean`, `ReaderTypes`, `SetForm` | `answering.svelte.ts` `records`, `recordOf`, `writeText`, the cleanup effect; `frontend/components/input/AnswerComposer.svelte` `oninput`; `frontend/components/input/QuestionDock.svelte` strip and expand |
| `answers`, `outstanding`, `wire`, `replies`, `SendAnswer`, `ReplyArrives` | `permissions.svelte.ts` `sendAnswer` and `answerFor`; `answering.svelte.ts` `submitAnswers`, `declineQuestion`, `runPrimaryAction`, `sent` |
| `msg`, `SendAsMessage`, `MessageReplyArrives` | `AnswerComposer.svelte` `sendAsMessage` → `InputArea.svelte` `sendMessage(textOverride)` (`clearOnSend`, `sendSucceeded`); the box clears only if it still holds the sent text |
| `MessageAdmitted`, `serverDraft`, `push`, `DraftPushArrives`, `draft` | `handlers/prompt.ts` `draftText ?? text` → `domain/project-services/Services/session-inbox.ts` `decideSubmit` → `domain/project-services/Services/input-drafts.ts` `send`; `server/ws-rpc/conversation.ts` retires older async questions; `frontend/stores/composer-draft/state.ts` `ServerTextReceived` |
| `msgOut`, `msgIn`, `MessageArrives`, `Open`, `AnswerMessages` | `frontend/utils/turns.ts` `isOpenHandBack`, `isAnsweredQuestion`, `asyncAnsweredQuestions`; `provider/codex/codex-item-mapper.ts` `toolUseId: item.id` (the call id); `frontend/stores/turn-panel.svelte.ts` open check |
| `pinned` | the removed Turn panel hold (`Break = "hold"` only) |

## Not covered

- The server's question admission: two browsers answering at once, the server-side async dedup (`answeringAsync`), timeouts and stopped turns, beyond "the first answer wins". `verify-interactions` covers permissions, not questions.
- A row that reconciliation reopens after this tab's answer was marked sent keeps its `answers` entry, so its controls read "Submitting…" until a reload. The model has no server reopen.
- Two questions of the same kind, question sets beyond one tab of text, secrets, and more than one reconnect.
- A retry after a lost reply. `OneAnswerPerQuestion` counts answers not known to have failed, so a retry after a failed call is allowed by design and the server refuses the second answer.
- More than one browser tab. The other tabs appear only as `Elsewhere`.
- The F1 replays drive the server and client seams separately, not one running daemon and browser.
