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
//   of BROWSER_STREAM_STALE;
// - the scroll map names the wrong region or bands for a page, an inner panel,
//   a fixed header and footer or a stuck header, counts a hidden, see-through,
//   full-screen, contained or unstuck element as a band, or the page can see
//   it or the frames' reads (events, mutations, its own geometry getters);
// - a frame doesn't say how far its region scrolls, or a panel's frames don't
//   carry the panel's scroll once your wheel moves it;
// - a phone that decodes H.264 gets moving frames as JPEG, video ffmpeg can't
//   decode, scroll tags out of order, a first unit or a new epoch's first unit
//   that isn't a keyframe, or video once the page settles (conduit-test-gyl9e.4);
// - a phone that asks for a keyframe gets the running video's next unit as a
//   delta it can't decode (conduit-test-gyl9e.5);
// - with no ffmpeg on PATH, a phone gets no frames, or stats don't say why.
// Writes test-results/6zn97-7-tab-stream/report.json and captured frames.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Option, Schema, Stream } from "effect";
import type { CDPSession, Page } from "playwright-core";
import sharp from "sharp";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
} from "vitest";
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
	decodeBrowserPicture,
} from "../../../src/lib/contracts/browser.js";
import { BROWSER_STREAM_MAX_BUFFERED_BYTES } from "../../../src/lib/contracts/page-constants.js";
import { OVERSCAN_MAX_HEIGHT } from "../../../src/lib/domain/daemon/Layers/browser-tab-page.js";
import { videoUnavailable } from "../../../src/lib/domain/daemon/Layers/browser-tab-video.js";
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
const servers: ReturnType<typeof spawn>[] = [];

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

// Counts, from load on, what the page could see of the scroll map's reads: the
// events and mutations they might cause and its own geometry getters. The
// fields watcher reads visualViewport in the page itself, so that goes uncounted.
const COUNT_READS = `const counts = { events: 0, mutations: 0, reads: 0 };
globalThis.counts = counts;
for (const type of ["scroll", "resize", "wheel"]) addEventListener(type, () => { counts.events += 1; }, true);
for (const type of ["scroll", "resize"]) visualViewport.addEventListener(type, () => { counts.events += 1; });
addEventListener("load", () => new MutationObserver((records) => { counts.mutations += records.length; })
	.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }));
for (const name of ["scrollTop", "scrollLeft", "scrollHeight", "clientHeight", "clientWidth", "clientTop", "clientLeft"]) {
	const { get } = Object.getOwnPropertyDescriptor(Element.prototype, name);
	Object.defineProperty(Element.prototype, name, { get() { counts.reads += 1; return get.call(this); } });
}
for (const [target, name] of [[Element.prototype, "getBoundingClientRect"], [globalThis, "getComputedStyle"]]) {
	const read = target[name];
	target[name] = function (...args) { counts.reads += 1; return read.apply(this, args); };
}`;

// Scroll map pages: a spinner keeps frames coming, so each frame's read runs.
const scrollPage = (
	style: string,
	body: string,
) => `<!doctype html><title>Scroll map</title>
<style>html{scrollbar-width:none}body{margin:0}.spin{display:block;width:20px;height:20px;background:#08f;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}.tall{height:3000px}${style}</style>
<script>${COUNT_READS}</script>${body}`;

// Overscan pages: rows each their own colour, so an overscan's rows can be
// named, written while the page parses so no mutation is counted, and a count
// of every resize the page sees.
const ROW_HEIGHT = 40;
const rowColour = (row: number) => [
	(row * 67) % 256,
	(row * 131) % 256,
	(row * 199) % 256,
];
const rows = (count: number) => `<script>globalThis.resizes = 0;
addEventListener("resize", () => { resizes += 1; }, true);
visualViewport.addEventListener("resize", () => { resizes += 1; });
for (let row = 0; row < ${count}; row++)
	document.write('<div style="height:${ROW_HEIGHT}px;background:rgb(' + [row * 67 % 256, row * 131 % 256, row * 199 % 256] + ')"></div>');
</script>`;

const SCROLL_PAGES: Record<string, string> = {
	"/rows": scrollPage("", rows(100)),
	"/rows-panel": scrollPage(
		"html,body{height:100%;overflow:hidden}main{position:absolute;inset:0;overflow-y:auto;scrollbar-width:none}",
		`<main>${rows(100)}</main>`,
	),
	"/huge": scrollPage("", rows((OVERSCAN_MAX_HEIGHT + 10_000) / ROW_HEIGHT)),
	"/page": scrollPage("", `<div class="tall"><i class="spin"></i></div>`),
	// A header and footer pinned over the page. Hidden, see-through, full-screen
	// and contained fixed elements are no bands.
	"/fixed": scrollPage(
		`.fixed{position:fixed;left:0;width:100%}header{top:0;height:50px;background:#f0f}footer{bottom:0;height:40px;background:#0f0}
.hidden{top:100px;height:30px;visibility:hidden}.clear{top:200px;height:30px;opacity:0}.gone{top:300px;height:30px;display:none}
.overlay{inset:0;height:100%;pointer-events:none;background:rgb(0 0 0/.05)}.inside{top:10px;left:10px;width:20px;height:20px}`,
		`<header class="fixed"><b class="fixed inside"></b></header><div class="fixed hidden"></div><div class="fixed clear"></div>
<div class="fixed gone"></div><div class="fixed overlay"></div><div class="tall"><i class="spin"></i></div><footer class="fixed"></footer>`,
	),
	// A header stuck at the top, and a sticky element further down that isn't stuck yet.
	"/sticky": scrollPage(
		`.sticky{position:sticky;top:0;height:60px;background:#ff0}`,
		`<div class="sticky"></div><i class="spin"></i><div class="tall"><div style="height:1000px"></div><div class="sticky"></div></div>`,
	),
	// The page can't scroll; an inner panel under a fixed header does, with a
	// heading stuck to its top. A smaller panel inside it, and its own stuck
	// heading, are neither the region nor a band.
	"/panel": scrollPage(
		`html,body{height:100%;overflow:hidden}header{position:fixed;top:0;left:0;right:0;height:56px;background:#f0f}
main{position:absolute;top:56px;bottom:0;left:0;right:0;overflow-y:auto;scrollbar-width:none}
h2{position:sticky;top:0;height:30px;margin:0;background:#0ff}.row{height:50px}
aside{height:50px;width:100px;overflow-y:auto}aside h3{position:sticky;top:0;height:10px;margin:0}`,
		`<header></header><main><h2></h2><div class="row"><i class="spin"></i></div>
<div class="row"><aside><h3></h3><div style="height:200px"></div></aside></div>
${'<div class="row"></div>'.repeat(58)}</main>`,
	),
};

// The session's Server: the fixture, a second page to navigate to and the scroll map pages.
const SERVER = `require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	res.end(req.url === "/two" ? "<title>Second</title>second" : JSON.parse(process.env.PAGES)[req.url] ?? process.env.FIXTURE);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;

/** Starts the fixture inside `sessionId`; resolves to its port once it listens. */
const startServer = async (sessionId: string) => {
	const server = spawn(process.execPath, ["-e", SERVER], {
		env: {
			...process.env,
			FIXTURE,
			PAGES: JSON.stringify(SCROLL_PAGES),
			CONDUIT_SESSION_ID: sessionId,
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
	servers.push(server);
	const [line] = (await once(
		createInterface({ input: server.stdout ?? process.stdin }),
		"line",
	)) as [string];
	return Number(line);
};

// Video needs ffmpeg with libx264; without it the video test says why it skipped.
const noVideo = await videoUnavailable();

// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
beforeAll(async () => {
	executable = await installPageBrowser();
}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);

afterAll(() => {
	for (const server of servers)
		if (server.exitCode === null) server.kill("SIGKILL");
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
/** Refuses the next screencast start, as Chromium does while a page is still swapping in. */
let refuseNextStart = false;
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
		if (method === "Page.startScreencast" && refuseNextStart) {
			refuseNextStart = false;
			return Promise.reject(new Error("Not attached to an active page"));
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

/** A viewer of one tab over the stream socket, on a link that carries `bytesPerMs`. */
const watch = async (
	port: number,
	tabId: BrowserTabId,
	viewer: BrowserViewerKind,
	bytesPerMs = Number.POSITIVE_INFINITY,
) => {
	const ws = new WebSocket(
		`ws://127.0.0.1:${port}${BROWSER_STREAM_PATH}?tabId=${tabId}&viewer=${viewer}&format=${BROWSER_STREAM_FORMAT}`,
	);
	const received: Received[] = [];
	const waiters = new Set<() => void>();
	let crossedAt = 0;
	ws.on("message", (data: Buffer, isBinary: boolean) => {
		const message = isBinary
			? Option.getOrThrow(decodeBrowserPicture(new Uint8Array(data)))
			: decodeDown(data.toString());
		received.push({ message, bytes: data.length, at: Date.now() });
		// Like the app, it acks each frame and probe as it arrives, which times the link.
		if (message._tag === "frame" || message._tag === "probe") {
			const ack = JSON.stringify({ _tag: "ack", seq: message.seq });
			crossedAt =
				Math.max(crossedAt, Date.now()) +
				(message._tag === "frame" ? data.length / bytesPerMs : 0);
			if (crossedAt <= Date.now()) ws.send(ack);
			// test-waits-allow real-wait: a slow link's ack comes once the frame's bytes have crossed.
			else setTimeout(() => ws.send(ack), crossedAt - Date.now());
		}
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

type Frame = Extract<BrowserStreamDown, { _tag: "frame" }>;

/**
 * Your finger scrolling at `at`: a wheel every 40ms, as a phone sends them
 * while it drags. Then the small moving frames that brings, and the sharp
 * still after.
 */
const fingerScroll = async (
	viewer: Awaited<ReturnType<typeof watch>>,
	at: { readonly x: number; readonly y: number },
	steps: number,
	deltaY: number,
) => {
	const from = viewer.received.length;
	const none = { alt: false, ctrl: false, meta: false, shift: false };
	for (let step = 0; step < steps; step++) {
		viewer.send({ _tag: "wheel", ...at, deltaX: 0, deltaY, modifiers: none });
		// test-waits-allow real-wait: a finger's wheels come over time, and the page moves from when each arrives.
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	const moving = await viewer.seen(
		(message): message is Frame =>
			message._tag === "frame" && message.tier === "moving",
		from,
	);
	const still = await viewer.seen(
		(message): message is Frame =>
			message._tag === "frame" &&
			message.tier === "sharp" &&
			message.seq > moving.seq,
		from,
	);
	return { from, moving, still };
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
			const backFrom = a.received.length;
			await page.evaluate(() => {
				scrollTo(0, 0);
				document.body.style.height = "";
			});
			await a.seen(
				(message): message is Frame =>
					message._tag === "frame" && message.scrollY === 0,
				backFrom,
			);
			report["scrolled"] = { scrollY: scrolled.scrollY, seq: scrolled.seq };

			// Your scroll of an inner panel moves the page though its frames keep the page's scroll: small
			// frames, then a sharp still. The noise behind it repaints nonstop, which alone moves nothing.
			// The panel is slow to take each wheel, as a busy page is, and the page still moves from your
			// first wheels rather than from when the page gets round to them.
			const panel = await page.evaluate(() => {
				const element = document.createElement("div");
				element.id = "panel";
				element.style.cssText = "height:200px;overflow:auto;background:#fff";
				element.innerHTML = Array.from(
					{ length: 80 },
					(_, row) => `<p>row ${row}</p>`,
				).join("");
				element.addEventListener(
					"wheel",
					() => {
						const until = performance.now() + 150;
						while (performance.now() < until) {
							// Busy: the wheel lands only once this returns.
						}
					},
					{ passive: false },
				);
				document.body.append(element);
				const rect = element.getBoundingClientRect();
				return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
			});
			const { moving, still } = await fingerScroll(a, panel, 20, 40);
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
			// Few frames, for a slow machine: about 12 seconds paused reaches the cap and
			// the daemon hangs up on it.
			const b = await watch(port, tabId, "full");
			await b.seen(is("frame"));
			b.ws.pause();
			const pausedAt = a.received.length;
			const bBeforePause = b.received.length;
			await a.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "frame" && a.frames(pausedAt).length >= 15,
				pausedAt,
			);
			const whilePaused = a.frames(pausedAt);
			const gaps = whilePaused
				.slice(1)
				.map((frame, index) => frame.at - (whilePaused[index]?.at ?? 0))
				.sort((one, other) => one - other);
			// A busy machine can hold any one frame up; waiting on the slow viewer would hold them all.
			const usualGap = gaps[Math.floor(gaps.length / 2)];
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
				fastViewerUsualGapMs: usualGap,
				slowViewerFramesWhilePaused: resumedAt - bBeforePause,
				slowViewerBacklogBytes: backlog,
				mostQueuedBytesForOneSocket: mostQueuedBytes,
				capBytes: BROWSER_STREAM_MAX_BUFFERED_BYTES,
			};
			expect(usualGap).toBeLessThan(1_000);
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
			// Its first cast is refused, so the tab must ask again.
			refuseNextStart = true;
			const fast = await watch(port, second, "full");
			const stalled = await watch(port, second, "full");
			await stalled.seen(is("frame"));
			stalled.ws.pause();
			const stalledFrom = fast.received.length;
			await fast.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "frame" && fast.frames(stalledFrom).length >= 15,
				stalledFrom,
			);
			// A hung page answers nothing, and backs input up past the inbox. Every copy is
			// still answered: the one the page holds, the one behind it, and the one dropped.
			const hung = await run(BrowserTabs.use((tabs) => tabs.page(second)));
			await hung.evaluate(() => {
				setTimeout(() => {
					for (;;);
				});
			});
			const hungFrom = fast.received.length;
			fast.send({ _tag: "copy" });
			fast.send({ _tag: "copy" });
			for (let x = 0; x < 600; x++)
				fast.send({
					_tag: "pointer",
					kind: "move",
					x,
					y: 1,
					button: "none",
					clickCount: 0,
					modifiers: { alt: false, ctrl: false, meta: false, shift: false },
				});
			fast.send({ _tag: "copy" });
			const copiedWhileHung = () =>
				fast.received
					.slice(hungFrom)
					.map(({ message }) => message)
					.filter((message) => message._tag === "copied");
			await fast.seen(
				(message): message is BrowserStreamDown =>
					message._tag === "copied" && copiedWhileHung().length === 3,
				hungFrom,
			);
			expect(copiedWhileHung().map(({ text }) => text)).toEqual(["", "", ""]);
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
			const pixelsOf = (frame: Frame) => {
				const jpeg = Buffer.from(frame.data);
				// The first baseline or progressive start-of-frame marker holds the pixel size.
				const sof = jpeg.findIndex(
					(byte, at) =>
						byte === 0xff && (jpeg[at + 1] === 0xc0 || jpeg[at + 1] === 0xc2),
				);
				return {
					width: jpeg.readUInt16BE(sof + 7),
					height: jpeg.readUInt16BE(sof + 5),
				};
			};
			// A frame caught mid-resize can hold the old shape at the new width; the resize's own follows it.
			const sized = await a.seen(
				(message): message is Frame =>
					message._tag === "frame" &&
					message.width === 390 &&
					pixelsOf(message).height === 1400,
				sizedFrom,
			);
			const pixels = pixelsOf(sized);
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
			// It leaves a page that repaints nonstop while the daemon, which shares
			// this process, is busy: the page's frames then hold up the news that the
			// load began until after the proxy refused it.
			const beforeNoise = a.received.length;
			await navigate(`http://localhost:${serverPort}/`);
			await a.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" &&
					message.url === `http://localhost:${serverPort}/` &&
					!message.loading,
				beforeNoise,
			);
			const busy = setInterval(() => {
				const until = performance.now() + 40;
				while (performance.now() < until);
			}, 0);
			onTestFinished(() => clearInterval(busy));
			// Not before the page's frames have piled up behind the busy daemon.
			const busyFrom = a.received.length;
			await a.seen(
				(message): message is Frame =>
					message._tag === "frame" && a.frames(busyFrom).length >= 5,
				busyFrom,
			);
			const beforeRefused = a.received.length;
			await navigate("http://169.254.169.254/latest/meta-data/");
			const refusedNavigation = await a.seen(
				(
					message,
				): message is Extract<BrowserStreamDown, { _tag: "navigation" }> =>
					message._tag === "navigation" && message.refused !== undefined,
				beforeRefused,
			);
			clearInterval(busy);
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
			// Page.crash dumps core: systemd-coredump copies 32 GiB before Chromium hears of it.
			const cdp = await page.context().browser()?.newBrowserCDPSession();
			const processes = await cdp?.send("SystemInfo.getProcessInfo");
			for (const { type, id } of processes?.processInfo ?? [])
				if (type === "renderer") process.kill(id, "SIGKILL");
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

	// test-waits-allow timeout-override: four real page loads, each read once it settles, then a wheel that settles sharp.
	it("maps where each page scrolls, unseen by it, and frames carry the region's scroll and end", async () => {
		process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
		process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		}).finally(() => {
			delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
			delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
		});
		try {
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const serverPort = await startServer(sessionId);
			await project.run(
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
			const page: Page = await project.run(
				BrowserTabs.use((tabs) => tabs.page(tabId)),
			);
			const viewer = await watch(project.port, tabId, "full");
			const { width, height } = await viewer.seen(is("frame"));
			const byTop = (bands: readonly { readonly y: number }[]) =>
				[...bands].sort((a, b) => a.y - b.y);

			/** Loads a scroll map page; its settled map, a frame of that map, and what the page saw. */
			const load = async (path: string) => {
				const from = viewer.received.length;
				await page.goto(`http://localhost:${serverPort}${path}`);
				// Frames after the load carry the new document's epoch; a map of the
				// page before can still land after `from`, and is older.
				const loaded = await viewer.seen(is("frame"), viewer.received.length);
				const map = await viewer.seen(
					(
						message,
					): message is Extract<BrowserStreamDown, { _tag: "scrollMap" }> =>
						message._tag === "scrollMap" && message.epoch >= loaded.epoch,
					from,
				);
				// A frame carries the end its region's last read found: none until a
				// new region's first read lands, and one that can predate layout
				// while loading, so judge the fifth frame to carry one.
				const after = viewer.received.length;
				const ended = () =>
					viewer
						.frames(after)
						.map(({ message }) => message)
						.filter(
							(message): message is Frame =>
								message._tag === "frame" && message.maxScrollY !== undefined,
						);
				await viewer.seen(
					(message): message is Frame =>
						message._tag === "frame" && ended().length >= 5,
					after,
				);
				const framed = ended()[4];
				expect(framed?.epoch).toBe(map.epoch);
				const seen = await page.evaluate(() => ({
					...(globalThis as unknown as { counts: object }).counts,
					region: "__conduitRegion" in globalThis,
				}));
				const result = {
					map: { ...map, bands: byTop(map.bands) },
					maxScrollY: framed?.maxScrollY,
					seen,
				};
				report["scrollMap"] = {
					...(report["scrollMap"] as object | undefined),
					[path]: result,
				};
				return result;
			};
			const unseen = { events: 0, mutations: 0, reads: 0, region: false };
			const whole = { x: 0, y: 0, width, height };

			const plain = await load("/page");
			expect(plain).toEqual({
				map: { ...plain.map, scroller: "page", region: whole, bands: [] },
				maxScrollY: 3000 - height,
				seen: unseen,
			});

			const fixed = await load("/fixed");
			expect(fixed).toEqual({
				map: {
					...fixed.map,
					scroller: "page",
					region: whole,
					bands: [
						{ x: 0, y: 0, width, height: 50 },
						{ x: 0, y: height - 40, width, height: 40 },
					],
				},
				maxScrollY: 3000 - height,
				seen: unseen,
			});

			const sticky = await load("/sticky");
			expect(sticky).toEqual({
				map: {
					...sticky.map,
					scroller: "page",
					region: whole,
					bands: [{ x: 0, y: 0, width, height: 60 }],
				},
				maxScrollY: 60 + 20 + 3000 - height,
				seen: unseen,
			});

			const panel = await load("/panel");
			const panelHeight = height - 56;
			expect(panel).toEqual({
				map: {
					...panel.map,
					scroller: "panel",
					region: { x: 0, y: 56, width, height: panelHeight },
					bands: [{ x: 0, y: 56, width, height: 30 }],
				},
				maxScrollY: 30 + 60 * 50 - panelHeight,
				seen: unseen,
			});
			// The counters catch a read in the page, so their zeros mean something.
			const control = await page.evaluate(() => {
				void document.querySelector("main")?.scrollTop;
				return (globalThis as unknown as { counts: { reads: number } }).counts
					.reads;
			});
			expect(control).toBe(1);

			// Your wheel scrolls the panel, and its frames say so as it moves and once it settles.
			const entry = (
				await listWhere(user, (tabs) => tabs.some((tab) => tab.tabId === tabId))
			).find((tab) => tab.tabId === tabId);
			await user.rpcCall((rpc) =>
				rpc.SetBrowserDriver({
					tabId,
					driver: "user",
					epoch: entry?.driverEpoch ?? 0,
				}),
			);
			await listWhere(user, (tabs) =>
				tabs.some((tab) => tab.tabId === tabId && tab.driver === "user"),
			);
			const { from: wheelFrom } = await fingerScroll(
				viewer,
				{ x: width / 2, y: 56 + panelHeight / 2 },
				12,
				40,
			);
			const scrollTop = await page.evaluate(
				() => document.querySelector("main")?.scrollTop ?? 0,
			);
			const settled = await viewer.seen(
				(message): message is Frame =>
					message._tag === "frame" && message.scrollY === scrollTop,
				wheelFrom,
			);
			const movingScrolls = viewer
				.frames(wheelFrom)
				.map(({ message }) => message)
				.filter(
					(message): message is Frame =>
						message._tag === "frame" && message.tier === "moving",
				)
				.map((message) => message.scrollY);
			report["scrollMapWheel"] = {
				scrollTop,
				settled: { seq: settled.seq, epoch: settled.epoch },
				movingScrolls,
			};
			expect(scrollTop).toBeGreaterThan(0);
			expect(settled.epoch).toBe(panel.map.epoch);
			expect(Math.max(...movingScrolls)).toBeGreaterThan(0);
			await viewer.close();
		} finally {
			await project.stop();
		}
	}, 60_000);

	// test-waits-allow timeout-override: three real page loads, each settled once loaded and again after a wheel.
	it("sends a screen either side of where your scroll settles, unseen by the page, and none for a page too tall", async () => {
		process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
		process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
		const project = await createDaemonProject("chat-simple", {
			pageBrowserPath: executable,
		}).finally(() => {
			delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
			delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
		});
		try {
			// Every read here must land: on a loaded machine one can take over 150ms.
			process.env["CONDUIT_TEST_OVERSCAN_SLOW_MS"] = "10000";
			const user = await project.connectWsClient();
			await user.waitForInitialState();
			const sessionId = user.getActiveSessionId() ?? "";
			const serverPort = await startServer(sessionId);
			await project.run(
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
			const page: Page = await project.run(
				BrowserTabs.use((tabs) => tabs.page(tabId)),
			);
			const viewer = await watch(project.port, tabId, "full");
			await viewer.seen(is("frame"));
			// Only a viewer you drive gets an overscan.
			const entry = (
				await listWhere(user, (tabs) => tabs.some((tab) => tab.tabId === tabId))
			).find((tab) => tab.tabId === tabId);
			await user.rpcCall((rpc) =>
				rpc.SetBrowserDriver({
					tabId,
					driver: "user",
					epoch: entry?.driverEpoch ?? 0,
				}),
			);
			await listWhere(user, (tabs) =>
				tabs.some((tab) => tab.tabId === tabId && tab.driver === "user"),
			);
			type Overscan = Extract<BrowserStreamDown, { _tag: "overscan" }>;
			const none = { alt: false, ctrl: false, meta: false, shift: false };

			/** Loads `path`, and wheels its region down once it settles; its map, and where the wheel began. */
			const wheelDown = async (
				path: string,
				settled: (map: { epoch: number }, from: number) => Promise<unknown>,
			) => {
				const from = viewer.received.length;
				await page.goto(`http://localhost:${serverPort}${path}`);
				const loaded = await viewer.seen(is("frame"), viewer.received.length);
				const map = await viewer.seen(
					(
						message,
					): message is Extract<BrowserStreamDown, { _tag: "scrollMap" }> =>
						message._tag === "scrollMap" && message.epoch >= loaded.epoch,
					from,
				);
				await settled(map, from);
				const wheelFrom = viewer.received.length;
				const centre = {
					x: map.region.x + map.region.width / 2,
					y: map.region.y + map.region.height / 2,
				};
				for (let step = 0; step < 4; step++) {
					viewer.send({
						_tag: "wheel",
						...centre,
						deltaX: 0,
						deltaY: 400,
						modifiers: none,
					});
					viewer.send({
						_tag: "pointer",
						kind: "move",
						...centre,
						button: "none",
						clickCount: 0,
						modifiers: none,
					});
				}
				const moving = await viewer.seen(
					(message): message is Frame =>
						message._tag === "frame" && message.tier === "moving",
					wheelFrom,
				);
				await viewer.seen(
					(message): message is Frame =>
						message._tag === "frame" &&
						message.tier === "sharp" &&
						message.seq > moving.seq,
					wheelFrom,
				);
				return { map, from, wheelFrom };
			};
			const overscanAt = (epoch: number, from: number, moved: boolean) =>
				viewer.seen(
					(message): message is Overscan =>
						message._tag === "overscan" &&
						message.epoch === epoch &&
						message.top > 0 === moved,
					from,
				);

			/** Where `path` settles after the wheel, its overscan, and what the page saw. */
			const settleIn = async (path: string, region: string) => {
				// The load settles first, so its overscan is in before the wheel's.
				const { map, wheelFrom } = await wheelDown(path, (loaded, from) =>
					overscanAt(loaded.epoch, from, false),
				);
				const overscan = await overscanAt(map.epoch, wheelFrom, true);
				// What the page saw first: reading the panel's scroll below is a read of its own.
				const seen = await page.evaluate(() => {
					const { counts, resizes } = globalThis as unknown as {
						counts: { mutations: number; reads: number };
						resizes: number;
					};
					return { resizes, mutations: counts.mutations, reads: counts.reads };
				});
				const at = await page.evaluate((selector) => {
					const scroller =
						document.querySelector(selector) ?? document.documentElement;
					return {
						scrollTop: scroller.scrollTop,
						height: scroller.clientHeight,
					};
				}, region);
				// Each whole row's middle shows its own colour, not a neighbour's.
				const { data, info } = await sharp(overscan.data)
					.raw()
					.toBuffer({ resolveWithObject: true });
				const scale = info.height / overscan.height;
				const misplaced: { row: number; pixel: number[] }[] = [];
				for (
					let row = Math.ceil(overscan.top / ROW_HEIGHT);
					(row + 1) * ROW_HEIGHT <= overscan.top + overscan.height;
					row++
				) {
					const y = Math.round(
						((row + 0.5) * ROW_HEIGHT - overscan.top) * scale,
					);
					const offset =
						(y * info.width + Math.floor(info.width / 2)) * info.channels;
					const pixel = [...data.subarray(offset, offset + 3)];
					const off = (colour: number[]) =>
						Math.hypot(...pixel.map((value, at) => value - (colour[at] ?? 0)));
					const own = off(rowColour(row));
					if (
						own > 40 ||
						off(rowColour(row - 1)) < own ||
						off(rowColour(row + 1)) < own
					)
						misplaced.push({ row, pixel });
				}
				mkdirSync(REPORTS, { recursive: true });
				writeFileSync(
					join(REPORTS, `overscan${path.replaceAll("/", "-")}.jpg`),
					overscan.data,
				);
				const { data: _bytes, ...header } = overscan;
				return {
					map,
					overscan: header,
					bytes: overscan.data.length,
					picture: { width: info.width, height: info.height },
					at,
					seen,
					misplaced,
				};
			};
			const onPage = await settleIn("/rows", "html");
			const inPanel = await settleIn("/rows-panel", "main");
			const huge = await wheelDown("/huge", () => Promise.resolve());
			// test-waits-allow real-wait: a skipped overscan sends nothing to wait on; the daemon gives up a read within 2s.
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			const hugeOverscans = viewer.received
				.slice(huge.from)
				.filter(
					({ message }) =>
						message._tag === "overscan" && message.epoch === huge.map.epoch,
				).length;
			report["overscan"] = { page: onPage, panel: inPanel, hugeOverscans };
			for (const { overscan, at, seen, misplaced, map } of [onPage, inPanel]) {
				expect(overscan.epoch).toBe(map.epoch);
				expect(at.scrollTop).toBeGreaterThan(at.height);
				expect(
					Math.abs(overscan.top - (at.scrollTop - at.height)),
				).toBeLessThanOrEqual(1);
				expect(Math.abs(overscan.height - 3 * at.height)).toBeLessThanOrEqual(
					1,
				);
				expect(misplaced).toEqual([]);
				expect(seen).toEqual({ resizes: 0, mutations: 0, reads: 0 });
			}
			expect(inPanel.map.scroller).toBe("panel");
			expect(hugeOverscans).toBe(0);
			await viewer.close();
		} finally {
			delete process.env["CONDUIT_TEST_OVERSCAN_SLOW_MS"];
			await project.stop();
		}
	}, 60_000);

	// test-waits-allow timeout-override: two real page loads, each scrolled by a finger until it settles.
	it.skipIf(noVideo !== undefined)(
		`sends a phone that decodes H.264 its moving frames as video and its stills as JPEG${noVideo === undefined ? "" : ` (skipped: ${noVideo})`}`,
		async () => {
			process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"] = "1000";
			process.env["CONDUIT_PORT_WATCH_HOLD_MS"] = "0";
			const project = await createDaemonProject("chat-simple", {
				pageBrowserPath: executable,
			}).finally(() => {
				delete process.env["CONDUIT_PORT_WATCH_INTERVAL_MS"];
				delete process.env["CONDUIT_PORT_WATCH_HOLD_MS"];
			});
			const path = process.env["PATH"];
			try {
				const user = await project.connectWsClient();
				await user.waitForInitialState();
				const sessionId = user.getActiveSessionId() ?? "";
				const serverPort = await startServer(sessionId);
				await project.run(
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
				const page: Page = await project.run(
					BrowserTabs.use((tabs) => tabs.page(tabId)),
				);
				const entry = (
					await listWhere(user, (tabs) =>
						tabs.some((tab) => tab.tabId === tabId),
					)
				).find((tab) => tab.tabId === tabId);
				await user.rpcCall((rpc) =>
					rpc.SetBrowserDriver({
						tabId,
						driver: "user",
						epoch: entry?.driverEpoch ?? 0,
					}),
				);
				// The rows page's moving JPEGs (11kB) would hold this link up, so they go as video. The
				// first page's noise (1MB a frame) would only clog it.
				await page.waitForURL(`http://localhost:${serverPort}/`);
				await page.goto(`http://localhost:${serverPort}/rows`);
				const phone = await watch(project.port, tabId, "full", 500);
				phone.send({ _tag: "decodes", codecs: ["jpeg", "h264"] });
				await phone.settled();

				/** Loads the rows page and scrolls it with a finger; the frames from the load's first on. */
				const scrollRows = async (viewer: typeof phone) => {
					// The load's frame can land before goto returns, so wait on a newer epoch from here.
					await viewer.seen(is("frame"));
					const from = viewer.received.length;
					const before = Math.max(
						...viewer
							.frames()
							.map(({ message }) =>
								message._tag === "frame" ? message.epoch : 0,
							),
					);
					await page.goto(`http://localhost:${serverPort}/rows`);
					const loaded = await viewer.seen(
						(message): message is Frame =>
							message._tag === "frame" && message.epoch > before,
						from,
					);
					await fingerScroll(
						viewer,
						{ x: loaded.width / 2, y: loaded.height / 2 },
						12,
						80,
					);
					return viewer
						.frames(from)
						.map(({ message }) => message)
						.filter(
							(message): message is Frame =>
								message._tag === "frame" && message.epoch >= loaded.epoch,
						);
				};
				/** Asks for a keyframe, then scrolls on down the same page, whose video is still running. */
				const askedScroll = async (shown: Frame | undefined) => {
					const from = phone.received.length;
					phone.send({ _tag: "keyframe" });
					const { moving } = await fingerScroll(
						phone,
						{ x: (shown?.width ?? 0) / 2, y: (shown?.height ?? 0) / 2 },
						12,
						80,
					);
					return phone
						.frames(from)
						.map(({ message }) => message)
						.filter(
							(message): message is Frame =>
								message._tag === "frame" && message.epoch === moving.epoch,
						);
				};
				const first = await scrollRows(phone);
				const second = await scrollRows(phone);
				const runs = [first, second, await askedScroll(second.at(-1))];
				const video = runs.map((frames) =>
					frames.filter((frame) => frame.codec === "h264"),
				);
				// The units as one Annex B stream, which ffmpeg must decode frame for frame.
				mkdirSync(REPORTS, { recursive: true });
				const units = join(REPORTS, "moving.h264");
				writeFileSync(
					units,
					Buffer.concat(video.flat().map((frame) => frame.data)),
				);
				const decoded = Number(
					execFileSync("ffprobe", [
						"-v",
						"error",
						"-count_frames",
						"-select_streams",
						"v",
						"-show_entries",
						"stream=nb_read_frames",
						"-of",
						"csv=p=0",
						units,
					]).toString(),
				);
				await phone.close();

				// No ffmpeg on PATH: the phone still gets frames, as JPEG, and stats say why.
				process.env["PATH"] = "/nonexistent";
				const noFfmpeg = await watch(project.port, tabId, "full");
				noFfmpeg.send({ _tag: "wantStats", on: true });
				noFfmpeg.send({ _tag: "decodes", codecs: ["jpeg", "h264"] });
				const jpegOnly = await scrollRows(noFfmpeg);
				const off = await noFfmpeg.seen(
					(message): message is Extract<BrowserStreamDown, { _tag: "stats" }> =>
						message._tag === "stats" && message.videoOff !== undefined,
				);
				await noFfmpeg.close();

				report["video"] = {
					runs: runs.map((frames) =>
						frames.map(({ seq, epoch, tier, codec, key, scrollY, data }) => ({
							seq,
							epoch,
							tier,
							codec,
							key,
							scrollY,
							bytes: data.length,
						})),
					),
					decoded,
					noFfmpeg: {
						codecs: [...new Set(jpegOnly.map((frame) => frame.codec))],
						videoOff: off.videoOff,
					},
				};
				for (const [run, frames] of runs.entries()) {
					const moving = frames.filter((frame) => frame.tier === "moving");
					const units = video[run] ?? [];
					expect(moving.length).toBeGreaterThan(2);
					expect(moving.every((frame) => frame.codec === "h264")).toBe(true);
					// Each load is a new epoch, and the last run asked, so its first unit decodes alone.
					expect(units[0]?.key).toBe(true);
					expect(units.slice(1).some((frame) => frame.key)).toBe(false);
					const scrolls = units.map((frame) => frame.scrollY);
					expect(scrolls).toEqual([...scrolls].sort((a, b) => a - b));
					expect(frames.at(-1)).toMatchObject({ tier: "sharp", codec: "jpeg" });
				}
				expect(decoded).toBe(video.flat().length);
				expect(jpegOnly.length).toBeGreaterThan(0);
				expect(jpegOnly.every((frame) => frame.codec === "jpeg")).toBe(true);
				expect(off.videoOff).toMatch(/ffmpeg/);
			} finally {
				process.env["PATH"] = path;
				await project.stop();
			}
		},
		60_000,
	);
});
