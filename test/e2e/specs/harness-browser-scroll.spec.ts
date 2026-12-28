// How a phone scroll of a Browser Tab's full view feels on a slow link, as through a Tailscale relay
// (6zn97.32): what the phone draws under a moving finger, read after each of its screen refreshes.
// The page is a ruler: stripe columns spell each 8px row's position in Gray code, so a blurred stripe
// reads as a neighbouring row, never a far one, and a screen area with no page on it reads as blank.
//
// Failure cases: the content trails the finger; it keeps going the old way after the finger turns; a
// flick stops dead as the finger lifts, so a long page takes many swipes; dragging into content the phone
// hasn't been sent shows blank. The check must not pass on a broken setup either: the ruler must read
// true at rest and the page must really scroll before the measurement counts.
//
// A second run puts the ruler in an inner panel under a fixed magenta header (6zn97.32.5): the
// panel must follow the finger as the page does, while the header never moves and never shows
// inside the panel.
//
// Each runs on a slow link and on a LAN, with the phone's Stream stats on (gyl9e.1): how many frames
// a second the phone draws and how far behind Chromium's paint, during the drag and on a page that
// moves on its own, against the stream's 30fps and the link's lag target, met on the LAN so far.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
} from "node:http";
import { type AddressInfo, connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { Effect, Option, Schema } from "effect";
import sharp from "sharp";
import { WebSocket, WebSocketServer } from "ws";
import {
	BrowserStreamDown,
	type BrowserStreamStats,
	decodeBrowserPicture,
} from "../../../src/lib/contracts/browser.js";
import {
	codexModels,
	rows,
	signedInCodexDiscoveryTrace,
	usageTraceRoute,
} from "../../helpers/codex-app-server.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

const TIMEOUT = 90_000;
const ARTIFACTS = resolve("test-results/browser-scroll");
/**
 * The phone's links, their pace in bytes a millisecond: a slow one, 2 Mbit/s at the round trip
 * measured on the user's Tailscale, and a LAN, 100 Mbit/s. `misses` is where the stream may
 * still fall short of its target on the link, and any other miss fails. Some sit on the line
 * (the slow drag's lag p90 runs 94-127ms), so a miss is allowed, not required: a fix takes
 * its miss off the list to hold the gain. Each link's moving frames go as `moving`: JPEG on a
 * LAN, which carries one at once and which the phone draws sooner, and H.264 where a JPEG would
 * hold up the next (gyl9e.7).
 */
const LINKS = [
	{
		name: "slow",
		title: "a slow link",
		bytesPerMs: 250,
		roundTripMs: 43,
		moving: ["h264 key", "h264"],
		lagMs: 100,
		misses: ["drag fps", "drag lag", "glide fps", "glide lag"],
	},
	{
		name: "lan",
		title: "a LAN",
		bytesPerMs: 12_500,
		roundTripMs: 4,
		moving: ["jpeg key"],
		lagMs: 30,
		misses: [],
	},
];
/**
 * The stream's target (gyl9e): about 30 frames a second the phone draws, 28 leaving the window's
 * edges and the pacer's drift some slack, at most the link's `lagMs` behind Chromium's paint (90th
 * percentile). The slow link's round trip and transit alone take most of 30ms.
 */
const TARGET_FPS = 28;
/** One ruler row, in page pixels, and how many rows the ruler has (11 Gray-code bits). */
const ROW = 8;
const ROWS = 2_048;
/** Where the page starts, with room to scroll both ways. */
const START = 6_000;

// Pass marks: what the phone must draw once it follows the finger itself.
/** How far the content under the finger may stray from where it was grabbed, in screen pixels (90th percentile). */
const GAP_PX = 24;
/** How soon after the finger turns the content must turn with it. */
const REVERSAL_MS = 200;
/** How much of an iPhone's glide a flick must carry after the finger lifts. */
const FLICK_CARRY = 0.5;
/** How much of the screen may show blank while dragging into content not yet seen. */
const BLANK_SHARE = 0.15;
/** An iPhone's scroll deceleration a millisecond, which sets its glide. */
const IOS_DECELERATION = 0.998;

const BITS = Math.log2(ROWS);
/** Column `k` from the right is bit `k` of the row's Gray code, white for 1: 2^k rows dark, 2^(k+1) light, 2^k dark. */
const bitColumn = (k: number) =>
	`<div style="background: repeating-linear-gradient(#000 0 ${2 ** k * ROW}px, #fff 0 ${3 * 2 ** k * ROW}px, #000 0 ${4 * 2 ** k * ROW}px)"></div>`;
// A dark guard column, the row's bits, and a light guard column: a screen area that isn't the page fails the guards.
const COLUMNS = `<div style="background: #000"></div>${Array.from({ length: BITS }, (_, i) => bitColumn(BITS - 1 - i)).join("")}<div style="background: #fff"></div>`;
/** The ruler, scrolled by the page, or by a panel under a fixed header `header` pixels tall. */
const ruler = (
	header: number,
) => `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Ruler</title>
<style>html { scrollbar-width: none } body { margin: 0 } .ruler { display: flex; height: ${ROWS * ROW}px } .ruler > div { flex: 1 }
html:has(main), html:has(main) body { height: 100%; overflow: hidden }
header { position: fixed; inset: 0 0 auto; height: ${header}px; background: #f0f }
main { position: absolute; inset: ${header}px 0 0; overflow-y: auto; scrollbar-width: none }</style>
${header > 0 ? `<header></header><main><div class="ruler">${COLUMNS}</div></main>` : `<div class="ruler">${COLUMNS}</div>`}
<script>
const scroller = document.querySelector("main") ?? document.scrollingElement;
const report = () => fetch("/log?s=" + encodeURIComponent(JSON.stringify({ at: performance.timeOrigin + performance.now(), scrollY: scroller.scrollTop, innerWidth, innerHeight })));
let settle;
const settled = () => { clearTimeout(settle); settle = setTimeout(report, 80); };
addEventListener("scroll", settled, true);
addEventListener("resize", settled);
addEventListener("load", () => { scroller.scrollTo(0, ${START}); report(); });
</script>`;
const VARIANTS = [
	{ name: "page", title: "the page scrolls", header: 0 },
	{
		name: "panel",
		title: "an inner panel scrolls under a fixed header",
		header: 56,
	},
];
const CELLS = BITS + 2;
/** A page that moves on its own, nonstop: the ruler gliding up 600px a second, as a long scroll does. */
const GLIDE = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Glide</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden } .ruler { display: flex; height: ${ROWS * ROW}px; animation: glide 4s linear infinite } .ruler > div { flex: 1 }
@keyframes glide { to { transform: translateY(-2400px) } }</style><div class="ruler">${COLUMNS}</div>`;
/** The session's dev server: serves the ruler, and the glide at /glide, and logs the page's reports. */
const DEV_SERVER = `const fs = require("node:fs");
const server = require("node:http").createServer((req, res) => {
	const url = new URL(req.url, "http://localhost");
	if (url.pathname === "/log") {
		fs.appendFileSync(process.env.LOG, url.searchParams.get("s") + "\\n");
		return res.end();
	}
	res.setHeader("content-type", "text/html");
	// Conduit may not frame it, so both devices stream it.
	res.setHeader("x-frame-options", "DENY");
	res.end(fs.readFileSync(url.pathname === "/glide" ? process.env.GLIDE : process.env.PAGE, "utf8"));
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

type PageState = {
	at: number;
	scrollY: number;
	innerWidth: number;
	innerHeight: number;
};
/** What the phone drew after one refresh. Page positions are in page pixels. */
type Sample = {
	at: number;
	finger: number;
	down: boolean;
	/** The page position drawn at the surface's top, or null when no row reads. */
	top: number | null;
	/** The page position drawn under the finger. */
	under: number | null;
	/** The share of the frame's area that reads as no page at all. */
	blank: number;
	/** Whether every header row reads magenta, or null with no header. */
	header: boolean | null;
	/** Rows read in the frame that show the header's magenta. */
	ghosts: number;
};
type Touch = { at: number; y: number; type: string };

/**
 * Installed in the phone: after each refresh, reads the ruler rows the full view draws from whatever
 * pictures it holds, painted in order as the screen paints them.
 */
function sampleDrawnRows({
	cells,
	row,
	scale,
	frame,
	header,
}: {
	cells: number;
	row: number;
	scale: number;
	frame: { top: number; height: number };
	header: { top: number; height: number } | null;
}) {
	const surface = document.querySelector("[data-testid=browser-surface]");
	if (!surface) throw new Error("No full view");
	const strip = document.createElement("canvas");
	const context = strip.getContext("2d", { willReadFrequently: true });
	if (!context) throw new Error("No canvas");
	const samples: Sample[] = [];
	const touches: Touch[] = [];
	let finger = { y: 0, down: false };
	const note = (event: PointerEvent) => {
		if (event.pointerType !== "touch") return;
		finger = {
			y: event.clientY,
			down: event.type === "pointerdown" || event.type === "pointermove",
		};
		touches.push({
			// When the page got it: a busy phone holds touches back a refresh or two, and nothing it draws can answer sooner.
			at: performance.timeOrigin + performance.now(),
			y: event.clientY,
			type: event.type,
		});
	};
	for (const type of [
		"pointerdown",
		"pointermove",
		"pointerup",
		"pointercancel",
	])
		addEventListener(type, note as EventListener, { capture: true });
	const median = (values: number[]) =>
		values.length === 0
			? null
			: (values.sort((a, b) => a - b)[values.length >> 1] ?? null);
	const sample = () => {
		const box = surface.getBoundingClientRect();
		const height = Math.round(box.height);
		strip.width = cells;
		strip.height = height;
		for (const source of surface.querySelectorAll<
			HTMLImageElement | HTMLCanvasElement
		>("img, canvas")) {
			// An image still decoding: the screen keeps the last picture, so this refresh tells nothing new.
			if (
				source instanceof HTMLImageElement &&
				!(source.complete && source.naturalWidth > 0)
			)
				return;
			const rect = source.getBoundingClientRect();
			if (
				rect.width === 0 ||
				!source.checkVisibility({
					opacityProperty: true,
					visibilityProperty: true,
				})
			)
				continue;
			const [width, tall] =
				source instanceof HTMLImageElement
					? [source.naturalWidth, source.naturalHeight]
					: [source.width, source.height];
			for (let cell = 0; cell < cells; cell++)
				context.drawImage(
					source,
					((cell + 0.5) / cells) * width,
					0,
					1,
					tall,
					cell,
					rect.top - box.top,
					1,
					rect.height,
				);
		}
		const pixels = context.getImageData(0, 0, cells, height).data;
		const light = (y: number, cell: number) => {
			const i = (y * cells + cell) * 4;
			return (
				(((pixels[i] ?? 0) * 299 +
					(pixels[i + 1] ?? 0) * 587 +
					(pixels[i + 2] ?? 0) * 114) /
					1000) *
				((pixels[i + 3] ?? 0) / 255)
			);
		};
		const magenta = (y: number, cell: number) => {
			const i = (y * cells + cell) * 4;
			return (
				(pixels[i] ?? 0) > 192 &&
				(pixels[i + 1] ?? 255) < 64 &&
				(pixels[i + 2] ?? 0) > 192
			);
		};
		let held = header === null ? null : true;
		if (header)
			for (
				let y = Math.round(header.top) + 2;
				y < header.top + header.height - 2;
				y += 4
			)
				for (let cell = 0; cell < cells; cell++)
					if (!magenta(y, cell)) held = false;
		const tops: number[] = [];
		const unders: number[] = [];
		let blank = 0;
		let read = 0;
		let ghosts = 0;
		for (
			let y = Math.max(0, Math.round(frame.top));
			y < Math.min(height, frame.top + frame.height);
			y += 4
		) {
			read++;
			if (magenta(y, 0) || magenta(y, cells >> 1)) ghosts++;
			if (light(y, 0) > 64 || light(y, cells - 1) < 192) {
				blank++;
				continue;
			}
			let gray = 0;
			for (let cell = 1; cell < cells - 1; cell++)
				gray = (gray << 1) | (light(y, cell) > 128 ? 1 : 0);
			let index = gray;
			for (let shift = 1; shift < 16; shift <<= 1) index ^= index >> shift;
			const page = (index + 0.5) * row;
			const screen = box.top + y + 0.5;
			tops.push(page - (screen - box.top) / scale);
			if (Math.abs(screen - finger.y) <= 16)
				unders.push(page + (finger.y - screen) / scale);
		}
		samples.push({
			at: performance.timeOrigin + performance.now(),
			finger: finger.y,
			down: finger.down,
			top: median(tops),
			under: median(unders),
			blank: read === 0 ? 1 : blank / read,
			header: held,
			ghosts,
		});
	};
	// A message posted from a frame's callbacks arrives after that frame has painted.
	const after = new MessageChannel();
	after.port1.onmessage = sample;
	const refresh = () => {
		after.port2.postMessage(0);
		requestAnimationFrame(refresh);
	};
	requestAnimationFrame(refresh);
	Object.assign(window, { __scroll: { samples, touches } });
}

test.use({
	startHarness: false,
	harnessOptions: { logLevel: "warn" },
	actionTimeout: 10_000,
});

let executable = "";
let devServer: number | undefined;
let shaper: Server | undefined;
test.beforeAll(async () => {
	// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
	test.setTimeout(PAGE_BROWSER_INSTALL_TIMEOUT_MS);
	executable = await installPageBrowser();
});

test.afterEach(() => {
	try {
		if (devServer) process.kill(devServer, "SIGKILL");
	} catch {}
	devServer = undefined;
	shaper?.closeAllConnections();
	shaper?.close();
	shaper = undefined;
});

const decodeDown = Schema.decodeUnknownOption(
	Schema.fromJsonString(BrowserStreamDown),
);

for (const { variant, net } of VARIANTS.flatMap((variant) =>
	LINKS.map((net) => ({ variant, net })),
))
	test(`${variant.title}: a phone scroll on ${net.title}: the content stays under the finger, turns with it, glides after a flick and never shows blank @timed`, async ({
		harness,
		browser,
	}) => {
		// test-waits-allow timeout-override: a daemon start, a slow first frame, two gestures, a gliding page and their settling.
		test.setTimeout(240_000);
		const artifacts = join(ARTIFACTS, `${variant.name}-${net.name}`);
		mkdirSync(artifacts, { recursive: true });

		const pagePath = join(harness.root, "ruler.html");
		writeFileSync(pagePath, ruler(variant.header));
		const glidePath = join(harness.root, "glide.html");
		writeFileSync(glidePath, GLIDE);
		const serverLog = join(artifacts, "page.jsonl");
		writeFileSync(serverLog, "");
		/** The page's latest report of where it is. */
		const latest = () => {
			const last = rows<PageState>(serverLog).reduce<PageState | undefined>(
				(newest, row) => (newest && newest.at > row.at ? newest : row),
				undefined,
			);
			if (!last) throw new Error("The page has reported nothing");
			return last;
		};

		const configPath = join(harness.configDir, "daemon.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				...JSON.parse(readFileSync(configPath, "utf8")),
				pageBrowserPath: executable,
				browserTools: true,
			}),
		);
		const tracePath = join(harness.root, "codex-replay.jsonl");
		writeFileSync(
			tracePath,
			`${signedInCodexDiscoveryTrace()
				.map((row) => JSON.stringify(row))
				.join("\n")}\n`,
		);
		const mapPath = join(harness.root, "codex-trace-map.json");
		writeFileSync(
			mapPath,
			JSON.stringify({
				"*": usageTraceRoute(join(artifacts, "usage-capture.jsonl")),
			}),
		);
		await harness.restart({
			startupTimeoutMs: TIMEOUT,
			runnerStartupTimeoutMs: TIMEOUT,
			serviceEnvironment: {
				CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
				CONDUIT_PORT_WATCH_HOLD_MS: "0",
				CONDUIT_CODEX_APP_SERVER_TRACE: tracePath,
				CONDUIT_TEST_CODEX_TRACE_MAP: mapPath,
			},
		});
		const control = await harness.connect();
		await control.followSessions();
		control.followInstances();
		const account = await control.waitFor(
			(frame) =>
				frame["type"] === "instances" &&
				Array.isArray(frame["instances"]) &&
				frame["instances"].some(
					(instance: { driver: string }) => instance.driver === "codex",
				),
		);
		const codexId = (
			account["instances"] as readonly { id: string; driver: string }[]
		).find(({ driver }) => driver === "codex")?.id;
		if (!codexId) throw new Error("No Codex account");
		await codexModels(control, codexId);
		const sessionId = await control.createSession("Scroll", codexId, "codex", {
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "plan",
		});
		// The session's dev server, started as the agent's shell would start it: the Browser only opens those.
		const env: NodeJS.ProcessEnv = {
			...process.env,
			SERVER: DEV_SERVER,
			LOG: serverLog,
			PAGE: pagePath,
			GLIDE: glidePath,
			CONDUIT_SESSION_ID: sessionId,
		};
		delete env["CODEX_THREAD_ID"];
		delete env["CONDUIT_OPENCODE_SESSION_ID"];
		const shell = spawn(
			"/bin/sh",
			["-c", `"${process.execPath}" -e "$SERVER" &`],
			{ env, detached: true, stdio: ["ignore", "pipe", "inherit"] },
		);
		const { value } = await createInterface({
			input: shell.stdout ?? process.stdin,
		})
			[Symbol.asyncIterator]()
			.next();
		const { pid, port }: { pid: number; port: number } = JSON.parse(
			String(value),
		);
		devServer = pid;
		await control.waitFor(
			(frame) =>
				frame["type"] === "session_row" &&
				frame["id"] === sessionId &&
				((frame["servers"] ?? []) as readonly { port: number }[]).some(
					(server) => server.port === port,
				),
		);
		const { tabId } = await Effect.runPromise(
			control.rpc.OpenBrowserTab({
				sessionId,
				target: { _tag: "server", port },
			}),
		);

		// The phone, its full view's stream on the link: what the link can't carry yet waits its turn.
		const phoneContext = await browser.newContext({
			viewport: { width: 393, height: 852 },
			isMobile: true,
			hasTouch: true,
		});
		const phone = await phoneContext.newPage();
		const link = {
			freeAt: 0,
			messages: 0,
			bytes: 0,
			frames: [] as {
				at: number;
				bytes: number;
				moving: boolean;
				codec: string;
				key: boolean;
			}[],
			stats: [] as BrowserStreamStats[],
		};
		// The link sits outside the phone: Playwright's routeWebSocket runs the real socket in the page, so
		// every frame and ack would cross the phone's busy main thread four times, not once (gyl9e.6).
		const daemonUrl = new URL(harness.baseUrl);
		const streams = new WebSocketServer({ noServer: true });
		const proxy = createServer((request, response) => {
			const upstream = httpRequest(
				{
					host: daemonUrl.hostname,
					port: daemonUrl.port,
					path: request.url,
					method: request.method,
					headers: request.headers,
				},
				(answer) => {
					response.writeHead(answer.statusCode ?? 502, answer.headers);
					answer.pipe(response);
				},
			);
			upstream.on("error", () => response.destroy());
			request.pipe(upstream);
		});
		proxy.on(
			"upgrade",
			(request: IncomingMessage, client: Duplex, head: Buffer) => {
				if (!request.url?.includes("viewer=full")) {
					// Every other socket passes as it is.
					const upstream = connect(
						Number(daemonUrl.port),
						daemonUrl.hostname,
						() => {
							const lines = [`${request.method} ${request.url} HTTP/1.1`];
							for (let i = 0; i < request.rawHeaders.length; i += 2)
								lines.push(
									`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`,
								);
							upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
							upstream.write(head);
							client.pipe(upstream).pipe(client);
						},
					);
					upstream.on("error", () => client.destroy());
					client.on("error", () => upstream.destroy());
					return;
				}
				streams.handleUpgrade(request, client, head, (socket) => {
					const daemon = new WebSocket(`ws://${daemonUrl.host}${request.url}`);
					const opened = new Promise((open) => daemon.once("open", open));
					daemon.on("message", (data: Buffer, isBinary: boolean) => {
						const now = Date.now();
						const bytes = data.byteLength;
						link.freeAt = Math.max(link.freeAt, now) + bytes / net.bytesPerMs;
						link.messages++;
						link.bytes += bytes;
						setTimeout(
							() => {
								socket.send(data, { binary: isBinary });
								if (!isBinary)
									Option.map(decodeDown(data.toString()), (down) => {
										if (down._tag === "stats") link.stats.push(down);
									});
								const picture = isBinary
									? decodeBrowserPicture(new Uint8Array(data))
									: Option.none();
								if (Option.isSome(picture) && picture.value._tag === "frame")
									link.frames.push({
										at: Date.now(),
										bytes,
										moving: picture.value.tier === "moving",
										codec: picture.value.codec,
										key: picture.value.key,
									});
							},
							link.freeAt - now + net.roundTripMs / 2,
						);
					});
					socket.on("message", (data: Buffer, isBinary: boolean) => {
						setTimeout(
							() =>
								void opened.then(() => {
									daemon.send(data, { binary: isBinary });
								}),
							net.roundTripMs / 2,
						);
					});
					daemon.on("close", () => socket.terminate());
					daemon.on("error", () => socket.terminate());
					socket.on("close", () => daemon.terminate());
				});
			},
		);
		shaper = proxy;
		proxy.listen(0, daemonUrl.hostname);
		await once(proxy, "listening");
		const { port: proxyPort } = proxy.address() as AddressInfo;
		await new AppPage(phone).goto(
			`http://${daemonUrl.hostname}:${proxyPort}/s/${sessionId}?p=process-test`,
		);
		await phone.getByTestId("session-bar-island-overflow").click();
		await phone.getByTestId("overflow-view-browser").click();
		const frame = phone.getByTestId("browser-frame");
		const surface = phone.getByTestId("browser-surface");
		// The page fills the phone's full view and sits where it started, and the phone draws it at that
		// size: until a picture at the new size lands, the frame keeps the old one's shape.
		await expect
			.poll(
				async () => {
					const [box, drawn] = await Promise.all([
						surface.boundingBox(),
						frame.boundingBox(),
					]);
					const state =
						rows<PageState>(serverLog).length > 0 ? latest() : undefined;
					return (
						!!state &&
						!!box &&
						!!drawn &&
						Math.abs(state.innerWidth - box.width) <= 2 &&
						Math.abs(
							drawn.height / drawn.width - state.innerHeight / state.innerWidth,
						) < 0.01 &&
						state.scrollY === START
					);
				},
				{ timeout: TIMEOUT },
			)
			.toBe(true);
		const rest = async () => {
			const [frameBox, surfaceBox] = await Promise.all([
				frame.boundingBox(),
				surface.boundingBox(),
			]);
			if (!frameBox || !surfaceBox) throw new Error("No frame shown");
			return {
				frameBox,
				surfaceBox,
				scale: frameBox.width / latest().innerWidth,
			};
		};
		let { frameBox, surfaceBox, scale } = await rest();
		// The ruler starts below the header, which the sampler reads apart.
		const header = variant.header * scale;
		await phone.evaluate(sampleDrawnRows, {
			cells: CELLS,
			row: ROW,
			scale,
			frame: {
				top: frameBox.y - surfaceBox.y + header,
				height: frameBox.height - header,
			},
			header:
				header > 0 ? { top: frameBox.y - surfaceBox.y, height: header } : null,
		});
		const recorded = () =>
			phone.evaluate(
				() =>
					(
						window as unknown as {
							__scroll: { samples: Sample[]; touches: Touch[] };
						}
					).__scroll,
			);
		/** The page position the phone draws at the surface's top, once a picture of `scrollY` shows. */
		const drawnTop = async (scrollY: number) => {
			const expected =
				scrollY - variant.header - (frameBox.y - surfaceBox.y) / scale;
			await expect
				.poll(
					async () => {
						const { samples } = await recorded();
						const last = samples.at(-1);
						// Off: what the phone last drew, to tell a stale picture from a misread one.
						return last?.top != null && Math.abs(last.top - expected) <= ROW
							? "drawn"
							: JSON.stringify({ expected, samples: samples.length, last });
					},
					{ timeout: TIMEOUT },
				)
				.toBe("drawn");
			return expected;
		};
		// The ruler reads true at rest.
		await drawnTop(START);
		// Stream stats on, from the phone's tab menu: the daemon times each frame the phone draws.
		await phone.getByTestId("browser-tab-count").click();
		await phone.getByTestId("browser-stats-toggle").click();
		await expect(phone.getByTestId("browser-stream-stats")).toBeVisible();

		// The filmstrip: what the phone shows, as it shows it.
		const cdp = await phoneContext.newCDPSession(phone);
		const film: { at: number; jpeg: Buffer }[] = [];
		cdp.on("Page.screencastFrame", ({ data, metadata, sessionId: id }) => {
			film.push({
				at: (metadata.timestamp ?? 0) * 1000,
				jpeg: Buffer.from(data, "base64"),
			});
			void cdp
				.send("Page.screencastFrameAck", { sessionId: id })
				.catch(() => {});
		});
		await cdp.send("Page.startScreencast", {
			format: "jpeg",
			quality: 70,
			maxWidth: 393,
			maxHeight: 852,
		});

		/**
		 * One finger at `x`, through `path`'s points (milliseconds from touching down, screen y) a move
		 * every 16ms, as Safari reports a moving finger, and lifted at the last point. Nothing is awaited
		 * until the lift: a CDP touch takes ~50ms to be acknowledged, more on a busy machine, while
		 * Chromium delivers it at once and in order.
		 */
		const swipe = async (
			x: number,
			path: readonly (readonly [number, number])[],
		) => {
			const [[, y0] = [0, 0]] = path;
			const end = path.at(-1)?.[0] ?? 0;
			const at = (ms: number) => {
				const next = path.findIndex(([t]) => t >= ms);
				const [t1, y1] = path[next] ?? [end, y0];
				const [t0, from] = path[next - 1] ?? [t1, y1];
				return t1 === t0 ? y1 : from + ((y1 - from) * (ms - t0)) / (t1 - t0);
			};
			const began = Date.now();
			const moves: Promise<unknown>[] = [
				cdp.send("Input.dispatchTouchEvent", {
					type: "touchStart",
					touchPoints: [{ x, y: y0 }],
				}),
			];
			let last = y0;
			// Ends with a move to the last point, so the finger lifts where the path ends.
			for (let ms = 16; ms < end + 16; ms += 16) {
				const t = Math.min(ms, end);
				// test-waits-allow real-wait: a finger moves in real time.
				await phone.waitForTimeout(Math.max(0, began + t - Date.now()));
				const y = at(t);
				if (y === last) continue;
				last = y;
				moves.push(
					cdp.send("Input.dispatchTouchEvent", {
						type: "touchMove",
						touchPoints: [{ x, y }],
					}),
				);
			}
			// Lifted on time: CDP applies commands in order, so the lift waits on no acknowledgement.
			moves.push(
				cdp.send("Input.dispatchTouchEvent", {
					type: "touchEnd",
					touchPoints: [],
				}),
			);
			await Promise.all(moves);
		};

		const x = frameBox.x + frameBox.width / 2;
		const dragFrom = frameBox.y + frameBox.height * 0.75;
		// A slow drag up into content below, a hold, then down and straight back up, held still before lifting so nothing glides.
		const DRAG = {
			slowEnd: 1_200,
			holdEnd: 1_800,
			turn: 2_200,
			end: 2_600,
			lift: 2_900,
		};
		const dragTop = await drawnTop(START);
		await swipe(x, [
			[0, dragFrom],
			[DRAG.slowEnd, dragFrom - 300],
			[DRAG.holdEnd, dragFrom - 300],
			[DRAG.turn, dragFrom - 100],
			[DRAG.end, dragFrom - 300],
			[DRAG.lift, dragFrom - 300],
		]);
		// test-waits-allow real-wait: the drag's last frames land.
		await phone.waitForTimeout(1_500);
		// The page really scrolled: it ends 300px on, where the finger left it.
		await expect
			.poll(() => latest().scrollY, { timeout: 10_000 })
			.toBeGreaterThan(START + 200);
		const afterDrag = latest().scrollY;

		// A flick: 240px at one pace in 120ms, then the finger lifts at that pace.
		const FLICK = { px: 240, ms: 120 };
		const flickFrom = frameBox.y + frameBox.height * 0.7;
		const flickTop = await drawnTop(afterDrag);
		await swipe(x, [
			[0, flickFrom],
			[FLICK.ms, flickFrom - FLICK.px],
		]);
		// test-waits-allow real-wait: an iPhone's glide from this flick lasts about two seconds.
		await phone.waitForTimeout(3_000);
		await cdp.send("Page.stopScreencast");
		const { samples, touches } = await recorded();
		({ frameBox, surfaceBox, scale } = await rest());

		// A page that moves on its own: what the stream carries when every paint differs.
		await Effect.runPromise(
			control.rpc.NavigateBrowserTab({
				tabId,
				navigation: { _tag: "url", url: `http://localhost:${port}/glide` },
			}),
		);
		// test-waits-allow real-wait: the glide loads and its frames reach the phone.
		await phone.waitForTimeout(1_500);
		const glide = { from: Date.now(), to: Date.now() + 3_000 };
		// test-waits-allow real-wait: three seconds of the glide, then its last frames' stats.
		await phone.waitForTimeout(glide.to - Date.now() + 2_500);

		// The two gestures, by when the phone saw each finger land and lift.
		const downs = touches.filter(({ type }) => type === "pointerdown");
		const ups = touches.filter(({ type }) => type === "pointerup");
		const [drag, flick] = [0, 1].map((i) => ({
			down: downs[i]?.at ?? Number.NaN,
			up: ups[i]?.at ?? Number.NaN,
		}));
		if (!drag || !flick || Number.isNaN(flick.up))
			throw new Error(`The phone saw ${downs.length} touches land`);
		const during = (from: number, to: number) =>
			samples.filter(({ at }) => at >= from && at <= to);
		const percentile = (values: number[], p: number) =>
			values.length === 0
				? Number.NaN
				: (values.sort((a, b) => a - b)[
						Math.min(values.length - 1, Math.floor(values.length * p))
					] ?? Number.NaN);
		const round = (value: number) => Math.round(value * 10) / 10;

		// Finger to content: how far what's under the finger strays from the row it grabbed.
		const grabbed = dragTop + (dragFrom - surfaceBox.y) / scale;
		const gaps = during(drag.down, drag.up)
			.filter((sample) => sample.down && sample.under != null)
			.map((sample) => Math.abs(grabbed - (sample.under ?? 0)) * scale);
		// Reversal: from the finger's turn, as the phone saw it, until the content moves a row back its way.
		const turnAt = touches
			.filter(
				({ at, type }) =>
					type === "pointermove" &&
					at >= drag.down + DRAG.holdEnd &&
					at <= drag.up,
			)
			.reduce((turn, touch) => (touch.y >= turn.y ? touch : turn), {
				at: Number.NaN,
				y: Number.NEGATIVE_INFINITY,
			}).at;
		// Start from the last read since the hold: the content only went the other way until the turn, so
		// a starved sampler that first reads after the content turned can't hide the turn it already made.
		let lowest =
			during(drag.down + DRAG.holdEnd, turnAt)
				.filter(({ top }) => top != null)
				.at(-1)?.top ?? Number.POSITIVE_INFINITY;
		const turned = during(turnAt, drag.up + 1_500).find(({ at, top }) => {
			if (top == null) return false;
			lowest = Math.min(lowest, top);
			return top >= lowest + ROW && at > turnAt;
		});
		// Flick carry: how far the content glides past where the finger left it, against an iPhone's glide.
		const liftSpeed = FLICK.px / FLICK.ms;
		const settled = during(flick.up + 2_500, flick.up + 3_000)
			.map(({ top }) => top)
			.filter((top): top is number => top != null);
		const carryPx = (percentile(settled, 0.5) - flickTop) * scale - FLICK.px;
		const glidePx = (liftSpeed * IOS_DECELERATION) / (1 - IOS_DECELERATION);
		// Blank edge: the share of the frame showing no page while dragging into content below.
		const dragging = during(drag.down, drag.down + DRAG.slowEnd);
		const refreshes = samples
			.slice(1)
			.map((sample, i) => sample.at - (samples[i]?.at ?? sample.at));

		const dragFrames = link.frames.filter(
			({ at }) => at >= drag.down && at <= drag.up,
		);
		// The stream between two times, from the daemon's stats: frames the phone drew a second, how far
		// behind Chromium's paint and where that went, and how often Chromium painted.
		const streamed = (from: number, to: number) => {
			const drawn = link.stats
				.flatMap((report) => report.drawn)
				.filter(({ at }) => at >= from && at <= to);
			const paints = link.stats
				.flatMap((report) => report.paints)
				.filter((at) => at >= from && at <= to);
			const median = (stage: "page" | "wait" | "link" | "phone") =>
				round(
					percentile(
						drawn.map((frame) => frame[stage]),
						0.5,
					),
				);
			const lags = drawn.map(
				(frame) => frame.page + frame.wait + frame.link + frame.phone,
			);
			const paintGaps = paints.slice(1).map((at, i) => at - (paints[i] ?? at));
			return {
				fps: round((drawn.length * 1000) / (to - from)),
				lagMs: {
					p50: round(percentile([...lags], 0.5)),
					p90: round(percentile(lags, 0.9)),
				},
				stageMs: {
					page: median("page"),
					wait: median("wait"),
					link: median("link"),
					phone: median("phone"),
				},
				frameKB: round(
					drawn.reduce((sum, { bytes }) => sum + bytes, 0) /
						drawn.length /
						1000,
				),
				paintsPerSecond: round((paints.length * 1000) / (to - from)),
				paintGapMs: {
					p50: round(percentile([...paintGaps], 0.5)),
					p90: round(percentile(paintGaps, 0.9)),
				},
			};
		};
		// The median of what the daemon measured the link to carry, over every report that had it.
		const measured = (key: "roundTripMs" | "bytesPerMs" | "budgetBytes") =>
			round(
				percentile(
					link.stats.flatMap((report) => report[key] ?? []),
					0.5,
				),
			);
		// The codec and key flag of every moving or still frame, but for a lone JPEG amid video: the
		// daemon tries one now and then to time the link (gyl9e.7). Two in a row mean it misread the link.
		const pictures = (moving: boolean) => [
			...new Set(
				link.frames
					.filter((frame) => frame.moving === moving)
					.filter(
						({ codec }, i, frames) =>
							codec !== "jpeg" ||
							frames[i - 1]?.codec !== "h264" ||
							frames[i + 1]?.codec === "jpeg",
					)
					.map(({ codec, key }) => `${codec}${key ? " key" : ""}`),
			),
		];
		const stream = {
			bead: "conduit-test-gyl9e.4",
			// The link's codec while it moves and JPEG once still, for a phone that said it decodes both (gyl9e.3).
			pictures: { moving: pictures(true), still: pictures(false) },
			// Moving keyframes: the first, then any from an ack timeout, a keyframe ask or a cap that halved (gyl9e.5).
			keyframes: link.frames.filter(
				(frame) => frame.moving && frame.codec === "h264" && frame.key,
			).length,
			videoKbps: link.stats.at(-1)?.videoKbps,
			decodes: link.stats.at(-1)?.decodes,
			videoOff: link.stats.at(-1)?.videoOff,
			target: { fps: TARGET_FPS, lagMs: net.lagMs },
			roundTripMs: measured("roundTripMs"),
			kBps: measured("bytesPerMs"),
			budgetKB: round(measured("budgetBytes") / 1000),
			// The slow drag's continuous stretch: the holds after it paint nothing new.
			drag: streamed(drag.down, drag.down + DRAG.slowEnd),
			glide: streamed(glide.from, glide.to),
		};
		writeFileSync(
			join(artifacts, "stream.json"),
			`${JSON.stringify(stream, null, 2)}\n`,
		);
		const metrics = {
			bead: "conduit-test-6zn97.32.2",
			variant: variant.name,
			stream,
			link: {
				name: net.name,
				kBps: net.bytesPerMs,
				roundTripMs: net.roundTripMs,
				messages: link.messages,
				meanMessageKB: round(link.bytes / link.messages / 1000),
				// Frames the phone got while the finger was down, how big, and how many were the small moving kind.
				dragFramesPerSecond: round(
					(dragFrames.length * 1000) / (drag.up - drag.down),
				),
				dragFrameKB: round(
					dragFrames.reduce((sum, { bytes }) => sum + bytes, 0) /
						dragFrames.length /
						1000,
				),
				dragMovingShare: round(
					dragFrames.filter(({ moving }) => moving).length / dragFrames.length,
				),
			},
			refreshMs: {
				p50: round(percentile(refreshes, 0.5)),
				p90: round(percentile(refreshes, 0.9)),
			},
			samples: samples.length,
			scale: round(scale),
			gapPx: {
				p50: round(percentile(gaps, 0.5)),
				p90: round(percentile(gaps, 0.9)),
				max: round(percentile(gaps, 1)),
				samples: gaps.length,
			},
			reversalMs: turned ? Math.round(turned.at - turnAt) : null,
			flick: {
				liftSpeedPxPerMs: round(liftSpeed),
				carryPx: round(carryPx),
				iosGlidePx: round(glidePx),
			},
			// Refreshes that moved the header or drew it inside the panel.
			headerMoved: samples.filter(({ header }) => header === false).length,
			headerGhosts: samples.filter(({ ghosts }) => ghosts > 0).length,
			blankShare:
				Math.round(
					(dragging.reduce((sum, { blank }) => sum + blank, 0) /
						dragging.length) *
						100,
				) / 100,
			marks: {
				gapPx: GAP_PX,
				reversalMs: REVERSAL_MS,
				flickCarry: FLICK_CARRY,
				blankShare: BLANK_SHARE,
			},
		};
		writeFileSync(
			join(artifacts, "metrics.json"),
			`${JSON.stringify({ ...metrics, trace: { samples, touches } }, null, 2)}\n`,
		);

		// The filmstrip: every 150ms of each gesture, red where the finger is, blue where its grabbed row is drawn.
		const thumb = { width: 131, height: 284 };
		const ratio = thumb.width / 393;
		const strips = [
			{ from: drag.down - 100, to: drag.up + 600, grabbed },
			{
				from: flick.down - 100,
				to: flick.up + 2_000,
				grabbed: flickTop + (flickFrom - surfaceBox.y) / scale,
			},
		];
		const tiles: sharp.OverlayOptions[] = [];
		let columns = 0;
		for (const [rowIndex, strip] of strips.entries()) {
			const picks: { at: number; jpeg: Buffer }[] = [];
			for (let at = strip.from; at <= strip.to; at += 150) {
				const shown = film.filter((shot) => shot.at <= at).at(-1);
				if (shown) picks.push({ at, jpeg: shown.jpeg });
			}
			columns = Math.max(columns, picks.length);
			for (const [column, pick] of picks.entries()) {
				const near = samples.filter(({ at }) => at <= pick.at).at(-1);
				// The finger as the phone last saw it, off the picture once lifted.
				const touch = touches.filter(({ at }) => at <= pick.at).at(-1);
				const fingerY =
					touch && touch.type !== "pointerup" ? touch.y * ratio : null;
				const grabbedY =
					near?.top != null
						? (surfaceBox.y + (strip.grabbed - near.top) * scale) * ratio
						: null;
				const line = (y: number | null, style: string) =>
					y == null
						? ""
						: `<line x1="0" x2="${thumb.width}" y1="${18 + y}" y2="${18 + y}" stroke-width="2" ${style}/>`;
				const left = column * (thumb.width + 4);
				const top = rowIndex * (thumb.height + 22);
				tiles.push(
					{
						input: await sharp(pick.jpeg)
							.resize(thumb.width, thumb.height)
							.toBuffer(),
						left,
						top: top + 18,
					},
					{
						input: Buffer.from(
							`<svg width="${thumb.width}" height="${thumb.height + 18}" xmlns="http://www.w3.org/2000/svg">
<text x="2" y="13" font-family="Helvetica" font-size="12">${Math.round(pick.at - strip.from - 100)}ms</text>
${line(fingerY, 'stroke="#e00"')}${line(grabbedY, 'stroke="#06f" stroke-dasharray="4 3"')}</svg>`,
						),
						left,
						top,
					},
				);
			}
		}
		await sharp({
			create: {
				width: Math.max(1, columns * (thumb.width + 4)),
				height: strips.length * (thumb.height + 22),
				channels: 3,
				background: "#fff",
			},
		})
			.composite(tiles)
			.png()
			.toFile(join(artifacts, "filmstrip.png"));
		await phoneContext.close();

		// The measurement is sound: the flick really scrolled the page, and the drag was seen throughout.
		expect(latest().scrollY, "the flick scrolled the page").toBeGreaterThan(
			afterDrag + 200,
		);
		expect(gaps.length, "refreshes read during the drag").toBeGreaterThan(10);
		expect(
			settled.length,
			"refreshes read after the flick settled",
		).toBeGreaterThan(0);
		expect(
			dragging.length,
			"refreshes read while dragging into content below",
		).toBeGreaterThan(0);
		expect(turnAt, "the phone saw the finger turn").not.toBeNaN();
		expect(
			stream.glide.paintsPerSecond,
			"the glide moved on its own",
		).toBeGreaterThan(30);
		for (const window of ["drag", "glide"] as const)
			expect(
				stream[window].fps,
				`the phone drew frames during the ${window}`,
			).toBeGreaterThan(2);
		expect(
			flick.up - flick.down,
			"the flick lifted on time, still moving",
		).toBeLessThan(FLICK.ms + 60);

		const missed = [
			metrics.gapPx.p90 > GAP_PX &&
				`finger-to-content gap ${metrics.gapPx.p90}px > ${GAP_PX}px`,
			(metrics.reversalMs ?? Number.POSITIVE_INFINITY) > REVERSAL_MS &&
				`reversal ${metrics.reversalMs}ms > ${REVERSAL_MS}ms`,
			!(carryPx >= FLICK_CARRY * glidePx) &&
				`flick carry ${metrics.flick.carryPx}px < ${FLICK_CARRY} of ${metrics.flick.iosGlidePx}px`,
			metrics.blankShare > BLANK_SHARE &&
				`blank ${metrics.blankShare} > ${BLANK_SHARE}`,
			metrics.headerMoved > 0 &&
				`the header moved in ${metrics.headerMoved} refreshes`,
			metrics.headerGhosts > 0 &&
				`the header showed in the panel in ${metrics.headerGhosts} refreshes`,
		].filter(Boolean);
		expect(missed, JSON.stringify(metrics)).toEqual([]);

		expect(stream.decodes, "the phone said it decodes H.264").toEqual([
			"jpeg",
			"h264",
		]);
		expect(stream.videoOff, "the daemon could encode video").toBeUndefined();
		expect(
			stream.pictures,
			"moving frames go as the link's codec, stills as JPEG",
		).toEqual({ moving: net.moving, still: ["jpeg key"] });

		const streamMissed = (["drag", "glide"] as const).flatMap((window) => [
			...(stream[window].fps < TARGET_FPS ? [`${window} fps`] : []),
			...(stream[window].lagMs.p90 > net.lagMs ? [`${window} lag`] : []),
		]);
		expect(
			streamMissed.filter((miss) => !net.misses.includes(miss)),
			JSON.stringify(stream),
		).toEqual([]);
	});
