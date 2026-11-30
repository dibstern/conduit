# HTML pages: provider probe findings

Ticket `conduit-test-1h0n3.2`, epic `conduit-test-1h0n3` (html_preview and html_render).

Each provider got one stub tool, `html_probe`, through the route its adapter
would use. The tool returns the same two-part result:

- `PROBE_TEXT`: 6,058 code points (6,426 UTF-16 units, 8,569 UTF-8 bytes,
  sha256 `25f83e0d…93ef`), well over 2,000 code points. It mixes JSON-hostile
  ASCII, CJK, Hangul, astral and ZWJ emoji, NFD forms, and invisible and RTL
  characters. The full fixture is in `scripts/spikes/html-pages-probe/fixture.ts`.
- `codeword.png`: 8,250 bytes, sha256 `137cba19…8799`, showing `QUOKKA-7391`.
  The code word appears nowhere in the text, so the model can only get it from the image.

The evidence JSON files sit in [`2026-11-24-html-pages-provider-probe/`](2026-11-24-html-pages-provider-probe/).
In them, `PROBE_TEXT` is replaced by a sha256 tag and base64 runs by their length
and decoded sha256. Each echo comparison checks the code-point count, UTF-16
length, UTF-8 length and sha256. The repo and home paths read `<repo>` and `<home>`,
and the Claude init message's local user config (commands, skills, agents, plugins,
memory paths) reads `<redacted: local user config>`.

## Answers

| Provider | Question | Answer | Evidence |
| --- | --- | --- | --- |
| Codex 0.167.1 (`dynamicTools`, mock Responses API) | Echoed text reaches conduit unchanged | **Yes** | [codex.json](2026-11-24-html-pages-provider-probe/codex.json) `start.echoComparison.identical`: the `item/completed` `dynamicToolCall.contentItems[0].text` is identical. `modelRequestTextComparison` shows the model request text is identical too. |
| Codex | Model reads the code word | **Unknown: the mock model cannot read.** The image does reach the model request. | `start.modelRequestPngFoundAt` = `request[1].input[5].output[1].image_url`. It arrives as `function_call_output.output` `[input_text, input_image(detail:"high")]` carrying the PNG data URL. |
| Codex | Must `dynamicTools` be declared again on `thread/resume`? | **No.** Redeclaring also does nothing: resume cannot add a tool. | `resumeWithoutTools`: a fresh process resumes without `dynamicTools`; `html_probe` is still in the request tools and `item/tool/call` reaches the client. `resumeWithTools`: the extra field is accepted and ignored. `ThreadResumeParams` has no such field. `startWithoutTools` → `resumeAddsTools`: resuming with `dynamicTools` leaves the tool undeclared, and the model's call gets `"unsupported call: html_probe"`. |
| Codex | Does a `thread/fork` (with `excludeTurns`, as the adapter calls it) keep the dynamic tools? | **Yes.** Fork, like resume, cannot add them. | `forkWithoutTools`: a fresh process forks the thread without `dynamicTools` and gets a new thread id. `html_probe` is declared in both of its requests, `item/tool/call` reaches the client on the forked thread id, and the echo is identical. `forkAddsTools`: forking the tool-less thread with `dynamicTools` is accepted, but the tool stays undeclared and the call gets `"unsupported call: html_probe"`. `ThreadForkParams` has no `dynamicTools` field, even in `codex app-server generate-ts --experimental` output; only `ThreadStartParams` has one. |
| OpenCode 1.19.5 (plugin tool, loopback chat-completions model) | Echoed text reaches conduit unchanged | **Yes** | [opencode.json](2026-11-24-html-pages-provider-probe/opencode.json) `storedEchoComparison.identical` (`GET /session/:id/message` tool part `state.output`) and `liveEchoComparison.identical` (`/event` `message.part.updated`). `followUpTextComparison.identical` shows the model's `tool` message is identical too. |
| OpenCode | Model reads the code word | **Unknown: the loopback model cannot read.** The image does reach the model request. | `followUpPngFoundAt` = `$[4].content[1].image_url.url`. OpenCode sends the tool message as text only and then adds a synthetic user message, `[{text:"Attached media from tool result:"}, {image_url}]`. |
| Claude (Agent SDK MCP tool, `haiku` → `claude-haiku-5-5`, Claude Code 2.1.325) | Echoed text reaches conduit unchanged | **Yes** | [claude.json](2026-11-24-html-pages-provider-probe/claude.json) `summary.echoIdentical`: in the SDK `user` message, the `tool_result` text block is identical. |
| Claude | Model reads the code word | **Yes** | `summary.finalText` = `"QUOKKA-7391"`. The image went to the model as a `tool_result` image block (`echoPngFoundAt`). |
| Cursor SDK 1.3.1 (`local.customTools`, `grok-4.7`) | Echoed text reaches conduit unchanged | **Yes** | [cursor.json](2026-11-24-html-pages-provider-probe/cursor.json) `summary.deltaEchoes`: in the onDelta `tool-call-completed` update, `toolCall.result.value.content[0].text.text` is identical. `summary.streamEchoes` shows the `run.stream()` `tool_call` message is identical too. |
| Cursor | Model reads the code word | **Yes** | `summary.deltaText` ends `"QUOKKA-7391"`. The image also reaches conduit's event stream: `deltaPngFoundAt` = `content[1].image.data`, as raw bytes (`Uint8Array`) with `mimeType: "image/png"`. `earlierAttempt` records the first run on `claude-haiku-5-5`, which the plan refused before any tool call. |

## What the adapters need to know

- **Codex**
  - Declare the tools on `thread/start` only.
  - A thread that started without them can never gain them through `thread/resume`. Sessions created before the tools ship will not have them.
  - The `item/completed` `dynamicToolCall` item carries the full image data URL in `contentItems`, so the translator must drop it before storing.
  - Every later model request in the thread replays the image (by the third probe turn, the last request in `resumeWithTools` carries three copies). Each render costs context in every later request; whether `thread/compact/start` drops the images was not probed.
- **OpenCode**
  - Return the `{ output, metadata, attachments }` object form from `@opencode-ai/plugin`.
  - The image reaches the model only as a synthetic user message. The probe model declared `attachment: true` and image input (`modelEntry` in `opencode-probe.ts`); whether OpenCode needs either to send the image was not tested.
  - The stored and live tool part keeps the data URL in `state.attachments[0].url`, and the translator must not persist it.
  - OpenCode adds `metadata.truncated` (`false` here). Truncation only applies above OpenCode's own output limit, which this probe did not reach.
- **Codex `thread/fork`**
  - A fork keeps the tools its source thread started with, so the fork path needs no change. It cannot add tools either.
  - The fork's requests replay the source thread's images, even with `excludeTurns`, which only limits the response.
- **Claude**
  - The image and the exact text both arrive, and haiku read the image.
  - The SDK `user` message repeats the base64 in `tool_use_result[1].source.data` as well as in the `tool_result` block. The translator must drop both.
- **Cursor**
  - Return `{ content: [{ type: "text" }, { type: "image", data, mimeType }] }` from the custom tool. The text and the image both arrive, and grok-4.7 read the image.
  - The `tool-call-completed` update and the stream `tool_call` message both carry the image as a `Uint8Array` at `result.value.content[1].image.data`. The translator must drop it; `JSON.stringify` would otherwise write it as an index object, `{"0":137,"1":80,…}`, many times the PNG's size.

## Running the probes

The probes are not wired into CI or any package script, and `scripts/` is outside
`tsconfig.json`'s `include`. Each one rewrites its evidence file.

```bash
node --import tsx scripts/spikes/html-pages-probe/make-codeword-png.ts   # regenerates codeword.png (Playwright chromium)
node --import tsx scripts/spikes/html-pages-probe/codex-probe.ts         # free: real codex app-server against a loopback mock
node --import tsx scripts/spikes/html-pages-probe/opencode-probe.ts      # free: pinned node_modules opencode against a loopback model
node --import tsx scripts/spikes/html-pages-probe/claude-probe.ts        # PAID: one haiku session (~$0.002)
CURSOR_PROBE_MODEL=<id> node --import tsx scripts/spikes/html-pages-probe/cursor-probe.ts  # PAID: needs CURSOR_API_KEY
```

The Claude probe uses `CONDUIT_TEST_REAL_CLAUDE_CONFIG_DIR` or `CLAUDE_CONFIG_DIR` for auth.

Cursor's plan refused the default `claude-haiku-5-5`, so the recorded run used `CURSOR_PROBE_MODEL=grok-4.7`. `Cursor.models.list()` returns ids and names, with no capability or plan flags. Cursor's model docs say the weekly pool covers Grok 4.7, 4.6, 4.5 and Composer 2.5. xAI's grok-4.7 page lists "Modalities: text, image → text".

The Cursor run predated the fixture's raw-byte handling, so its evidence was normalised once afterwards: the `Uint8Array` bytes were rebuilt and the PNG paths recomputed with `fixture.findPng`, without a new model call. `cursor.json` `normalizedAfterRun` records this.

## Untested

- Real Codex and OpenCode models reading the image. Both probes stop at checking that the PNG reaches the model request.
- OpenCode with a model that does not declare image input.
- Codex warned `Model metadata for gpt-5.4 not found` against the mock provider. That warning did not affect tool routing.
