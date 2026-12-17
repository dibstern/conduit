// The tab stream socket (conduit-test-6zn97.7) in an in-process daemon with the
// real Page Browser and real WebSocket viewers. What this must catch:
// - a full viewer on a tab of a session's Server gets no frames, or the
//   screencast keeps running once nobody watches;
// - a viewer that stops reading delays the others, or makes the daemon queue
//   past BROWSER_STREAM_MAX_BUFFERED_BYTES for it;
// - text reaches the page while the agent drives, or not while you do;
// - focusing a field sends no editableFocus, or one without the field's box;
// - the navigate RPC is refused while you drive, or works while the agent does;
// - a dark viewer under appearance "follow" leaves the page light;
// - a mini viewer resizes a Fill tab, or a full one doesn't;
// - a watched tab is reaped as idle, or closing a tab leaves a viewer that
//   stopped reading attached to it;
// - a copy sent while input backs up behind a hung page is never answered, or
//   copies sent while a viewer's socket backs up collapse into one answer;
// - a modifier held before the viewer took focus never reaches the page;
// - a crashed page, or a Page Browser that dies, isn't reported as crashed;
// - a refused top-level navigation doesn't say which host, or why;
// - with a PIN set, the stream upgrades without the cookie or from a foreign
//   origin;
// - a frame doesn't say where the page was scrolled to, or an inner panel
//   scrolled by your wheel never brings small moving frames and a sharp still
//   after, or an animating page never settles sharp;
// - a page built for another stream format gets frames it can't read instead
//   of BROWSER_STREAM_STALE.
// Writes test-results/6zn97-7-tab-stream/report.json and captured frames.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Option, Schema, Stream } from "effect";
import type { CDPSession, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_PATH,
	BROWSER_STREAM_STALE,
	type BrowserDriver,
	BrowserStreamDown,
	type BrowserStreamUp,
	type BrowserTabEntry,
	type BrowserTabId,
	type BrowserViewerKind,
	decodeBrowserFrame,
} from "../../../src/lib/contracts/browser.js";
import { BROWSER_STREAM_MAX_BUFFERED_BYTES } from "../../../src/lib/contracts/page-constants.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { SessionActivityTag } from "../../../src/lib/domain/daemon/Services/session-activity.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import type { TestWsClient } from "../helpers/test-ws-client.js";

const REPORTS = join(process.cwd(), "test-results", "6zn97-7-tab-stream");
const IDLE_CLOSE_MS = 1_500;
const report: Record<string, unknown> = {
	ticket: "conduit-test-6zn97.7",
	platform: `${process.platform}-${process.arch}`,
};
let executable = "";
let server: ReturnType<typeof spawn> | undefined;

// A field to type into, and a canvas of noise so every frame is new and large.
const FIXTURE = `<!doctype html><title>Stream fixture</title>
<style>body{margin:0}canvas{position:fixed;inset:0;width:100vw;height:100vh;z-index:-1}
input{margin:40px;font-size:24px}</style>
<input id="field"><canvas width="640" height="400"></canvas>
<script>
const canvas = document.querySelector("canvas").getContext("2d");
const noise = canvas.createImageData(640, 400);
let running = true;
window.stopNoise = () => { running = false; };
const draw = () => {
	if (!running) return;
	for (let i = 0; i < noise.data.length; i++) noise.data[i] = Math.random() * 256;
	canvas.putImageData(noise, 0, 0);
	requestAnimationFrame(draw);
};
requestAnimationFrame(draw);
</script>`;

// The session's Server: the fixture, and a second page to navigate to.
const SERVER = `require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	res.end(req.url === "/two" ? "<title>Second</title>second" : process.env.FIXTURE);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;

/** Starts the fixture inside `sessionId`; resolves to its port once it listens. */
const startServer = async (sessionId: string) => {
	server = spawn(process.execPath, ["-e", SERVER], {
		env: { ...process.env, FIXTURE, CONDUIT_SESSION_ID: sessionId },
		stdio: ["ignore", "pipe", "inherit"],
	});
	const [line] = (await once(
		createInterface({ input: server.stdout ?? process.stdin }),
		"line",
	)) as [string];
	return Number(line);
};

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	if (server?.exitCode === null) server.kill("SIGKILL");
	mkdirSync(REPORTS, { recursive: true });
	writeFileSync(
		join(REPORTS, "report.json"),
		`${JSON.stringify(report, null, "\t")}\n`,
	);
});

// Every CDP screencast call, from every session in this process.
const screencastCalls: { method: string; params: unknown }[] = [];
const screencastWaiters = new Set<() => void>();
let recordingScreencasts = false;
/** Records screencast calls; Playwright exports CDPSession only as a type. */
const recordScreencasts = async (page: Page) => {
	if (recordingScreencasts) return;
	recordingScreencasts = true;
	const probe = await page.context().newCDPSession(page);
	const prototype: Pick<CDPSession, "send"> = Object.getPrototypeOf(probe);
	await probe.detach();
	const send = prototype.send;
	prototype.send = function (
		this: CDPSession,
		...args: Parameters<CDPSession["send"]>
	) {
		const [method, params] = args;
		if (method === "Page.startScreencast" || method === "Page.stopScreencast") {
			screencastCalls.push({ method, params });
			for (const wake of screencastWaiters) wake();
		}
		return send.apply(this, args);
	} as CDPSession["send"];
};

/** Resolves once the screencast calls satisfy the predicate. */
const screencastWhere = (
	predicate: (calls: typeof screencastCalls) => boolean,
) =>
	new Promise<void>((resolve) => {
		const check = () => {
			if (!predicate(screencastCalls)) return;
			screencastWaiters.delete(check);
			resolve();
		};
		screencastWaiters.add(check);
		check();
	});

// The most the daemon has queued in-process for any one socket it sends to,
// read just after each send, when the queue is at its longest.
let mostQueuedBytes = 0;
const originalWsSend = WebSocket.prototype.send;
WebSocket.prototype.send = function (
	this: WebSocket & { readonly _isServer?: boolean },
	...args: Parameters<WebSocket["send"]>
) {
	originalWsSend.apply(this, args);
	if (this._isServer === true)
		mostQueuedBytes = Math.max(mostQueuedBytes, this.bufferedAmount);
} as WebSocket["send"];

// Each close the daemon starts on a stream socket, by code.
const serverCloses: number[] = [];
const serverCloseWaiters = new Set<() => void>();
const originalWsClose = WebSocket.prototype.close;
WebSocket.prototype.close = function (
	this: WebSocket & { readonly _isServer?: boolean },
	...args: Parameters<WebSocket["close"]>
) {
	if (this._isServer === true) {
		serverCloses.push(args[0] ?? 1005);
		for (const wake of serverCloseWaiters) wake();
	}
	originalWsClose.apply(this, args);
} as WebSocket["close"];

/** Resolves once `count` more stream sockets than `from` closed as the tab went. */
const goneClosesFrom = (from: number, count: number) =>
	new Promise<void>((resolve) => {
		const check = () => {
			if (
				serverCloses.slice(from).filter((code) => code === 4404).length < count
			)
				return;
			serverCloseWaiters.delete(check);
			resolve();
		};
		serverCloseWaiters.add(check);
		check();
	});

const decodeDown = Schema.decodeUnknownSync(
	Schema.fromJsonString(BrowserStreamDown),
);

interface Received {
	readonly message: BrowserStreamDown;
	readonly bytes: number;
	readonly at: number;
}

/** A viewer of one tab over the stream socket. */
const watch = async (
	port: number,
	tabId: BrowserTabId,
	viewer: BrowserViewerKind,
) => {
	const ws = new WebSocket(
		`ws://127.0.0.1:${port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=${viewer}&format=${BROWSER_STREAM_FORMAT}`,
	);
	const received: Received[] = [];
	const waiters = new Set<() => void>();
	ws.on("message", (data: Buffer, isBinary: boolean) => {
		const message = isBinary
			? Option.getOrThrow(decodeBrowserFrame(new Uint8Array(data)))
			: decodeDown(data.toString());
		received.push({ message, bytes: data.length, at: Date.now() });
		// Like the app, it acks each frame and probe as it arrives, which times the link.
		if (message._tag === "frame" || message._tag === "probe")
			ws.send(JSON.stringify({ _tag: "ack", seq: message.seq }));
		for (const wake of waiters) wake();
	});
	await new Promise((resolve, reject) => {
		ws.once("open", resolve);
		ws.once("error", reject);
	});
	/** The first message from `from` on that the predicate accepts. */
	const seen = <T extends BrowserStreamDown>(
		predicate: (message: BrowserStreamDown) => message is T,
		from = 0,
	) =>
		new Promise<T>((resolve) => {
			const check = () => {
				const hit = received
					.slice(from)
					.map(({ message }) => message)
					.find(predicate);
				if (hit === undefined) return;
				waiters.delete(check);
				resolve(hit);
			};
			waiters.add(check);
			check();
		});
	const send = (message: BrowserStreamUp) => ws.send(JSON.stringify(message));
	/** Waits until the daemon has applied everything sent before it. */
	const settled = () => {
		const from = received.length;
		send({ _tag: "copy" });
		return seen(
			(message): message is Extract<BrowserStreamDown, { _tag: "copied" }> =>
				message._tag === "copied",
			from,
		);
	};
	const frames = (from = 0) =>
		received.slice(from).filter(({ message }) => message._tag === "frame");
	const close = () =>
		new Promise<void>((resolve) => {
			ws.once("close", () => resolve());
			ws.close();
		});
	return { ws, received, seen, send, settled, frames, close };
};

const is =
	<Tag extends BrowserStreamDown["_tag"]>(tag: Tag) =>
	(
		message: BrowserStreamDown,
	): message is Extract<BrowserStreamDown, { _tag: Tag }> =>
		message._tag === tag;

const frameData = (received: Received) =>
	received.message._tag === "frame" ? received.message.data : new Uint8Array();

/** The first tab list the predicate accepts. */
const listWhere = (
	client: TestWsClient,
	predicate: (tabs: readonly BrowserTabEntry[]) => boolean,
) =>
	client
		.rpcCall((rpc) =>
			rpc.SubscribeBrowserTabs({}).pipe(
				Stream.map(({ tabs }) => tabs),
				Stream.filter(predicate),
				Stream.runHead,
			),
		)
		.then(Option.getOrThrow);

/** 101 when the stream upgraded; the refusal's status otherwise, 0 if dropped. */
const upgrade = (port: number, path: string, headers: Record<string, string>) =>
	new Promise<number>((done) => {
		const req = request({
			host: "127.0.0.1",
			port,
			path,
			agent: false,
			headers: {
				...headers,
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				"Sec-WebSocket-Version": "13",
			},
		});
		req.on("upgrade", (res, socket) => {
			socket.destroy();
			done(res.statusCode ?? 0);
		});
		req.on("response", (res) => {
			res.resume();
			done(res.statusCode ?? 0);
		});
		req.on("error", () => done(0));
		req.end();
	});

describe("Browser tab stream", () => {
	// test-waits-allow timeout-override: one walk streams real frames through several viewers and navigations.
	it("streams frames, gates input on the driver, follows the viewer and checks the upgrade", async () => {
		// The port watcher lists the session's Server within a second.
		process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
		process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		}).finally(() => {
			delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
			delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
		});
		try {
			const { run, port } = project;
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const serverPort = await startServer(sessionId);
			await run(
				Effect.scoped(
					Effect.gen(function* () {
						const activity = yield* SessionActivityTag;
						const changes = yield* activity.subscribe;
						const ours = () =>
							activity.background.ports().get(serverPort) === sessionId;
						if (!ours())
							yield* Stream.runDrain(changes.pipe(Stream.takeUntil(ours)));
					}),
				),
			);
			const tabId = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId,
						target: { _tag: "server", port: serverPort },
					}),
				)
				.then((opened) => opened.tabId);
			const page: Page = await run(BrowserTabs.use((tabs) => tabs.page(tabId)));
			await page.waitForLoadState("load");
			await recordScreencasts(page);
			const entryOf = (tabs: readonly BrowserTabEntry[]) =>
				tabs.find((tab) => tab.tabId === tabId);
			const drive = async (driver: BrowserDriver) => {
				const entry = entryOf(
					await listWhere(user, (tabs) => entryOf(tabs) !== undefined),
				);
				await user.rpcCall((rpc) =>
					rpc.SetBrowserDriver({
						tabId,
						driver,
						epoch: entry?.driverEpoch ?? 0,
					}),
				);
				await listWhere(user, (tabs) => entryOf(tabs)?.driver === driver);
			};
			const navigate = (url: string) =>
				user.rpcCall((rpc) =>
					Effect.result(
						rpc.NavigateBrowserTab({
							tabId,
							navigation: { _tag: "url", url },
						}),
					),
				);
			const fieldValue = () =>
				page.evaluate(
					() => (document.querySelector("#field") as HTMLInputElement).value,
				);

			// Nobody watches yet, so nothing casts; a full viewer starts one and gets frames.
			const castsBeforeViewers = screencastCalls.length;
			const a = await watch(port, tabId, "full");
			const firstFrame = await a.seen(is("frame"));
			await screencastWhere((calls) =>
				calls.some(({ method }) => method === "Page.startScreencast"),
			);
			report["frames"] = {
				castsBeforeViewers,
				firstFrame: { width: firstFrame.width, height: firstFrame.height },
			};
			expect(castsBeforeViewers).toBe(0);
			mkdirSync(REPORTS, { recursive: true });
			writeFileSync(join(REPORTS, "first-frame.jpg"), firstFrame.data);

			// Each frame says where the page was scrolled to when it was drawn.
			const scrolledFrom = a.received.length;
			await page.evaluate(() => {
				document.body.style.height = "3000px";
				scrollTo(0, 300);
			});
			const scrolled = await a.seen(
				(message): message is Extract<BrowserStreamDown, { _tag: "frame" }> =>
					message._tag === "frame" && message.scrollY === 300,
				scrolledFrom,
			);
			await page.evaluate(() => {
				scrollTo(0, 0);
				document.body.style.height = "";
			});
			report["scrolled"] = { scrollY: scrolled.scrollY, seq: scrolled.seq };

			// Your scroll of an inner panel moves the page though its frames keep the page's scroll: small
			// frames, then a sharp still. The noise behind it repaints nonstop, which alone moves nothing.
			const panel = await page.evaluate(() => {
				const element = document.createElement("div");
				element.id = "panel";
				element.style.cssText = "height:200px;overflow:auto;background:#fff";
				element.innerHTML = Array.from(
					{ length: 80 },
					(_, row) => `<p>row ${row}</p>`,
				).join("");
				document.body.append(element);
				const rect = element.getBoundingClientRect();
				return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
			});
			const panelFrom = a.received.length;
			// The socket merges wheels that queue back to back, so a pointer move keeps each its own step.
			const none = { alt: false, ctrl: false, meta: false, shift: false };
			for (let step = 0; step < 12; step++) {
				a.send({
					_tag: "wheel",
					...panel,
					deltaX: 0,
					deltaY: 40,
					modifiers: none,
				});
				a.send({
					_tag: "pointer",
					kind: "move",
					...panel,
					button: "none",
					clickCount: 0,
					modifiers: none,
				});
			}
			const moving = await a.seen(
				(message): message is Extract<BrowserStreamDown, { _tag: "frame" }> =>
					message._tag === "frame" && message.tier === "moving",
				panelFrom,
			);
			const still = await a.seen(
				(message): message is Extract<BrowserStreamDown, { _tag: "frame" }> =>
					message._tag === "frame" &&
					message.tier === "sharp" &&
					message.seq > moving.seq,
				panelFrom,
			);
			const panelScroll = await page.evaluate(() => {
				const element = document.querySelector("#panel");
				const scrollTop = element?.scrollTop ?? 0;
				element?.remove();
				return scrollTop;
			});
			report["innerPanel"] = {
				moving: moving.seq,
				still: still.seq,
				scrollY: moving.scrollY,
				panelScroll,
			};
			expect(panelScroll).toBeGreaterThan(0);
			expect(moving.scrollY).toBe(0);

			// A page built for another stream format is told to reload rather than sent frames it can't read.
			const stale = new WebSocket(
				`ws://127.0.0.1:${port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=full`,
			);
			const [staleCode] = await once(stale, "close");
			expect(staleCode).toBe(BROWSER_STREAM_STALE);

			// A viewer that stops reading neither delays the other nor queues past the cap.
			const b = await watch(port, tabId, "full");
			await b.seen(is("frame"));
			b.ws.pause();
			const pausedAt = a.received.length;
			const bBeforePause = b.received.length;
			await a.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "frame" && a.frames(pausedAt).length >= 45,
				pausedAt,
			);
			const whilePaused = a.frames(pausedAt);
			const gaps = whilePaused
				.slice(1)
				.map((frame, index) => frame.at - (whilePaused[index]?.at ?? 0));
			await page.evaluate(() =>
				(window as unknown as { stopNoise: () => void }).stopNoise(),
			);
			const resumedAt = b.received.length;
			b.ws.resume();
			await b.settled();
			const backlog = b.received
				.slice(resumedAt)
				.reduce((total, { bytes }) => total + bytes, 0);
			report["slowViewer"] = {
				fastViewerFrames: whilePaused.length,
				fastViewerLongestGapMs: Math.max(...gaps),
				slowViewerFramesWhilePaused: resumedAt - bBeforePause,
				slowViewerBacklogBytes: backlog,
				mostQueuedBytesForOneSocket: mostQueuedBytes,
				capBytes: BROWSER_STREAM_MAX_BUFFERED_BYTES,
			};
			expect(Math.max(...gaps)).toBeLessThan(1_000);
			expect(mostQueuedBytes).toBeLessThan(BROWSER_STREAM_MAX_BUFFERED_BYTES);
			const lastFrame = a.frames().at(-1);
			if (lastFrame !== undefined)
				writeFileSync(
					join(REPORTS, "after-slow-viewer.jpg"),
					frameData(lastFrame),
				);
			await b.close();

			// Closing a tab lets go of a viewer whose send is stuck behind a full socket.
			const second = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId,
						target: { _tag: "server", port: serverPort },
					}),
				)
				.then((opened) => opened.tabId);
			const fast = await watch(port, second, "full");
			const stalled = await watch(port, second, "full");
			await stalled.seen(is("frame"));
			stalled.ws.pause();
			const stalledFrom = fast.received.length;
			await fast.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "frame" && fast.frames(stalledFrom).length >= 45,
				stalledFrom,
			);
			// A hung page backs input up past the inbox; the copy behind it is still answered.
			const hung = await run(BrowserTabs.use((tabs) => tabs.page(second)));
			await hung.evaluate(() => {
				setTimeout(() => {
					for (;;);
				});
			});
			for (let x = 0; x < 300; x++)
				fast.send({
					_tag: "pointer",
					kind: "move",
					x,
					y: 1,
					button: "none",
					clickCount: 0,
					modifiers: { alt: false, ctrl: false, meta: false, shift: false },
				});
			const copiedWhileHung = await fast.settled();
			expect(copiedWhileHung.text).toBe("");
			const closesBefore = serverCloses.length;
			await user.rpcCall((rpc) => rpc.CloseBrowserTab({ tabId: second }));
			await goneClosesFrom(closesBefore, 2);
			report["closedUnderStalledViewer"] = serverCloses.slice(closesBefore);
			stalled.ws.terminate();

			// Clicking the field reports its box; your typing lands, the agent's turn drops it.
			const box = await page.evaluate(() => {
				const rect = document.querySelector("#field")?.getBoundingClientRect();
				return {
					x: rect?.x ?? 0,
					y: rect?.y ?? 0,
					width: rect?.width ?? 0,
					height: rect?.height ?? 0,
				};
			});
			const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
			const modifiers = { alt: false, ctrl: false, meta: false, shift: false };
			const beforeClick = a.received.length;
			for (const kind of ["down", "up"] as const)
				a.send({
					_tag: "pointer",
					kind,
					...center,
					button: "left",
					clickCount: 1,
					modifiers,
				});
			const focus = await a.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "editableFocus" }> =>
					message._tag === "editableFocus" && message.focused,
				beforeClick,
			);
			a.send({ _tag: "text", text: "typed" });
			a.send({
				_tag: "key",
				kind: "down",
				key: "£",
				code: "Digit3",
				modifiers: { ...modifiers, alt: true },
			});
			a.send({
				_tag: "key",
				kind: "up",
				key: "£",
				code: "Digit3",
				modifiers: { ...modifiers, alt: true },
			});
			await a.settled();
			const whileYouDrive = await fieldValue();
			await drive("agent");
			a.send({ _tag: "text", text: " dropped" });
			await a.settled();
			const whileAgentDrives = await fieldValue();
			report["input"] = { focus, whileYouDrive, whileAgentDrives, box };
			expect(focus).toEqual({
				_tag: "editableFocus",
				focused: true,
				rect: box,
			});
			expect(whileYouDrive).toBe("typed£");
			expect(whileAgentDrives).toBe("typed£");
			writeFileSync(
				join(REPORTS, "typed.jpg"),
				await page.screenshot({ type: "jpeg" }),
			);

			// The navigate RPC is yours only while you drive.
			const refusedWhileAgent = await navigate(
				`http://localhost:${serverPort}/two`,
			);
			await drive("user");
			const beforeNavigate = a.received.length;
			const accepted = await navigate(`http://localhost:${serverPort}/two`);
			const arrived = await a.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" &&
					message.url.endsWith("/two") &&
					!message.loading,
				beforeNavigate,
			);
			report["navigate"] = { refusedWhileAgent, accepted, arrived };
			expect(refusedWhileAgent._tag).toBe("Failure");
			expect(accepted._tag).toBe("Success");
			expect(arrived.title).toBe("Second");

			// A dark viewer under "follow" makes the page dark.
			const darkMatches = () =>
				page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
			await user.rpcCall((rpc) =>
				rpc.SetBrowserTabAppearance({ tabId, appearance: "follow" }),
			);
			const darkBefore = await darkMatches();
			const dark = await watch(port, tabId, "mini");
			dark.send({ _tag: "viewerTheme", theme: "dark" });
			await dark.settled();
			const darkAfter = await darkMatches();
			report["appearance"] = { darkBefore, darkAfter };
			expect(darkBefore).toBe(false);
			expect(darkAfter).toBe(true);

			// In Fill, a full viewer's size resizes the tab and a mini viewer's doesn't.
			const innerWidth = () => page.evaluate(() => window.innerWidth);
			// The noise has stopped, so the resize's own frame is the one to measure.
			const sizedFrom = a.received.length;
			a.send({ _tag: "viewerSize", width: 390, height: 700 });
			await a.settled();
			const afterFull = {
				width: await innerWidth(),
				height: await page.evaluate(() => window.innerHeight),
			};
			dark.send({ _tag: "viewerSize", width: 600, height: 600 });
			await dark.settled();
			const afterMini = await innerWidth();
			report["fill"] = { afterFull, afterMini };
			expect(afterFull).toEqual({ width: 390, height: 700 });
			expect(afterMini).toBe(390);

			// Frames carry twice the pixels of the page's CSS size, so retina screens show them sharp.
			const sized = await a.seen(
				(message): message is Extract<BrowserStreamDown, { _tag: "frame" }> =>
					message._tag === "frame" && message.width === 390,
				sizedFrom,
			);
			const jpeg = Buffer.from(sized.data);
			// The first baseline or progressive start-of-frame marker holds the pixel size.
			const sof = jpeg.findIndex(
				(byte, at) =>
					byte === 0xff && (jpeg[at + 1] === 0xc0 || jpeg[at + 1] === 0xc2),
			);
			const pixels = {
				width: jpeg.readUInt16BE(sof + 7),
				height: jpeg.readUInt16BE(sof + 5),
			};
			report["framePixels"] = {
				css: { width: sized.width, height: sized.height },
				pixels,
			};
			expect(pixels).toEqual({ width: 780, height: 1400 });

			// The newest full viewer's size wins, and Fill goes back to the other's once it leaves.
			const phone = await watch(port, tabId, "full");
			phone.send({ _tag: "viewerSize", width: 382, height: 456 });
			await phone.settled();
			const whilePhone = await innerWidth();
			const handedFrom = a.received.length;
			await phone.close();
			await a.seen(
				(message): message is Extract<BrowserStreamDown, { _tag: "frame" }> =>
					message._tag === "frame" && message.width === 390,
				handedFrom,
			);
			report["fillHandBack"] = { whilePhone, afterPhone: await innerWidth() };
			expect(whilePhone).toBe(382);

			// A refused top-level navigation names the host and the reason.
			const beforeRefused = a.received.length;
			await navigate("http://169.254.169.254/latest/meta-data/");
			const refusedNavigation = await a.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" && message.refused !== undefined,
				beforeRefused,
			);
			report["refusedNavigation"] = refusedNavigation;
			expect(refusedNavigation.refused).toMatchObject({
				host: "169.254.169.254",
				port: 80,
			});
			expect(refusedNavigation.refused?.reason).not.toBe("");
			expect(refusedNavigation.url).toBe(
				"http://169.254.169.254/latest/meta-data/",
			);

			// Thumbnails alone get the small cast; nobody watching stops it.
			await a.close();
			await dark.close();
			const thumbnail = await watch(port, tabId, "thumbnail");
			await screencastWhere((calls) =>
				JSON.stringify(calls.at(-1)?.params ?? null).includes('"maxWidth":480'),
			);
			await thumbnail.close();
			await screencastWhere(
				(calls) => calls.at(-1)?.method === "Page.stopScreencast",
			);
			report["screencast"] = screencastCalls;

			// With a PIN set, the stream needs the cookie and your own origin.
			await user.rpcCall((rpc) => rpc.SetPin({ pin: "4321" }));
			const signIn = await fetch(`http://127.0.0.1:${port}/auth`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pin: "4321" }),
			});
			const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
			const path = `${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=full&format=${BROWSER_STREAM_FORMAT}`;
			const own = `http://127.0.0.1:${port}`;
			const upgrades = {
				noCookie: await upgrade(port, path, { Origin: own }),
				foreignOrigin: await upgrade(port, path, {
					Cookie: cookie,
					Origin: "http://localhost:5173",
				}),
				signedIn: await upgrade(port, path, { Cookie: cookie, Origin: own }),
			};
			report["pin"] = { signIn: signIn.status, upgrades };
			expect(cookie).toMatch(/^relay_session=/);
			expect(upgrades.noCookie).not.toBe(101);
			expect(upgrades.foreignOrigin).not.toBe(101);
			expect(upgrades.signedIn).toBe(101);
		} finally {
			await project.stop();
		}
	}, 120_000);

	// test-waits-allow timeout-override: frames stream throughout, and the page crashes at the end.
	it("answers every copy, holds modifiers pressed before focus and reports a crash", async () => {
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const tabId = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId,
						target: { _tag: "url", url: "about:blank" },
					}),
				)
				.then((opened) => opened.tabId);
			const page: Page = await project.run(
				BrowserTabs.use((tabs) => tabs.page(tabId)),
			);
			await listWhere(user, (tabs) =>
				tabs.some((tab) => tab.tabId === tabId && !tab.loading),
			);
			await page.setContent(FIXTURE);
			const viewer = await watch(project.port, tabId, "full");
			await viewer.seen(is("frame"));
			const none = { alt: false, ctrl: false, meta: false, shift: false };

			// Control went down before the viewer had focus, so only the flags carry it.
			await page.evaluate(() => {
				const seen: string[] = [];
				(window as unknown as { keys: string[] }).keys = seen;
				window.addEventListener("keydown", (event) =>
					seen.push(`${event.key}:${event.ctrlKey}`),
				);
			});
			for (const [key, ctrl] of [
				["a", true],
				["b", false],
			] as const)
				for (const kind of ["down", "up"] as const)
					viewer.send({
						_tag: "key",
						kind,
						key,
						code: `Key${key.toUpperCase()}`,
						modifiers: { ...none, ctrl },
					});
			await viewer.settled();
			const keys = await page.evaluate(
				() => (window as unknown as { keys: string[] }).keys,
			);
			report["heldModifiers"] = keys;
			expect(keys.filter((key) => !key.startsWith("Control"))).toEqual([
				"a:true",
				"b:false",
			]);

			// Copies sent while the viewer's socket is backed up each get their own
			// answer once it drains; the other viewer's frames time the stall.
			const COPIES = 5;
			const copier = await watch(project.port, tabId, "full");
			await copier.seen(is("frame"));
			const framesAfter = async (count: number) => {
				const from = viewer.received.length;
				await viewer.seen(
					(message): message is BrowserStreamDown =>
						message._tag === "frame" && viewer.frames(from).length >= count,
					from,
				);
			};
			copier.ws.pause();
			await framesAfter(45);
			const beforeCopies = copier.received.length;
			for (let copy = 0; copy < COPIES; copy++) copier.send({ _tag: "copy" });
			await framesAfter(10);
			copier.ws.resume();
			const answered = () =>
				copier.received
					.slice(beforeCopies)
					.filter(({ message }) => message._tag === "copied").length;
			await copier.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "copied" && answered() === COPIES,
				beforeCopies,
			);
			report["rapidCopies"] = { sent: COPIES, answered: answered() };
			await copier.close();

			// A page that crashes says so on its navigation state and in the tab list.
			const beforeCrash = viewer.received.length;
			const cdp = await page.context().newCDPSession(page);
			void cdp.send("Page.crash").catch(() => {});
			const crashed = await viewer.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" && message.crashed === true,
				beforeCrash,
			);
			const listed = await listWhere(user, (tabs) =>
				tabs.some((tab) => tab.tabId === tabId && tab.crashed),
			);
			report["pageCrash"] = { crashed, listed: listed.length };
			expect(crashed.loading).toBe(false);
			await viewer.close();

			// So does every tab of a Page Browser that dies.
			const survivor = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId,
						target: { _tag: "url", url: "about:blank" },
					}),
				)
				.then((opened) => opened.tabId);
			const survivorPage: Page = await project.run(
				BrowserTabs.use((tabs) => tabs.page(survivor)),
			);
			const orphan = await watch(project.port, survivor, "full");
			await orphan.seen(is("navigation"));
			const beforeDeath = orphan.received.length;
			await survivorPage.context().browser()?.close();
			const died = await orphan.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" && message.crashed === true,
				beforeDeath,
			);
			report["browserCrash"] = died;
			await orphan.close();
		} finally {
			await project.stop();
		}
	}, 60_000);

	// test-waits-allow timeout-override: the cast steps down and back up on the daemon's one-second tick.
	it("steps the cast's quality down while even its best viewer falls behind, and back up once it keeps up", async () => {
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const tabId = await user
				.rpcCall((rpc) =>
					rpc.OpenBrowserTab({
						sessionId: user.getActiveSessionId() ?? "",
						target: { _tag: "url", url: "about:blank" },
					}),
				)
				.then((opened) => opened.tabId);
			const page: Page = await project.run(
				BrowserTabs.use((tabs) => tabs.page(tabId)),
			);
			await recordScreencasts(page);
			await listWhere(user, (tabs) =>
				tabs.some((tab) => tab.tabId === tabId && !tab.loading),
			);
			await page.setContent(FIXTURE);
			const from = screencastCalls.length;
			const qualities = () =>
				screencastCalls
					.slice(from)
					.filter(({ method }) => method === "Page.startScreencast")
					.map(({ params }) => (params as { quality: number }).quality);

			// The only viewer stops reading while the page animates, so the cast coarsens.
			const slow = await watch(project.port, tabId, "full");
			await slow.seen(is("frame"));
			slow.ws.pause();
			await screencastWhere(() => qualities().some((quality) => quality < 80));

			// It reads again while the page still animates, so the cast sharpens back.
			slow.ws.resume();
			await screencastWhere(() => qualities().at(-1) === 80);
			report["adaptiveQuality"] = qualities();
			expect(qualities()[0]).toBe(80);
			expect(Math.min(...qualities())).toBeLessThan(80);
			await slow.close();
		} finally {
			await project.stop();
		}
	}, 60_000);

	it("never reaps a tab while a full viewer watches it", async () => {
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
			browserTabIdleCloseMs: IDLE_CLOSE_MS,
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const open = () =>
				user
					.rpcCall((rpc) =>
						rpc.OpenBrowserTab({
							sessionId,
							target: { _tag: "url", url: "about:blank" },
						}),
					)
					.then((opened) => opened.tabId);
			const watchedTab = await open();
			const viewer = await watch(project.port, watchedTab, "full");
			const openedAt = Date.now();
			const unwatched = await open();
			// The unwatched tab going proves a full idle time passed.
			const remaining = await listWhere(
				user,
				(tabs) => !tabs.some((tab) => tab.tabId === unwatched),
			);
			report["idle"] = {
				idleCloseMs: IDLE_CLOSE_MS,
				unwatchedReapedAfterMs: Date.now() - openedAt,
				remaining: remaining.map((tab) => tab.tabId),
				watched: watchedTab,
			};
			expect(remaining.map((tab) => tab.tabId)).toEqual([watchedTab]);
			await viewer.close();
		} finally {
			await project.stop();
		}
	});
});
