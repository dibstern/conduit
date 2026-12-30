<p align="center">
  <img src="src/lib/frontend/static/web-app-manifest-192x192.png" width="64" alt="">
</p>

<h1 align="center">conduit</h1>

<h3 align="center">Your agents keep working.<br>You keep moving.</h3>

<p align="center">
  An agentic IDE for Claude, Codex, Cursor and OpenCode,<br>designed for your desk and your phone.
</p>

<p align="center">
  <a href="#start">Install</a> ·
  <a href="#agents">Agents</a> ·
  <a href="#phone-setup">Phone setup</a> ·
  <a href="#cli">CLI</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/hero-dark.png">
  <img src="media/readme/hero-light.png" alt="One Conduit session on a desktop browser, with a terminal open under the chat, and the same session on a phone">
</picture>

<table>
<tr>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/continuity-dark.png">
  <img src="media/readme/continuity-light.png" alt="A half-written message in the desktop composer, already in the phone composer">
</picture>

**01 · Continuity**

Type half a message at your desk; it is already waiting on your phone. Every device opens the same transcript, draft and terminal.

</td>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/craft-dark.png">
  <img src="media/readme/craft-light.png" alt="The phone terminal with its key row above the keyboard">
</picture>

**02 · Craft**

A phone terminal built for thumbs: flick keys, locking modifiers, pinch to resize, a key row above the keyboard.

</td>
<td width="33%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/readme/control-dark.png">
  <img src="media/readme/control-light.png" alt="A running turn with a steering message and a queued message waiting under it">
</picture>

**03 · Control**

Steer, queue, branch, rewind, undo. Four agents, each on your own accounts.

</td>
</tr>
</table>

## Start

```bash
npx conduit-code   # Node 26.10+
```

That prints the server's URL and a QR code, starting the server in this
terminal if none is running. Open the URL and add your projects there; every
project shares one port.

Install it globally (`npm install -g conduit-code`) to get the `conduit`
command used below. `conduit serve` runs the server in a terminal, and
`conduit service install` keeps it running at login on macOS and Linux.

Before you open Conduit to other devices, set a PIN: `conduit --pin <4-8 digits>`.

## Agents

Conduit drives four agents. You pick one per session in the composer, along
with its model and effort.

| Agent | Needs | Signs in with |
|---|---|---|
| **Claude** | Nothing extra; the Claude Agent SDK ships with Conduit | Your Claude Code login, or a folder you pick with `--claude-config-dir` |
| **Codex** | `codex` 0.160.0 or newer on your PATH | ChatGPT in the browser, a device code, or `OPENAI_API_KEY` |
| **Cursor** | Nothing extra; the Cursor SDK installs with Conduit | A browser login or `CURSOR_API_KEY` |
| **OpenCode** | `opencode` on your PATH | OpenCode's own config. Conduit uses a server already on port 4096, or starts its own and stops it after 10 idle minutes |

Each agent can have several accounts, such as Personal and Work, set up in
Settings → Providers. The sidebar shows plan usage for Claude, Codex and
Cursor, warns before a limit, and can hand a session to another account.

Some features depend on the agent. Goals work with Claude and Codex. OpenCode
queues messages you send mid-turn instead of steering. **Cursor runs tool calls
without asking**; its own sandbox is the boundary.

## Phone setup

Push notifications and the home screen app need HTTPS on every device except
the computer running Conduit, where `http://localhost` already counts as secure.

### With Tailscale (recommended)

Tailscale provides a real certificate and renews it, so phones need nothing
installed.

1. Once per tailnet, open the [DNS page](https://login.tailscale.com/admin/dns)
   in the Tailscale admin console and enable MagicDNS and HTTPS Certificates.
2. Start Conduit with Tailscale Serve:

   ```bash
   conduit serve --tailscale-serve
   ```

   Conduit stays on `127.0.0.1`, and Tailscale serves it at
   `https://<machine>.<tailnet>.ts.net:2633`. The setting is saved, so later
   starts and `conduit service install` keep it. `--no-tailscale-serve` turns
   it off and removes only Conduit's handler.
3. On your phone, open that URL or scan the QR code Conduit prints, then add it
   to your home screen.

Dev servers your sessions run get their own HTTPS address on your tailnet,
behind the same Conduit login.

Home screen apps and push subscriptions belong to one exact address. If you
used Conduit from another address before, add the app again from the new one
and turn notifications back on. Tailscale certificates are public, so your
machine and tailnet names appear in
[certificate transparency logs](https://tailscale.com/kb/1153/enabling-https).

#### Use two machines in one tab

Run Conduit with Tailscale Serve and a PIN on **both** machines. Open the
app on machine A at its HTTPS address. Use a trusted browser profile and
app origin. Anyone with access to that profile or code running on that
origin can use its saved device credential.

1. Sign in on B and open **Settings → Server → Access to this machine**.
   By default the browser can read conversations. **Read only** adds files,
   diffs, terminal output and diagnostics. **Standard** enables all tools
   and server settings. **Admin** adds the ability to invite devices and
   change or revoke other devices' access, including other Admins. Select
   B in **Settings → Server** to do this from A. Removing a permission
   also removes Admin access. Existing grants keep their permissions.
   Tasks and terminal input can run commands as your user, even when file
   access in the UI is disabled.
2. Choose **Create invitation** and **Copy invitation**. Keep the link
   private. The first browser on your tailnet to redeem it gets access.
3. Within five minutes, paste the complete link into **Settings → Server →
   Paired machines** in A's tab and choose **Add machine**. Check B's
   address before confirming **Pair machine**. B binds the device grant
   to A's exact HTTPS origin, including the port.

To restrict the link in advance, select **Restrict to one app** before
creating the invitation and enter A's exact HTTPS origin, including any
non-default port and excluding the path. You can open that link directly
in the receiving browser.

Use the machine headings in the sidebar to switch sessions. Settings has
its own machine selector. Projects, files, terminals, Browser Tabs and
sessions stay on their original machine. The browser must be able to
reach both machines directly. Pairing requires Tailscale Serve and does
not use Funnel or a LAN address.

**Forget machine** removes the saved connection in this browser. To withdraw
access on B, sign in there, choose **Refresh devices** and **Revoke device**.
You can also change a device's access there. Reconnecting a revoked device
requires another invitation.

#### Add a changing pool of workers

Approve a list of workers once and each one appears in your tab as it starts,
without an invitation. Your tab's machine, A here, signs each browser in, and
every worker is set up to trust A. A worker also needs Tailscale Serve and a
PIN of its own.

1. On A, write the list as JSON. Root or the account Conduit runs as must own
   the file, and only its owner may be able to write to it:

   ```json
   {
     "origins": ["https://worker-*.example.ts.net"],
     "workers": [
       {
         "workerId": "one",
         "environmentId": "7350fa00-3c4a-4d02-87df-79a67adaecb0",
         "name": "Worker one",
         "origin": "https://worker-1.example.ts.net"
       }
     ]
   }
   ```

   `origins` limits where workers may live. An entry is one exact origin, or
   has a single `*` in the machine name. `conduit activity` on a worker prints
   its `environmentId`. The list names machines and grants nothing, so keep
   credentials out of it.
2. Open **Settings → Server → Paired machines → Worker pool** in A's tab, enter
   the file's path and choose **Check file**. Review the file, the allowed
   addresses, A's key and the most access the browser can get, then choose
   **Approve worker pool**. The default is reading conversations only.
3. Choose **Copy worker setup** and start each worker with that option once.
   It is saved, and `conduit service install` takes it too:

   ```bash
   conduit serve --tailscale-serve --enroll-from 'https://a.example.ts.net#key=...'
   ```

The tab reads the list every 30 seconds while it is visible. Keep a sleeping
worker in the list: it shows as offline with the time it was last seen, and
reconnects when it wakes. Taking it out of the list removes it from the tab.

A worker that comes back with a different identity at a known address or
worker ID needs **Approve replacement** first. To change the allowed addresses
or the access, remove the pool and approve it again, then copy the setup to
the workers again if the access grew.

To withdraw access:

- **Revoke device** on a worker turns away that browser's current sign-in on A.
  It is not added again by itself. Anyone who can sign in to A afresh can still
  join, so also change A's PIN if you no longer trust the person.
- **Remove worker pool** in A's tab takes the workers out of every browser
  that uses A. Workers keep the device grants until you revoke them there or
  they expire after 90 days.
- `conduit serve --enroll-from off` on a worker stops new browsers joining. It
  leaves existing devices in place.

#### When a system service owns Tailscale Serve

Use this when Conduit runs under an account that must not control Tailscale.
Conduit reads one status file and never runs the Tailscale CLI, so its
account needs no access to the Tailscale socket.

1. If Conduit managed Serve on this machine before, start it once with
   `--no-tailscale-serve` to remove its handler.
2. As root, map the origin to Conduit's port and nothing else:

   ```bash
   tailscale serve --bg --https=443 http://127.0.0.1:2633
   ```

   A foreground `tailscale serve` held by a system service works too.
3. As root, run a bridge that rewrites the status file at least every 60
   seconds. Renaming it into place means Conduit never reads half a file:

   ```bash
   #!/bin/sh
   set -eu
   umask 022
   dir=/var/run/conduit-serve
   mkdir -p "$dir"
   while :; do
     status=$(tailscale status --json --peers=false)
     serve=$(tailscale serve status --json)
     printf '{"observedAt":"%s","status":%s,"serve":%s}' \
       "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status" "$serve" >"$dir/next"
     mv "$dir/next" "$dir/status.json"
     sleep 5
   done
   ```

4. Set a PIN, then start Conduit:

   ```bash
   conduit serve --external-serve https://worker.example.ts.net \
     --serve-status /var/run/conduit-serve/status.json
   ```

   Both values are saved. `--tailscale-serve` or `--no-tailscale-serve`
   returns to the mode where Conduit manages Serve.

Conduit checks the node name, certificate, port, root handler and exact
target on each remote request. It refuses Funnel, extra paths, and a port
with more than one mapping. If a check fails or the PIN is removed, remote
requests are refused and remote connections close within a few seconds, while
`http://localhost:2633` keeps working. **Settings → Server** shows the origin
or the reason. Dev servers get no tailnet address in this mode.

### On your LAN, without Tailscale

Install [mkcert](https://github.com/FiloSottile/mkcert):

```bash
brew install mkcert && mkcert -install
```

`conduit serve` then creates a certificate and listens on every network
interface, so phones on your LAN can reach it. To trust the certificate on a
phone, open the setup address Conduit prints (`http://<ip>:<port+1>/setup`).

### Notifications

Conduit sends a push when a turn finishes, fails, asks you a question, needs a
permission, or a goal gets stuck. Tapping one opens that session, where you
answer or approve. A tab you are looking at plays a sound instead.

## Security

**With no PIN, anyone who can reach the address can use Conduit.** Set one with
`conduit --pin <4-8 digits>`. Five wrong tries lock sign-in for 15 minutes, a
browser stays signed in for 24 hours, and changing the PIN signs every browser
out.

Conduit listens on `127.0.0.1` unless you set `--host` or `HOST`, or a mkcert
certificate is in use, which makes it listen on every interface. Tailscale
Serve keeps it on loopback.

Requests from other websites are refused, over both HTTP and WebSocket. The
CLI talks to the server through a Unix socket only your user can open, and
config files are written owner-only.

Don't expose Conduit to the public internet. For remote access, use
[Tailscale](https://tailscale.com) or a VPN.

## CLI

```
Usage: conduit [command] [options]

  With no command, prints the server URL, starting the server in this process
  first if none is running.

Commands:
  serve                 Run the server in this process until stopped
  stop                  Shut down the server and its managed processes
  service install       Install a launchd/systemd user service (accepts server options)
  service uninstall     Stop and remove the user service
  service status        Show service state, PID and log paths
  doctor                Check registered projects' shell env and tools locally
  server mark <port> --serving|--awaited
                        From an agent's shell: declare a server the session runs

Options:
  --status              Show server status
  --stop                Alias for stop
  --pin <PIN>           Set/update PIN (4-8 digit)
  --add <path>          Add project by path
  --remove              Remove current project
  --list                List all projects
  --title <name>        Set project display title
  --instance <action>   Manage OpenCode instances
                        Actions: list, add, remove, start, stop, status
                        Managed:   --instance add work --port 4097 --managed
                        Unmanaged: --instance add remote --url http://host:4096
  -p, --port <port>     HTTP server port (default: 2633, 0 picks a free port)
                        When used with --instance, sets the instance port
  -H, --host <addr>     Bind address (default: 127.0.0.1, or HOST env var)
  --oc-port <port>      OpenCode server port (default: 4096)
  --claude-config-dir <path>
                        Claude Code config dir (CLAUDE_CONFIG_DIR) for Claude
                        sessions; persisted in daemon.json for future starts
  --managed             Mark as managed (spawned by relay-daemon; used with --instance add)
  --url <url>           External URL for unmanaged instances (used with --instance add)
  --log-level <level>   Set log level: error, warn, info (default), verbose, debug
  --log-format <format> Set output format: pretty (default), json
  --no-https            Disable TLS
  --tailscale-serve     Serve HTTPS on your tailnet through Tailscale Serve;
                        persisted in daemon.json for future starts
  --no-tailscale-serve  Turn Tailscale Serve off and remove Conduit's handler
  --external-serve <https origin> --serve-status <file>
                        A system service owns Tailscale Serve and writes its
                        status to <file>. Conduit verifies it and never runs
                        the Tailscale CLI. Needs a PIN. Persisted in daemon.json
  --enroll-from <worker setup>|off
                        Let browsers signed in to another machine add this one
                        without an invitation; persisted in daemon.json
  -h, --help            Show this help
```

Environment variables: `HOST`, `CONDUIT_CONFIG_DIR`, `XDG_CONFIG_HOME`,
`OPENCODE_URL`, `OPENCODE_SERVER_USERNAME`, `OPENCODE_SERVER_PASSWORD`,
`CONDUIT_CODEX_BINARY`, `CURSOR_API_KEY`, `LOG_LEVEL`, `LOG_FORMAT`.

Config lives in `~/.config/conduit`, or `$XDG_CONFIG_HOME/conduit`, or
`CONDUIT_CONFIG_DIR`.

### Run as a user service

```sh
conduit stop                          # Fully stop a running server first
conduit service install --port 2633
conduit service status                # Installed/loaded/running state, PID and log paths
conduit service uninstall             # Stop the service and remove its unit
```

The service runs `conduit serve` through your login shell (`$SHELL -l -c`), so
put tools it needs in your login-shell startup files. It keeps the working
directory and server flags from install time; to change flags, uninstall and
reinstall. macOS uses `~/Library/LaunchAgents/dev.conduit.server.plist`, Linux
uses `~/.config/systemd/user/conduit.service`. Logs are `service.stdout.log`
and `service.stderr.log` in the config directory, and uninstall keeps them.

### Stop an idle machine safely

If something else powers this machine off, ask Conduit first. These commands
print JSON and need no token on the machine itself.

```sh
conduit activity                      # What is running, queued or waiting now
conduit drain                         # Refuse new work, print the drain id
conduit drain --check <drain id>      # Exits 0 only when it is safe to stop
conduit drain --cancel <drain id>     # Take new work again
```

1. Read `conduit activity` until `idleSince` is old enough for you.
2. Run `conduit drain`. New messages, launches, terminals and scheduled starts
   are refused with a "retry later" error. Running work continues, and you can
   still read, stop and answer sessions.
3. Repeat `conduit drain --check <drain id>`. Power off when it exits 0, or
   cancel the drain when you give up.

Turns, child sessions, queued messages, background tasks, setup scripts, active goals, open
questions, pending approvals, live terminals and keep-awake all keep the
machine up. An idle OpenCode server and a session waiting for its usage limit
to reset are reported, but don't.

Treat every other result as busy: a non-zero exit, no answer, `"complete": false`
or an old `observedAt`. A server restart opens the gate again and voids the
drain id, so start over.

## Architecture

```mermaid
graph LR
    Browser["Browsers<br>desktop · phone"] <-->|"WebSocket /rpc"| Server["Conduit server :2633"]
    Server <--> Store[("Event store<br>SQLite, per project")]
    Server <--> Claude["Claude Agent SDK"]
    Server <--> Codex["codex app-server"]
    Server <--> Cursor["Cursor SDK"]
    Server <--> OpenCode["opencode serve"]
    Server -->|"Web Push"| Browser
```

One server hosts every project on one port. Conduit owns the state: each
project's sessions, messages and drafts live in a SQLite event store, and the
agents are execution engines that stream events into it. That is why every
device sees the same session.

It is also why the server can restart mid-turn. Claude, Codex and Cursor
runners, terminals and managed OpenCode keep running when `conduit serve`
stops, and the next start picks them up again.

## FAQ

<details>
<summary>Common questions</summary>

**Does my code leave my machine?**
Conduit runs on your computer and your files stay there. The only traffic out
is each agent's own API calls, the same as its CLI. Optional message surfacing
(off by default) sends turn messages to TypeSafe's API to sort them.

**Is this a terminal wrapper?**
No. Conduit drives each agent through its SDK or app-server protocol, never by
reading terminal output.

**Do I need OpenCode?**
No. Any one of the four agents is enough.

**Do I need mkcert?**
No. The computer running Conduit works over plain `http://localhost`. Other
devices need HTTPS for push and the home screen app: use
`conduit serve --tailscale-serve`, or mkcert on a LAN.

**What happens if the server stops or crashes?**
Running turns, terminals and managed OpenCode keep going, and the next
`conduit serve` picks them up and replays any steered or queued messages. An
installed service restarts the server for you. `conduit stop` shuts everything
down.

**The CLI says the server is from another build.**
After an upgrade, run `conduit stop`, then `conduit serve`.

</details>

## Contributing

```sh
mise trust && mise install   # Node 26.10.0 and pnpm 11.17.0
pnpm install
pnpm dev:all
```

`pnpm dev:all` rebuilds on save and restarts the running Conduit; sessions keep
running through restarts. If no service is running, it starts its own server.
It also runs Vite (usually http://127.0.0.1:5173) for instant UI hot reload
against that server. For a child server, pass options with
`pnpm dev:all -- --port 2700`.

Bug fixes are welcome. For features, please
[open an issue](https://github.com/dibstern/conduit/issues) first. If you use
Conduit, tell us how in
[Discussions](https://github.com/dibstern/conduit/discussions).

## Thanks

Conduit exists because of [Clay](https://github.com/chadbyte/clay), which put
Claude Code in the browser on any device, with push notifications and mobile
approvals. Conduit started from Clay's approach and grew from there.

## Disclaimer

Independent project, not affiliated with Anthropic, OpenAI, Cursor or the
OpenCode project.

Conduit is provided "as is" without warranty of any kind. You are responsible
for complying with the terms of service of the AI providers and other services
you use with it, including their rules on account sharing and rate limits. The
authors assume no liability for misuse or violations arising from its use.

## License

[MIT](LICENSE)
