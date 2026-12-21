# Questions (the Question dock)

When an agent asks one blocking question, it docks above the composer, and the composer turns into the answer box until the question is answered. A single-select option answers in one click; a typed answer goes with Enter or **Answer**. The draft the user was writing is parked and comes back unchanged afterwards. A child session's or side thread's question docks in the parent too, naming that session. A set of several questions docks with one header tab per question: answering one ticks its tab and moves on, **Next** walks the unanswered ones, and **Submit** sends them all at once. An "Answer anytime" question (Codex async) waits on a one-line strip above a composer that still sends normally. Clicking a chip or the question expands the strip into the dock with that option picked, so nothing answers in one click, and the X dismisses it. A set of them strips with no chips and expands into the tabs.

Once a blocking question is answered, its answer shows as an Answer message inside the asking Turn ("Answered: <question>" above the answer), and the work that follows sits under a Continuation row ("Continued for <time> · <counts>") below it. It stays one Turn: the strip, Show bar, bill and Summary still cover all of it, and only the Full log splits at the Answer message. The Turn's log row reads `Asked <question>`, without the answer. An answered "Answer anytime" question's answer goes to Codex as a follow-up user message (inputId `async-question:<request id>:<call id>`), and that message shows as the question's Answer message, leading a new Turn, with no Steered badge.

## Sub-features

- `question-option` answers a single-select question with one click on an option.
- `question-typed` types an answer into the answer box and sends it with Enter.
- `question-set` answers a Codex set tab by tab, with **Next** and one **Submit**.
- `question-skip` declines an OpenCode question with **Skip**.
- `question-side-thread` answers a side thread's question from the parent, where the dock names the side thread.
- `question-turn` checks that the waiting Turn's ? pin and Asked row point at the dock instead of opening Q&A.
- `question-async-strip` checks that a Codex "Answer anytime" question waits on a strip after the turn ends, and that the composer still sends.
- `question-async-chip` checks that a strip chip expands the dock with that option picked and sends nothing.
- `question-async-dismiss` dismisses an "Answer anytime" question with the X.
- `question-async-answer` answers an "Answer anytime" set after the turn ends and checks that its follow-up is an Answer message leading a new Turn, after a reload too.
- `question-answer-message` checks that an answered blocking question leaves an Answer message in the same Turn, that the work after it sits in a Continuation, and that the Asked row and `?` pin jump to the Answer message.
- `question-phone` checks the phone dock: full width, the composer expanded with no controls row until the answer goes, in dark and light.
- `question-cursor`, `question-opencode`, `question-codex` are the journeys per harness.

## How to get to it (user POV)

- Ask the agent something that makes it call its question tool. The dock (`[data-testid=question-dock]`) appears above the composer with `{Provider} asks` (`question-dock-asker`), the header (`question-dock-header`), the question (`question-dock-question`) and its options (`.question-dock-option`, each wrapping a radio or checkbox with `data-testid=question-dock-option`).
- The answer box is `#answer-input` ("Your answer"), sent with **Answer** (`[data-testid=answer-primary]`). The menu beside it (`composer-send-menu-trigger`) offers **Send as a message instead** (`answer-send-as-message`).
- A set shows its tabs in `tablist "Questions"` (`question-dock-tabs`). An answered tab gets a tick and the name `<header>, answered`. The primary button reads **Next** while another question is unanswered and **Submit** once all are.
- The chevron (`question-dock-toggle`) collapses the dock to one line; OpenCode questions also offer **Skip** (`question-dock-skip`).
- A draft in `#input` before the question arrives is parked; the hint `answer-parked-hint` reads "Your draft is saved".
- An "Answer anytime" question docks as a strip: `[data-testid=question-dock][data-form=strip]` reads "Answer anytime" and the question (`question-strip-question`, a button that expands). A single single-select question adds its options as chips (`question-strip-chip`). The chevron (`question-dock-toggle`, "Expand question") expands it to `data-form=expanded`, and the X (`question-dock-dismiss`, "Dismiss question") dismisses it. Strips have no Skip.

## Driving it with playwright-cli

Cursor: one-click option. With `question-basic`, any Cursor prompt asks "Which deployment?" with Blue and Green:

```bash
D="test-results/verify-conduit/$RUN_ID/questions"
mkdir -p "$D"
$V up --cursor-trace question-basic
$V new-session
$V send "Call the human custom tool exactly once, then say hi." --harness cursor --model composer-2.5 --provider cursor
$V screenshot --file "$D/01-docked.png"
$V snapshot --file "$D/01-docked.aria.yml"
$V click '.question-dock-option:has-text("Blue deployment")'
$V wait-settle
$V screenshot --file "$D/02-answered.png"
$V snapshot --file "$D/02-answered.aria.yml"
$V ws-log --payloads > "$D/02-ws.json"
$V click 'button[aria-label="Q&A 1: Question"]'
$V reload
$V snapshot --file "$D/02-reloaded.aria.yml"
$V store turns --session <sessionId>
```

Cursor: typed answer. Relaunch (`down`, then `up --cursor-trace question-basic`) and send the same prompt, then:

```bash
$V fill '#answer-input' 'Purple'
$V press Enter
$V wait-settle
$V ws-log --payloads > "$D/03-ws.json"
```

OpenCode: a side thread's question, skipped from the parent. Without a hold the recording answers itself at once:

```bash
D="test-results/verify-conduit/$RUN_ID/questions"
mkdir -p "$D"
$V up --opencode-recording side-thread-question
$V new-session
$V send "Remember the word 'alpha'. Reply with only: ok, remembered." --harness opencode --model big-pickle --provider opencode
$V hold --opencode question.asked
$V send '$btw Use the question tool to ask me to choose between Alpha and Beta, with header Choice and question Which word should we use? Wait for my answer before continuing.' --no-wait
$V snapshot --file "$D/04-side-dock.aria.yml"
$V click 'role=button[name="Expand turn"]'
$V snapshot --file "$D/05-turn.aria.yml"
$V click '[data-testid=side-thread-parent-crumb]'
$V screenshot --file "$D/06-parent-dock.png"
$V click '[data-testid=question-dock-skip]'
$V release
$V wait-settle
$V ws-log --payloads > "$D/07-ws.json"
```

To answer instead of skipping, click `.question-dock-option:has-text("Use the word 'Alpha'")` before `release`.

Codex: a set of two. `question-blocking` asks Route (Fast or Safe) and a secret Access code. Picking Safe ticks Route and moves to Access code; going back to Route shows **Next**:

```bash
D="test-results/verify-conduit/$RUN_ID/questions"
mkdir -p "$D"
$V up --codex-turn question-blocking
$V new-session
$V send 'Plan the route' --harness codex --model gpt-6.1-sol --provider codex
$V click '.question-dock-option:has-text("Safe")'
$V click 'role=tab[name="Route, answered"]'
$V click '[data-testid=answer-primary]:has-text("Next")'
$V fill '#answer-input' 'fixture-secret'
$V screenshot --file "$D/08-set-submit.png"
$V click '[data-testid=answer-primary]:has-text("Submit")'
$V wait-settle
$V ws-log --payloads > "$D/09-ws.json"
```

Codex: an "Answer anytime" question. `async-question-single` replies, then asks `Which route?` with Fast, Safe and Scenic as the turn ends. Relaunch before dismissing, because a second question in the same launch reuses the answered one's id:

```bash
$V down
$V up --codex-turn async-question-single
$V new-session
$V send 'Say hello' --harness codex --model gpt-6.1-sol --provider codex
$V screenshot --file "$D/10-async-strip.png"
$V click '[data-testid=question-strip-chip]:has-text("Safe")'
$V screenshot --file "$D/11-async-expanded.png"
$V fill '#answer-input' 'Take the coast road'
$V press Enter
$V ws-log --payloads > "$D/12-ws.json"
$V down
$V up --codex-turn async-question-single
$V new-session
$V send 'Say hello' --harness codex --model gpt-6.1-sol --provider codex
$V click '[data-testid=question-dock-dismiss]'
$V ws-log --payloads > "$D/13-ws.json"
```

Codex: an "Answer anytime" set answered after the turn ends. `async-question-idle-answer` asks `Which route?` (Fast, Safe, Scenic) and `Anything else?`, and its second turn expects exactly `Safe, Scenic` and `Ship it.`, so type the first answer rather than picking an option:

```bash
$V down
$V up --codex-turn async-question-idle-answer
$V new-session
$V send 'Say hello' --harness codex --model gpt-6.1-sol --provider codex
$V click '[data-testid=question-strip-question]'
$V fill '#answer-input' 'Safe, Scenic'
$V click '[data-testid=answer-primary]:has-text("Next")'
$V fill '#answer-input' 'Ship it.'
$V click '[data-testid=answer-primary]:has-text("Submit")'
$V wait-settle
$V screenshot --file "$D/14-async-answered.png"
$V reload
$V wait-settle
$V snapshot --file "$D/15-async-reloaded.aria.yml"
$V store sql "select role, input_id, text from messages order by created_at"
```

Phone (`--phone`): the dock in dark, then a relaunch in light. The list bar's **Theme** button picks Light before the session starts:

```bash
D="test-results/verify-conduit/$RUN_ID/questions"
mkdir -p "$D"
$V up --phone --cursor-trace question-basic
$V new-session
$V send "Call the human custom tool exactly once, then say hi." --harness cursor --model composer-2.5 --provider cursor
$V screenshot --file "$D/p01-docked-dark.png"
$V fill '#answer-input' 'Purple'
$V click '[data-testid=answer-primary]'
$V wait-settle
$V screenshot --file "$D/p02-answered-dark.png"
$V down
$V up --phone --cursor-trace question-basic
$V click 'role=button[name="Theme"]'
$V click 'role=menuitemradio[name="Light"]'
$V new-session
$V send "Call the human custom tool exactly once, then say hi." --harness cursor --model composer-2.5 --provider cursor
$V screenshot --file "$D/p03-docked-light.png"
$V click '.question-dock-option:has-text("Blue deployment")'
$V wait-settle
$V screenshot --file "$D/p04-answered-light.png"
```

Check these results:

- Phone: the dock, its options and the Answer composer share the composer's width (12px gutters on a 393 viewport). While the question is open there is no `#input`, `#attach-btn` or model picker; after the answer the composer's controls row (Attach, model, send) is back. The keyboard fold on a short phone is covered by acceptance only (`features/question-dock.feature`), because the harness can't raise a keyboard.
- Cursor: the dock reads `Cursor asks`, `DEPLOYMENT`, `Which deployment?`, with radios `Blue` and `Green`. Clicking Blue sends `AnswerQuestion` with answers `{"0":"Blue"}` in `ws-log --payloads`; the dock closes, focus is back in `#input`, and the agent replies `Hi, David.`
- After the answer, the same Turn holds an Answer message reading `Answered: Which deployment?` above the answer the trace records (`hi, approved by human`), then a `Continued for <time> · 1 thought` row and `Hi, David.`. The Turn's strip still shows all five steps with the `?` pin (`Q&A 1: Question`), and clicking the pin focuses the Answer message (`[data-answer-for]`) instead of opening Q&A. Both survive a reload, and `store turns` lists one turn.
- Typed: Enter sends `AnswerQuestion` with `{"0":"Purple"}`, and the agent replies.
- `send` returns `waitingOn:"question"` while the dock is up; `wait-settle` after the answer returns `settled:true`.
- OpenCode in the side thread: the dock reads `OpenCode asks` and `Choice`, with `Alpha` and `Beta`. The expanded Turn shows `? Asking Which word should we use? Answer below`, and no Q&A region opens.
- In the parent, the dock reads `OpenCode asks · <side thread title>`. Skip sends `RejectQuestion` with the side thread's `sessionId`, and the dock closes.
- Codex set: the tabs read `Route` and `Access code`, and no question card is in the transcript. The Access code box is a password field. Submit sends one `AnswerQuestion` with `{"0":"Safe","1":"fixture-secret"}`, and `wait-settle` returns `turnStatus:"completed"`.
- Codex: `send` returns `turnStatus:"completed"` with the strip still up, reading `Answer anytime`, `Which route?` and chips Fast, Safe and Scenic, above an empty `Reply to Codex…` composer. The settled Turn shows a `?` pin and no Q&A.
- Clicking the Safe chip expands the dock (`Codex asks`, `Which route?`) with Safe's radio picked, Collapse and Dismiss, no Skip, and the empty answer box. `ws-log` has no `AnswerQuestion` yet.
- Enter sends `AnswerQuestion` with answers `{"0":"Take the coast road"}`; the strip goes and the follow-up shows as an Answer message: `Answered: Which route?` above `Take the coast road`.
- Answered set: the follow-up is an Answer message reading `Question 1: Which route?` above `Safe, Scenic` and `Question 2: Anything else?` above `Ship it.`, with no Steered badge and no `Which route?`/`Safe, Scenic` text block. It leads a second Turn holding `Hello from the mock model.`; the first Turn's row stays `Asked Which route?`. The same holds after `reload`, and `store sql` shows the follow-up's `input_id` as `async-question:<request id>:msg_mock_1`.
- The X sends `RejectQuestion` with that session's `sessionId` and `toolId`, and the strip goes, leaving the plain composer.

## Gotchas

- Cursor replays reuse one tool call id, so a second question in the same launch shows "Submitting…" and never docks fresh. Relaunch for each Cursor question.
- The OpenCode recording replies `Alpha it is.` even after Skip; the reply comes from the recording, not from the answer.
- `click` right after `send` waits for the dock itself, so no wait-settle is needed between them; `send` already returns at the question.
- Option radios are named by label and description together (`Blue Blue deployment`), so `role=radio[name=...]` needs the full text. Prefer `.question-dock-option:has-text(...)`.
- On `--phone`, Enter in the Answer box adds a new line instead of sending. Click **Answer**.
- `type` needs a focused element, which a headless page may not have. Use `fill '#answer-input' ...` and `press Enter`.
- Picking a single-select option in a set moves to the next unanswered tab at once, so **Next** only shows on a tab that is answered while another is not.
- `async-question` asks two, so its strip has no chips; use `async-question-single` for chips.
- An "Answer anytime" strip has no Answer box, so `#answer-input` exists only once the strip is expanded.
- `async-question-single` holds one turn, so the turn the answer starts fails with `Trace expected thread/start; received thread/resume`. The answer itself is the check, not the reply.
- Codex replays reuse the question's item id, and the page remembers answers by it, so a second strip in the same launch has its X disabled and reads as already answered. Relaunch for each Codex async question.
