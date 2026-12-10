# t3code → conduit feature gap

What [t3code](https://github.com/pingdotgg/t3code) has that conduit does not, most useful first. A gap list, not a design doc.

**Checked against** conduit `main` at `be74a09d` and t3code at `7afb7e014` (2026-12-08), on 2026-12-09. t3code claims cite its repo: `docs/user/*.md` for UI behaviour, code for mechanics. Conduit claims cite `src/`. The previous check was 2026-07-15.

## Closed since July 2026

The July list's three HIGH gaps, and its provider gap, are closed, and so is the in-app browser the December check put first:

- **Rewind restores files.** `RewindSession` works on every provider. With files, it restores each folder from per-turn snapshots kept in a private git object store (`src/lib/domain/daemon/Services/folder-timeline.ts`, `src/lib/domain/project-services/Services/session-rewind.ts`). The rewind dialog lists the files that will change (`RewindBanner.svelte`), and moves can be undone (`UndoRewind`, `GetHeadLog`). On Codex and OpenCode, whose own revert drops the later turns, moving back onto those turns can be refused once a new turn has been sent (`branch_unsupported`, `src/lib/persistence/effect/head-realignment.ts`).
- **Worktree sessions.** A session can start in its own worktree on a `conduit/session-<id>` branch under `<configDir>/worktrees/` (`src/lib/domain/daemon/Layers/worktree-layer.ts`), with branch rename, move, recreate and automatic cleanup (`src/lib/contracts/worktree.ts`). `ForkSession` with `files: true` forks into a new worktree holding the files as they were at the fork point.
- **Git-backed diff.** The Diff pane (`src/lib/frontend/components/diff/SessionDiff.svelte`) shows the branch against a chosen base, each turn, and each tool call, with syntax highlighting. Line comments go to the agent through the composer (`AddDraftReview`).
- **In-app browser.** Shipped 2026-12 (epic `conduit-test-6zn97`). See [In-app browser](#in-app-browser) below for what it covers and what it leaves out.
- **Codex and Cursor.** Codex runs over `codex app-server` (`src/lib/provider/codex/`), Cursor over `@cursor/sdk` (`src/lib/provider/cursor/`). t3code now ships its Cursor SDK integration under the name "Grok Build" (`docs/user/cursor.md`).

---

## Gaps, most useful first

### 1. Commit, push and pull request — **HIGH**
t3code's thread Git actions commit, push and open a PR, with generated commit messages (in the repo's own style by default) and PR descriptions. It supports GitHub, GitLab, Forgejo/Gitea, Bitbucket, Azure DevOps and more; agents can read, comment on and merge PRs; a watched PR is polled every 2 minutes and wakes the agent on failed checks, reviews or conflicts; GitHub stacks can be merged or rebased; Linear and Jira issues can be linked (`docs/user/source-control.md`). Conduit has no commit, push or PR RPC or UI (`src/lib/contracts/ws-rpc.ts`). Now that sessions get their own worktrees, this is the missing last step.

### 2. Diff pane: split view, uncommitted changes, commits, editing — **MEDIUM**
t3code's Diff pane adds a split layout, an Uncommitted source, a Commits source (newest 100), find in diff, and a workspace file editor (`docs/user/diffs.md`). Conduit's diff is unified only (`DiffFile.svelte` hard-codes `diffStyle: "unified"`). Stage and Discard exist (`DiffEditActions.svelte`), but only in the unstaged scope, which nothing in the UI opens: only the URL `?diff=unstaged` reaches it (`src/lib/frontend/stores/diff-selection.ts`). There is no commits view, and files are read-only (`FileViewer.svelte`).

### 3. Remote access beyond Tailscale — **MEDIUM**
t3code has one-time pairing links, a managed `cloudflared` tunnel (T3 Connect), desktop-managed SSH, several routes per host with failover, and one client attached to several hosts (`docs/user/remote-access.md`). Conduit has Tailscale Serve, mkcert HTTPS, a PIN and a QR code of its URL. Reaching it is still the user's job, and each client talks to one daemon.

### 4. Outside agents and scripting — **MEDIUM**
t3code serves an OAuth MCP endpoint (`/mcp`) through which Claude Code, Codex, ChatGPT or a bot can read, start and message threads, and `t3 thread start|send|show` scripts threads on the host (`docs/user/outside-agents.md`). Conduit's MCP tools are in-process, for agents conduit launches, and its CLI (`src/bin/cli-core.ts`) cannot create or message sessions.

### 5. Scheduled tasks, webhooks and workflows — **MEDIUM / LOW**
t3code runs single prompts on a schedule or a webhook, and durable multi-step TypeScript workflows with approvals, a Labs feature (`docs/user/project-settings.md`, `docs/user/workflows.md`). Conduit's only timed action resumes a session after a usage limit (`ContinueSession` with `at`).

### 6. More providers, and worktrees on every provider — **MEDIUM / LOW**
t3code also drives Antigravity, Kiro, Pi, Muse Code, fx and any ACP agent (`apps/server/src/provider/builtInDrivers.ts`, `docs/user/providers-acp.md`); one generic ACP adapter would cover most of them. In conduit, new worktrees and forks with files work on Claude and OpenCode only; Codex and Cursor set `supportsNewWorktree: false` (`src/lib/contracts/provider-instance.ts`). t3code creates the worktree itself (`apps/server/src/workspace/TaskFolders.ts`), independent of the provider.

### 7. Cross-provider delegation — **LOW**
A t3code agent can call `delegate_task` to hand work to another provider or model, optionally in its own worktree, and the child thread gets its own composer (`docs/user/subagents.md`). Conduit shows native subagents (`claude-subagent-materializer.ts`, `codex-subagents.ts`), but they always run on the parent's provider.

### 8. Configurable keybindings and project actions — **LOW**
t3code's shortcuts are user-editable (`~/.t3/userdata/keybindings.json`, with `when` conditions), and `t3.json` actions run when a worktree is created, when a thread settles, or from a key (`script.<id>.run`) (`docs/user/keybindings.md`, `docs/user/t3-json.md`). Conduit now has global shortcuts and a `?` cheat sheet (`ShortcutSheet.svelte`), but none can be rebound, and `conduit.json` holds one setup script (`src/lib/contracts/project-file.ts`).

### 9. Open in external editor — **LOW**
`mod+o` opens the thread's folder in the preferred editor: VS Code, Cursor, Zed, the JetBrains IDEs and others (`packages/contracts/src/editor.ts`). Conduit's file paths open only inside the app.

### 10. Native desktop and mobile apps — **LOW**
Desktop builds install through Homebrew, winget, scoop, AUR and `.deb`; iOS and Android apps are in the stores, with Live Activities, widgets and Android Live Updates (`docs/user/install.md`, `docs/user/mobile-notifications.md`). Conduit is a PWA with Web Push.

### 11. Importing existing sessions — **LOW**
t3code's Welcome page imports Claude Code, Codex and Pi conversations from the last 30 days (`docs/user/welcome-page.md`). Conduit cannot import sessions started outside it.

### 12. Smaller gaps — **LOW**
- Voice dictation (`docs/user/voice-input.md`).
- Guest links share one live thread with one browser for 24 hours; the host approves each guest message (Labs, `docs/user/guest-links.md`). Conduit's Share Session shows a QR code of the URL, and the viewer still needs the PIN.
- Composer: `@` other threads or models, `#` pull requests, prefilled prompt links, a prompt stash (`docs/user/composer.md`, `docs/user/prompt-links.md`), and files in question answers (`docs/user/question-attachments.md`).
- MCP Apps: interactive MCP UIs inline in the thread (`docs/user/html-renders.md`).
- Appearance: custom themes and CSS, background images, LaTeX in chat (`docs/user/appearance.md`). Conduit has light, dark and system, and renders KaTeX only inside diagrams.
- MCP servers for agent sessions, and skill hiding, set in `settings.json` (`docs/user/tools.md`).
- Secrets through 1Password (`docs/user/secrets.md`).
- Devices: iOS Simulators and Android emulators that agents drive (`docs/user/devices.md`).
- Managed machine-wide policy (`docs/user/managed-policy.md`).
- Desktop-only: SnapShots, default-browser mode, cookie import from other browsers, custom frontends.

---

## In-app browser

### t3code

- **Runtimes.** A tab's runtime is `"server"` or `"desktop"` (`packages/contracts/src/preview.ts`), chosen by `previewRuntimeFor` in `apps/web/src/browser/previewRuntime.ts`. It returns `"server"` except in the Electron app for a non-primary environment whose localhost the desktop can load itself (local, or through the preview tunnel); only that case uses an Electron `<webview>`. A server tab is not always headless: a tab that opens while the desktop app is attached to the server (its own environment) is hosted by Electron and driven over CDP (`desktopRenders` in `apps/server/src/preview/ServerBrowser.ts`); otherwise, or if the desktop doesn't attach within 10 s, the server runs it in chrome-headless-shell under Playwright, and it stays headless until it closes. Web and mobile clients always watch a server tab as CDP screencast JPEGs over the `/api/preview-stream/ws` WebSocket, whichever host renders it (`apps/server/src/preview/ServerBrowserStream.ts`).
- **Input** to a streamed tab goes back as mouse, wheel, key, text, navigation and select-menu messages, replayed with CDP `Input.dispatch*`. The server has no touch input: the client turns taps into mouse events and pans into wheel events (`apps/web/src/browser/ServerBrowserSurface.tsx`). Both mobile apps use the same stream.
- **Agent tools.** 14 MCP tools. Twelve drive server tabs only: `preview_status`, `preview_open`, `preview_navigate`, `preview_dialog`, `preview_resize`, `preview_set_appearance`, `preview_snapshot`, `preview_act`, `preview_evaluate`, `preview_wait_for`, `preview_recording_start` and `preview_recording_stop` (`apps/server/src/mcp/toolkits/preview/tools.ts`), plus `t3_preview_list` and `t3_preview_close`, which list and close tabs of either runtime (`apps/server/src/mcp/toolkits/previewControls/`). Only agents inside a thread get them, and a setting, on by default, turns them off.
- **Human side.** A panel with URL bar and tabs; take and release control of a streamed tab (`takeControl` in `apps/server/src/preview/ServerBrowser.ts`); a cursor that shows the agent's pointer; stand-ins for native select menus, JavaScript and HTTP-auth dialogs, and file choosers (with an upload route); a device toolbar; a mini-player and picture-in-picture. The PDF stand-in covers only t3code's own `/api/assets/*.pdf` files (`apps/server/src/preview/PdfDocumentNavigation.ts`).
- **Electron only.** The element picker with annotations, find in page, and DevTools. They also work on server tabs that Electron renders, but never on web, mobile or headless tabs (`apps/web/src/components/preview/PreviewView.tsx`). t3code builds them on Electron, so they don't carry over as they are.
- **Lifetime.** Tabs belong to a thread and live in server memory, so a restart drops them. Idle agent tabs that nobody is watching close after 30 minutes, and the headless browser stops after 5 idle minutes. Saved profiles are shared across threads and projects. An agent tab that names no profile uses the default profile a client reported, and gets its own throwaway context only when none was reported, or in Incognito, and never when Electron hosts it.
- **Network reach.** `normalizePreviewUrl` (`packages/shared/src/preview.ts`) rejects schemes other than http and https, and checks no host. The Chrome launch has no proxy or host rules (`ServerBrowserContexts.ts`). The server browser can therefore reach loopback on any port, private LAN ranges, link-local addresses including cloud metadata (169.254.169.254), and the public internet, and any paired standard client holds the `preview:operate` scope that points it there. Separately, the preview tunnel (`apps/server/src/preview/PreviewTunnel.ts`, on by default) gives a client with `terminal:operate` a raw TCP connection to any loopback port except t3code's own. t3code's HTML-render browser does sit behind a public-only proxy (`apps/server/src/htmlRender/publicProxy.ts`); its preview browser does not.

### Conduit today

- **Page Browser** (`src/lib/domain/daemon/Layers/page-browser-layer.ts`, ported from t3code's HTML-render browser): one lazily launched chrome-headless-shell under Playwright, installed on demand, refused unless Chromium's sandbox is on, and replaced when it crashes. Each job gets a fresh context, a document served at a made-up origin, and a 20 s budget (`PAGE_LOAD_BUDGET_MS`), two jobs at a time. Its per-launch SOCKS5 proxy reaches public addresses only (`src/lib/domain/daemon/Services/public-proxy.ts`). It backs `html_render` and `html_preview`, which render HTML the agent wrote; it never opens a URL.
- **Dev-server discovery.** The port watcher (`src/lib/domain/persistence/Services/port-watcher.ts`) attributes each listening port to the session whose agent started it, `conduit server mark` declares one at once, and `SessionServers.svelte` lists them.
- **Dev servers on a phone.** The Preview Gate (`src/lib/domain/daemon/Layers/preview-gate-layer.ts`) puts each live server behind its own loopback proxy and `tailscale serve --https=<port>`, requires conduit's login cookie when a PIN is set, and fails closed once the server stops. It opens the app in the device's own browser, not inside conduit.
- **Browser Tabs** (`src/lib/domain/daemon/Layers/browser-tabs-layer.ts`): long-lived pages in the same Page Browser, 4 per session and 20 per daemon (`src/lib/contracts/page-constants.ts`), closed after 30 idle unwatched minutes, and gone when the daemon stops. A session's tabs share one ephemeral Session Browser Context. Each tab reaches the session's own live Servers and the public internet and nothing else, re-checked on every connection, with a DNS rebinding guard.
- **Stream and input.** Every client watches a tab as CDP screencast frames over `/browser-stream` (`BROWSER_STREAM_PATH`, behind the PIN like every other socket). Whoever drives sends mouse, wheel, keys and text back; the phone's taps and pans become mouse and wheel input.
- **Human side** (`src/lib/frontend/components/browser/`): a Browser view in the right pane on desktop and a views card on the phone, with URL row, tab strip and one Driver toggle ("Codex is driving · Take control" / "You're driving · Hand back to Codex"); the agent's pointer; a floating mini-player for agent-opened tabs; a Browser place listing every project's tabs; a choice of where a Server opens; state pages for refused, crashed and reconnecting tabs; a chat row per Page Visit; and stand-ins for the page's select menus and its alert, confirm, prompt, leave-page and HTTP sign-in dialogs (`BrowserSelectMenu.svelte`, `BrowserPageDialog.svelte`).
- **Agent tools.** Twelve `browser_*` Browser Tools on Codex, Claude, Cursor and OpenCode (`BROWSER_TOOLS` in `src/lib/contracts/browser.ts`): t3code's set minus recording. The ones that act on the page refuse while you drive, and act, evaluate and dialog go through conduit's own approval in plan and ask modes. A Daemon Settings switch takes them all away while you keep the browser.

### What conduit leaves out

Decided out of scope: recording, the element picker and annotations, DevTools, find in page, PDF stand-ins, file choosers, uploads and downloads, cookie import, passkeys, persistent or shared profiles, pinch zoom, tabs that survive a restart, and anything that needs Electron. A tab can't reach the LAN, other loopback ports or another session's servers, even when you type the URL yourself.

### Decided scope

Decided by the user on 2026-12-09: conduit's in-app browser will be fully interactive from a phone, from any conduit page, and from the PWA. Not watch-only, and not agent-only. With no desktop shell, t3code's streamed server tabs are the model that fits, and the Electron-only extras are out of scope as t3code builds them. The network policy has to sit between the Page Browser's public-only proxy and t3code's preview browser, which has none.

---

## Already at parity (not gaps)

Image upload (paste, drag, camera), slash commands, `@` file mentions, model, variant and context-window selection, plan mode, permission modes, worktree sessions, file-restoring rewind and forks, git-backed turn and branch diffs with line comments to the agent, switching provider or model mid-session with a context handoff (`HandoffDialog.svelte`), several accounts per provider with usage and quota display, queued and steered messages, `/goal` (Claude and Codex), pin, settle, snooze and archive, sessions without a project, side threads, inline HTML renders (`html_render`, `html_preview`), title-generation model choice, multi-tab terminal, read-only file browser, multi-folder and non-git projects, multi-project and OpenCode multi-instance management, background service and keep-awake, PWA and Web Push, PIN auth, subagent navigation, todo overlay, Mermaid and syntax rendering, and the setup wizard (mkcert HTTPS, Tailscale, QR).

## Bottom line

The git-native gaps that led the July list are closed, except getting the work out: commit, push and PR. t3code's edge now is the source-control workflow around PRs, and reach: remote pairing and tunnels, outside agents over MCP, native apps, and more providers. Conduit leads on rewind: any provider, moves undoable with a head log and branch switcher (`HeadLogDialog.svelte`, `BranchSwitcher.svelte`) within the Codex and OpenCode limit above, and files restored in any folder, refused only if another session has run there since, whereas t3code's "Edit from here" deletes the later messages and restores files only in a worktree no other thread uses (`docs/user/composer.md`). Conduit's recaps and message surfacing (`ListRecaps`, `GetMessageSurfacing`) have no counterpart in t3code's docs.
