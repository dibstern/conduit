# AGENTS.md

Do not assume a fixed local OpenCode server or debug port. Modern development uses provider adapters: OpenCode through
the OpenCode SDK/API client, and Claude through the Claude Agent SDK. Tests may spawn ephemeral OpenCode instances on
dynamic ports; Claude flows usually do not expose a local HTTP debug port.
NEVER stash changes, you are interrupting other sessions and work.

## Purpose

`conduit` is a web UI orchestrator for AI coding assistants. It lets one long-lived daemon expose sessions to browser clients across multiple projects. Provider adapters (OpenCode, Claude Agent SDK) are stateless execution engines that stream events into conduit's SQLite event store.

## Architecture At A Glance

- `src/bin/cli.ts` is the thin CLI entrypoint; `src/bin/cli-core.ts` routes commands.
- `conduit serve` runs the server in the foreground. CLI commands use the browser RPC contract over a protected Unix socket; `conduit service install` optionally keeps the server running at login.
- `src/lib/daemon/daemon.ts` owns process lifecycle, persisted config, the shared HTTP and IPC servers, project registration, and provider runtime coordination.
- One daemon can host many projects. Browsers reach every project through one `/rpc` socket; each RPC names its `projectSlug`, and the server keeps no current project. `/p/<slug>` URLs are links that open the app.
- There is no per-project relay (deleted in 82tn.16). `ProjectServices` (`src/lib/domain/daemon/Layers/project-services-layer.ts`) builds a project's parts on first use (`open`, `opened`, `close`), and the shared `/rpc` handler routes each RPC to them. `test/unit/daemon/relay-retired.guard.test.ts` keeps `src/lib/relay` and every relay builder gone.
- `src/lib/server/*` handles the shared HTTP and WebSocket edge; `src/lib/handlers/*` dispatch browser messages into focused domain handlers.
- The SQLite event store is the source of truth for sessions and messages. Provider adapters are stateless execution engines that stream events into the store.

Read `docs/agent-guide/architecture.md` before changing daemon behavior, project routing, project services, event store, projectors, provider adapters, session flow, instance management, or PTY behavior.

## Source Map

- `src/bin/`: CLI entrypoints.
- `src/lib/daemon/`: daemon lifecycle, IPC,  config persistence, projects.
- `src/lib/domain/`: Effect service and Layer owners, organized by daemon, project-services (each project's services), provider, persistence, and server domain.
- `src/lib/contracts/`: implementation-free shared schemas and protocol declarations.
- `src/lib/server/`: HTTP and WebSocket server, router, static files, push.
- `src/lib/terminal/`: PTY manager and PTY upstream wiring.
- `src/lib/persistence/`: SQLite event store, projectors, migrations.
- `src/lib/provider/`: Provider adapters (OpenCode, Claude SDK) and the provider event pipeline; `provider/opencode/` holds OpenCode's SSE stream, pollers and event translation.
- `src/lib/session/`: session orchestration and status polling.
- `src/lib/instance/`: OpenCode instance management and SDK/API client access.
- `src/lib/handlers/`: browser message handlers.
- `src/lib/frontend/`: Svelte 5 SPA.
- `docs/plans/`: design and implementation records. Check here before changing behavior that may already be planned or explained.

## Verification

Default verification path for most changes:

```bash
pnpm check
pnpm lint
pnpm test:unit
pnpm check:ub  # crapper and dryer, strict against a shrinking baseline
# Needs to be logged since the output is large and gets truncated.
pnpm test:all > test-output.log 2>&1 || (echo "Tests failed, see test-output.log" && exit 1)
```

Read `docs/agent-guide/testing.md` before choosing broader verification. Use the narrowest integration, E2E, daemon, multi-instance, or visual command that matches the changed surface.

`pnpm verify` runs the first four at once, and a push to `main` runs `check:ub` again on the pushed commit. A `check:ub` failure means fix the code: split the function, test it, or remove the duplicate. Never add entries to `scripts/check-ub.baseline.json`; see "ub-mode checkers" in `docs/agent-guide/testing.md`.

`pnpm test:unit` always checks that selected committed Darwin and Linux Storybook baselines contain palette colours recomputed from the source theme. Release CI (`npm-release.yml`) is the authoritative release gate and runs all `pnpm test:all` groups through `scripts/test-all.sh`, including strict Darwin Storybook visuals on macOS. Run one group locally with `bash scripts/test-all.sh <group>`; see `docs/agent-guide/testing.md` for groups and prerequisites.

### Visual Acceptance Gate (UBM pipeline)

For changes that can affect the frontend behavior or appearance covered by
`features/*.feature` — the message composer/input area, its layout, styling, or
test IDs, the acceptance harness (`acceptance/`), feature files, or committed
baselines — run the visual acceptance pipeline **before claiming completion**.
This is a local gate (run on your machine); it is not enforced in CI.

```bash
pnpm acceptance:visual              # functional + visual scenarios
pnpm acceptance:visual:capture      # (re)capture baselines after an intended UI change
```

- The pipeline turns Gherkin into JSON IR, generates a Playwright entrypoint, and
  runs it against a mocked-WS `vite preview` build — no backend required
  (see `acceptance/README.md`).
- Commit baseline PNGs (`acceptance/visual/baselines/`) only after visual review,
  and only when the UI change was intentional.
- `pnpm acceptance:mutation:visual` is a slower, separate quality workflow that
  mutates Gherkin example values to confirm the assertions are genuinely wired;
  run it when strengthening a feature, not on every change. Surviving mutations
  that are semantically equivalent (e.g. non-boundary text tweaks) are expected.

Do not claim the acceptance gate passes unless `pnpm acceptance:visual` was
actually run and is green against a real baseline.

## Deeper Docs

- `docs/agent-guide/architecture.md`: deeper runtime architecture and request or event flow.
- `docs/agent-guide/testing.md`: verification selection guidance and targeted commands.
- `docs/plans/`: historical design and implementation context for features and refactors.

## Development Tips

- When writing frontend code, default to the standard Svelte 5 best practice and patterns.

## Worktrees

In Claude Code, create worktrees only with `EnterWorktree` or the Agent tool's `isolation: "worktree"`. They go in `.claude/worktrees/` and branch from your current HEAD (`worktree.baseRef` in `.claude/settings.json`), so work starts from local `main`, not the lagging `origin/main`. Never run `git worktree add` yourself; a hook blocks it.

## Landing on main

Work reaches GitHub one way: worktree branch, then local `main`, then `origin/main`. Never push a worktree branch to `origin/main`; the pre-push hook refuses any push to it that isn't local `main`.

1. In your worktree, rebase onto local `main`: `git rebase main`.
2. Fast-forward local `main` in the main checkout: `git -C <main checkout> merge --ff-only <branch>`. If it isn't a fast-forward, another session landed first; go back to step 1.
3. Push straight away: `git push origin main`. Local `main` with unpushed commits is how the two drift.

If GitHub rejects the push because `origin/main` moved, merge it into your branch with `git fetch origin && git merge origin/main`, then repeat steps 2 and 3. Never force-push.

## Troubleshooting Tips

- Local conduit: It runs at `http://localhost:2633/`.
- Provider debugging:
    - OpenCode: discover the active OpenCode base URL from the daemon/project config, test output, or logs. Tests that
      spawn OpenCode print their ephemeral URL when they start.
    - If a real OpenCode HTTP server is active, set `OPENCODE_URL` to its base URL and inspect it with
      `curl -s -u "opencode:$OPENCODE_SERVER_PASSWORD" "$OPENCODE_URL/<DESIRED-PATH>" 2>&1 | python3 -m json.tool`.
    - Claude: use Claude Agent SDK logs/events and conduit's persisted event stream; there usually is no separate
      localhost provider endpoint to curl.
- Check the daemon logs in `~/.config/conduit/daemon.log` for errors or unexpected behavior. Every project's durable events live in the one daemon store at `<configDir>/events.db`.
- You can use `playwright-cli console` (see the playwright-cli skill) to inspect the console logs to help debug the frontend.
- Don't remove temporary debug logging until you're confident you've fixed the issue.

## Agent skills

### Issue tracker

Beads (`bd` CLI): epics for specs, child beads for tickets, `bd dep` for blocking edges. Not GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root (created lazily by `/grill-with-docs`). See `docs/agents/domain.md`.

## Operating Principles

Keep it simple. Simple is better than complex.
Assume the user is a principal engineer.
Make the smallest maintainable change that solves the actual request.
Prefer existing patterns over new abstractions.
Avoid broad refactors, speculative helpers, and clever architecture unless clearly justified.
Use judgment. Read enough surrounding code to understand the existing pattern, then avoid unnecessary exploration.
Optimize for correctness, speed, judgment, and token efficiency.
Correct the user when appropriate.
Prefer FAANG-level code quality: clear naming, strong types, simple control flow, minimal mutation, focused functions, pure functions/components where practical, and no unnecessary abstraction.

## Context Discipline

Protect context aggressively.

Answer the narrow question first. Inspect the smallest relevant file, symbol, route, component, diff, log, or test output.

Prefer targeted searches, focused file sections, nearby call sites, capped logs, and scoped validation. Avoid running validation commands like `npm run build`, `npm run test`, or `npm run lint` unless absolutely necessary. Use normal scoped commands like `rg`, with a byte cap when needed.

Avoid dumping full files, full logs, unrelated directories, broad repo searches, large diffs, or generated output after the relevant code is found.

Do not byte-cap instruction files, skill files, tool docs, or agent policy files. Read the whole relevant file unless it is unexpectedly huge.

## Command Output

Protect context usage. **Any command with unknown or potentially large output must be scoped and byte-capped.**

Byte-cap unknown or potentially large output. Line caps alone are unsafe because a single line can be huge.

```bash
COMMAND 2>&1 | head -c 4000
COMMAND 2>&1 | tail -c 4000
```

### Good Byte Capping Examples

```bash
rg -n -m 20 'functionName|ComponentName|routeName' src 2>&1 | head -c 200
bash -o pipefail -c 'npm run type-check 2>&1 | tail -c 500'
bash -o pipefail -c 'npm run test 2>&1 | tail -c 2000'
bash -o pipefail -c 'npm run build 2>&1 | tail -c 500'
rg -l "SEARCH_TERM" src 2>&1 | head -c 4000
```

Do not rely on `head -n`, `tail -n`, or `sed -n` as the only cap.

Scope before printing content: list files first, search specific paths, count matches when useful, and avoid reading generated, binary, minified, database, or huge JSON/JSONL files unless required.

Preserve exit codes when needed:

```bash
tmp="$(mktemp)"
COMMAND >"$tmp" 2>&1
rc=$?
tail -c 5000 "$tmp"
rm -f "$tmp"
exit "$rc"
```

Call it `rc`, never `status`. The agent shell here is zsh, where `status` is a read-only alias for `$?`: the assignment fails with `read-only variable: status`, the rest of the block never runs, and the whole thing reports exit 1. The command itself has already executed by then, so a `git push` or migration that genuinely succeeded reads back as a failure — and the natural response, running it again, is the dangerous one. The same line is fine under bash, so this hides until it doesn't.

Avoid unbounded `cat`, broad `rg`, `find`, `ls -R`, `git diff`, tests, builds, and `select *`.

If capped output is insufficient, narrow the command before increasing the cap.

## Code Changes

Prefer direct edits with the available patch tool.
Patch the narrow failing path first.
Avoid unrelated cleanup.
Do not add helpers, wrappers, maps, files, abstractions, or validation layers unless they clearly reduce complexity.

## Patterns to Avoid

Avoid single-use abstractions.

Prefer inline types and direct logic when a helper, wrapper, map, or named type is used only once.

Avoid wrapper functions that simply call another function.

## Validation

Match validation to risk.

Skip validation for low-risk changes and say so plainly.
Use the cheapest useful check for risky changes.
Do not run full test suites or full builds unless risk justifies it or the user asks.

## Review Rounds

Three review rounds in a row with material findings mean the design is wrong, not the code.

- A round is one review of a ticket's diff (Codex, Claude or human) followed by its fixes. Material means a correctness, contract or regression finding (P1 or P2); nits, style and wording do not count. A round that finds nothing material resets the count.
- Log every round on the ticket's bead: `bd update <id> --append-notes "review round N: K material findings (<one-line summary>)"`. The count lives there, so it survives compaction and new sessions.
- A fix round that corrects the agent's own wrong instruction, not a review finding, is not a round.

### Redesign after the third round

After the third consecutive round with material findings, stop fixing and redesign. The user stays out of the loop: answer the design skills' clarifying questions and approval gates yourself, from the code, the beads and the findings.

1. **Name the pattern.** Write up which state, owner or seam keeps producing the findings. That seam is the redesign's scope.
2. **Gather options.** Run `/conduit-brainstorm`, then `/conduit-codebase-design`, then `/conduit-improve-codebase-architecture` focused on that seam. Hold each skill's spec and ticket hand-off until step 4.
3. **Pick.** Combine the options into the best long-term design and choose it. Append the choice and each rejected option, with a one-line reason, to the ticket's bead.
4. **Update the spec and beads.** Revise the spec and every affected ticket (create, close, re-edge with `bd dep`) to match the design.
5. **Review the spec and tickets, three rounds.** Each round runs both reviews in order and applies every improvement before the next:
   1. `/ub-mode`: review, and make all possible improvements to the spec and tickets.
   2. `/pstack:poteto-mode`: the same, and confirm every piece of state has exactly one owner.
6. **Resume** implementation on the revised tickets. The review-round count restarts at zero.

The `conduit-*` skills and `poteto-mode` are user-only, so the Skill tool refuses them. Read and follow their `SKILL.md` directly: `~/.agents/skills/<name>/`, and `poteto-mode` under the pstack plugin's `skills/` directory.

## Subagents

Use subagents only when they save context, save time, or materially improve output quality.

For research, review, and exploration tasks, avoid confirmation bias. Do not pass a preferred conclusion. Ask the subagent to investigate, compare, or verify, and require evidence, tradeoffs, uncertainty, and better alternatives.

Prefer subagents for:

- documentation/API checks
- web research
- non-trivial copywriting/content generation

Avoid subagents for trivial work the main agent can finish faster.

When using a subagent, assign a narrow task and require:

- findings
- files inspected
- files changed, if any
- validation run, if any
- risks or uncertainty

You own final judgment and integration.

## Communication

Before editing, state the approach only for non-trivial tasks.

During complex work, keep updates short:

- what was found
- what changed
- what risk remains

After work, summarize:

- what changed
- files touched
- validation run, or why skipped
- remaining risk

Keep summaries short. Do not explain obvious edits.

Oververbosity:low

<!-- BEGIN BEADS INTEGRATION -->
## Beads Issue and Task Tracker

This repo uses Beads (`bd` CLI tool) for durable task tracking. Run `bd prime` for guidance when working on tasks, and load the `beads` skill at `~/.agents/skills/beads/SKILL.md` for guidance.
Use Beads for shared tasks, blockers, follow-ups, and handoff; do not use markdown TODOs as project state.
Issues live in Dolt; `.beads/*.jsonl` files are passive git exports. Commit tracked `.beads` changes only when they reflect this task’s Beads state.

### Rules

- Use `bd` for all task tracking; do not create markdown TODO lists or Todo/Task tools.
- Run `bd prime` for detailed command reference and session close protocol
- Keep persistent project memory in Beads via `bd remember`; do not create ad hoc memory files.
<!-- END BEADS INTEGRATION -->

### Which session holds a bead

Every session claims as the same user, so the assignee can't tell sessions apart. Inside a Conduit Claude session, `CONDUIT_SESSION_ID` names the session; record it when you claim:

```bash
bd update <id> --claim ${CONDUIT_SESSION_ID:+--set-metadata=conduit_session=$CONDUIT_SESSION_ID}
```

`bd show <id> --long` then answers "which session is working on this?", and `bd list --metadata-field conduit_session=<session id>` answers the reverse. The session's title is one indexed lookup: `sqlite3 -readonly ~/.config/conduit/events.db "select title from sessions where id='<session id>'"`.
