// The Browser's device checks (6zn97), run on a built daemon instead of by hand on an iPhone and a Mac: a
// desktop and a phone watch one Browser Tab on the session's dev server, whose page logs what reaches it.
// The phone models iOS's keyboard rule: focus raises the keyboard only inside a tap's own event, and
// moving focus between fields while it is up keeps it up.
//
// Failure cases: a viewport switch or a window resize reaches the page but the desktop keeps the old
// frame until some input; the desktop never gets its size back after the phone leaves; a tap clicks
// twice or not at all; a tap on a field focuses conduit's input only after the tap, so iOS shows no
// keyboard; a tap off any field raises the keyboard anyway; typing never reaches the page; the dock
// crops the page's edges, or its bottom, so a pan can't bring the page's end into view; the phone
// can't close the tab; a pinch doesn't zoom the page, or zooms it about some other point; once zoomed,
// a tap lands off its target or a pan moves the page by the wrong amount; the page won't zoom back out;
// on a slow link, as through a Tailscale relay, frames queue up and a tap shows on the phone seconds late.
// A pan at an iPhone's touch rate queues scroll steps faster than the page takes them, so the page keeps
// scrolling for seconds after the finger lifts. A touch sent through CDP takes about 50ms to land, too slow
// to model a finger, so that pan's steps go straight onto the phone's stream at Safari's 60 a second.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Locator, Page } from "@playwright/test";
import { Effect, Option, Stream } from "effect";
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
/** How long a viewer may take to show what changed, with no input to help it. */
const SHOWN_MS = 2_500;
const ARTIFACTS = resolve("test-results/browser-devices");
/** A slow link's pace, 2 Mbit/s, in bytes a millisecond. */
const SLOW_LINK = 250;
/** How long a tap may take to show on the phone over the slow link. */
const SLOW_TAP_MS = 1_000;
/** How long after the finger lifts a pan's scroll may land on the page. */
const PAN_LANDS_MS = 400;

// A tall page with two fields, a counter and a textarea, logging its state home on every change.
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Devices</title>
<style>body { font: 16px system-ui; margin: 0; padding: 16px } input, textarea { font-size: 16px; width: 100%; box-sizing: border-box; padding: 8px }
button { font-size: 18px; padding: 12px 18px; margin-top: 14px } .filler { height: 900px; margin: 16px 0; background: repeating-linear-gradient(#e8f0ff 0 60px, #cfe0ff 60px 120px) }</style>
<input id="top" placeholder="Top field"><button id="tap">Taps: 0</button><div class="filler"></div>
<textarea id="note" rows="3"></textarea><input id="bottom" placeholder="Bottom field"><div style="height: 40px"></div>
<script>
let taps = 0;
const box = (id) => { const { x, y, width, height } = document.getElementById(id).getBoundingClientRect(); return { x, y, width, height }; };
const report = (event) => fetch("/log?s=" + encodeURIComponent(JSON.stringify({ at: performance.timeOrigin + performance.now(), event, scrollY, innerWidth, innerHeight,
	zoom: visualViewport.scale, viewLeft: visualViewport.offsetLeft, viewTop: visualViewport.offsetTop, pageTop: visualViewport.pageTop,
	scrollHeight: document.documentElement.scrollHeight, taps, focused: document.activeElement?.id ?? "",
	values: { top: document.getElementById("top").value, bottom: document.getElementById("bottom").value },
	rects: { top: box("top"), tap: box("tap"), bottom: box("bottom") } })));
document.getElementById("tap").addEventListener("click", () => { document.getElementById("tap").textContent = "Taps: " + ++taps; report("tap"); });
addEventListener("input", () => report("input"));
addEventListener("focusin", () => report("focus"));
addEventListener("resize", () => report("resize"));
let settle;
const settled = () => { clearTimeout(settle); settle = setTimeout(() => report("scroll"), 80); };
addEventListener("scroll", settled);
visualViewport.addEventListener("scroll", settled);
visualViewport.addEventListener("resize", settled);
report("load");
</script>`;
// A page that never stops moving, so frames keep coming, and whose colour flips on every tap.
const SPIN = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Spin</title>
<style>html { height: 100%; background: #d02020 } html.flip { background: #2040d0 }
#spin { position: fixed; inset: 35% 15% 15%; background: conic-gradient(#000, #fff, #fc0, #0c6, #000); animation: spin 1s linear infinite }
@keyframes spin { to { transform: rotate(1turn) } }</style><div id="spin"></div>
<script>
let taps = 0;
addEventListener("click", () => {
	document.documentElement.classList.toggle("flip");
	fetch("/log?s=" + encodeURIComponent(JSON.stringify({ at: performance.timeOrigin + performance.now(), event: "flip", taps: ++taps })));
});
</script>`;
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
	res.end(fs.readFileSync(process.env.PAGE, "utf8"));
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

type Rect = { x: number; y: number; width: number; height: number };
type PageState = {
	/** When the page took this report: requests can land out of order. */
	at: number;
	event: string;
	scrollY: number;
	innerWidth: number;
	innerHeight: number;
	/** The pinch zoom, and where the zoomed view sits in the page's layout viewport and in the page. */
	zoom: number;
	viewLeft: number;
	viewTop: number;
	pageTop: number;
	scrollHeight: number;
	taps: number;
	focused: string;
	values: { top: string; bottom: string };
	rects: { top: Rect; tap: Rect; bottom: Rect };
};
type Focus = {
	target: string;
	typing: boolean;
	event: string | null;
	inGesture: boolean;
};
type Keyboard = {
	focuses: Focus[];
	/** What held focus each time the keyboard went down. */
	drops: string[];
	up: boolean;
	isUp(): boolean;
};

/** iOS's keyboard rule, installed in the phone before any of conduit's code. */
function modelIosKeyboard() {
	const GESTURES = new Set([
		"touchend",
		"pointerup",
		"click",
		"mousedown",
		"mouseup",
	]);
	const typing = (element: Element | null) =>
		element instanceof HTMLTextAreaElement ||
		(element instanceof HTMLElement && element.isContentEditable) ||
		(element instanceof HTMLInputElement &&
			![
				"button",
				"checkbox",
				"radio",
				"range",
				"submit",
				"reset",
				"file",
				"hidden",
				"image",
				"color",
			].includes(element.type));
	const keyboard: Keyboard = {
		focuses: [],
		drops: [],
		up: false,
		// Focus on anything that takes no typing drops the keyboard.
		isUp: () => {
			if (!keyboard.up || typing(document.activeElement)) return keyboard.up;
			const held = document.activeElement;
			keyboard.drops.push(
				held instanceof HTMLElement
					? `held ${held.dataset["testid"] ?? (held.id || held.tagName)}`
					: String(held),
			);
			keyboard.up = false;
			return false;
		},
	};
	Object.assign(window, { __keyboard: keyboard });
	// Why a typing element lost focus: a blur call says who made it, a removal or inert ancestor says what.
	let blurredBy = "";
	const blur = HTMLElement.prototype.blur;
	HTMLElement.prototype.blur = function (this: HTMLElement) {
		if (this === document.activeElement)
			blurredBy = new Error().stack?.split("\n").slice(2, 5).join(" < ") ?? "";
		blur.call(this);
	};
	document.addEventListener(
		"focusout",
		(event) => {
			const left = event.target;
			if (!(left instanceof HTMLElement) || !typing(left)) return;
			const by = blurredBy;
			blurredBy = "";
			queueMicrotask(() =>
				keyboard.drops.push(
					`${Date.now()} focusout ${left.dataset["testid"] ?? left.tagName}: connected=${left.isConnected} inert=${!!left.closest("[inert]")} to=${(event.relatedTarget as HTMLElement | null)?.dataset?.["testid"] ?? "none"} blur=${by || "none"}`,
				),
			);
		},
		true,
	);
	const focus = HTMLElement.prototype.focus;
	HTMLElement.prototype.focus = function (
		this: HTMLElement,
		options?: FocusOptions,
	) {
		const event = window.event;
		const inGesture = !!event?.isTrusted && GESTURES.has(event.type);
		const wasUp = keyboard.isUp();
		focus.call(this, options);
		const took = document.activeElement === this && typing(this);
		if (took) keyboard.up = inGesture || wasUp;
		keyboard.focuses.push({
			target: this.dataset["testid"] ?? this.id ?? this.tagName,
			typing: typing(this),
			event: event?.type ?? null,
			inGesture,
		});
	};
	// A frame with no field focused drops it, as removing the focused input does on iOS.
	const watch = () => {
		keyboard.isUp();
		requestAnimationFrame(watch);
	};
	requestAnimationFrame(watch);
}

const codex = (frame: Record<string, unknown>) =>
	frame["type"] === "instances" && Array.isArray(frame["instances"])
		? (frame["instances"] as readonly { id: string; driver: string }[]).find(
				({ driver }) => driver === "codex",
			)
		: undefined;

test.use({
	startHarness: false,
	harnessOptions: { logLevel: "warn" },
	// A check that fails waits this long, not the whole test's time.
	actionTimeout: 10_000,
});

let executable = "";
let devServer: number | undefined;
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
});

test("the Browser's device checks: viewport switches show at once on the desktop, and the phone taps, types, pans its dock to the page's end and closes the tab @timed", async ({
	harness,
	page: desktop,
	browser,
}) => {
	// test-waits-allow timeout-override: two viewers, a dozen viewport changes and two dozen touches.
	test.setTimeout(300_000);
	mkdirSync(ARTIFACTS, { recursive: true });
	const serverLog = join(ARTIFACTS, "page.jsonl");
	writeFileSync(serverLog, "");
	const pagePath = join(harness.root, "devices.html");
	writeFileSync(pagePath, PAGE);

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
	// The usage read each viewer's sign-in starts replays its own trace.
	const mapPath = join(harness.root, "codex-trace-map.json");
	writeFileSync(
		mapPath,
		JSON.stringify({
			"*": usageTraceRoute(join(ARTIFACTS, "usage-capture.jsonl")),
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
	const account = codex(await control.waitFor((frame) => !!codex(frame)));
	if (!account) throw new Error("No Codex account");
	await codexModels(control, account.id);
	const sessionId = await control.createSession(
		"Devices",
		account.id,
		"codex",
		{
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "plan",
		},
	);

	// The session's dev server, started as the agent's shell would start it.
	const env: NodeJS.ProcessEnv = {
		...process.env,
		SERVER: DEV_SERVER,
		LOG: serverLog,
		PAGE: pagePath,
		CONDUIT_SESSION_ID: sessionId,
	};
	delete env["CODEX_THREAD_ID"];
	delete env["CONDUIT_OPENCODE_SESSION_ID"];
	const shell = spawn(
		"/bin/sh",
		["-c", `"${process.execPath}" -e "$SERVER" &`],
		{
			env,
			detached: true,
			stdio: ["ignore", "pipe", "inherit"],
		},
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
		control.rpc.OpenBrowserTab({ sessionId, target: { _tag: "server", port } }),
	);

	/** The page's latest report of itself. */
	const latest = () => {
		const last = rows<PageState>(serverLog).reduce<PageState | undefined>(
			(newest, row) => (newest && newest.at > row.at ? newest : row),
			undefined,
		);
		if (!last) throw new Error("The page has reported nothing");
		return last;
	};
	const results: {
		check: string;
		ok: boolean;
		ms: number;
		detail?: unknown;
		error?: string;
	}[] = [];
	const shots: string[] = [];
	// Rewritten after every check, so a run that times out still leaves what it saw.
	const report = () =>
		writeFileSync(
			join(ARTIFACTS, "report.json"),
			`${JSON.stringify({ bead: "conduit-test-6zn97", sessionId, tabId, results, screenshots: shots }, null, 2)}\n`,
		);
	const shoot = async (
		name: string,
		viewers: readonly (readonly [string, Page])[],
	) => {
		for (const [device, viewer] of viewers) {
			const path = join(
				ARTIFACTS,
				`${String(results.length).padStart(2, "0")}-${name}-${device}.png`,
			);
			await viewer.screenshot({ path });
			shots.push(path);
		}
	};
	/** Runs one check, records how it went, and keeps going, so one run reports every failure. */
	const check = async (
		name: string,
		viewers: readonly (readonly [string, Page])[],
		run: () => Promise<unknown>,
	) => {
		const start = Date.now();
		try {
			const detail = await run();
			results.push({ check: name, ok: true, ms: Date.now() - start, detail });
		} catch (error) {
			results.push({
				check: name,
				ok: false,
				ms: Date.now() - start,
				error: String(error).slice(0, 600),
			});
		}
		await shoot(name, viewers);
		report();
	};
	/** Milliseconds until `shown` holds, failing after SHOWN_MS. */
	const timeUntil = async (shown: () => Promise<boolean>) => {
		const start = Date.now();
		await expect.poll(shown, { timeout: SHOWN_MS, intervals: [50] }).toBe(true);
		return Date.now() - start;
	};
	/** The shown frame's width over its height, or 0 before one shows. */
	const aspect = async (frame: Locator) =>
		frame.evaluate((shown: HTMLImageElement | HTMLCanvasElement) => {
			// The dock shows a picture; the full view and pane draw one on a canvas, blank until then.
			const [width, height] =
				shown instanceof HTMLImageElement
					? [shown.naturalWidth, shown.naturalHeight]
					: shown
								.getContext("2d")
								?.getImageData(shown.width / 2, shown.height / 2, 1, 1).data[3]
						? [shown.width, shown.height]
						: [0, 0];
			return height > 0 ? width / height : 0;
		});
	const near = (a: number, b: number, within = 0.03) =>
		Math.abs(a - b) <= within * b;

	// The desktop opens the session's Browser in its pane.
	const desktopApp = new AppPage(desktop);
	const sessionUrl = `${harness.baseUrl}/s/${sessionId}?p=process-test`;
	await desktopApp.goto(sessionUrl);
	await desktop.getByTestId("views-rail-browser").click();
	const desktopFrame = desktop.getByTestId("browser-frame");
	const desktopSurface = desktop.getByTestId("browser-surface");
	await expect
		.poll(() => aspect(desktopFrame), { timeout: TIMEOUT })
		.toBeGreaterThan(0);
	const desktopOnly = [["desktop", desktop]] as const;
	/** The desktop pane's size, which Fill gives the page. */
	const paneSize = () =>
		desktopSurface.evaluate((surface) => ({
			width: surface.clientWidth,
			height: surface.clientHeight,
		}));
	const showsPane = async () => {
		const pane = await paneSize();
		const state = latest();
		return (
			Math.abs(state.innerWidth - pane.width) <= 2 &&
			Math.abs(state.innerHeight - pane.height) <= 2 &&
			near(await aspect(desktopFrame), pane.width / pane.height)
		);
	};
	const choose = async (item: RegExp) => {
		await desktop.getByTestId("browser-viewport").click();
		await desktop.getByRole("menuitemradio", { name: item }).click();
	};
	await check("desktop fills its pane", desktopOnly, () =>
		timeUntil(showsPane),
	);
	for (let round = 1; round <= 3; round++) {
		await check(
			`desktop switch ${round} to Phone shows at once`,
			desktopOnly,
			async () => {
				await choose(/^Phone/);
				return timeUntil(async () => {
					const state = latest();
					return (
						state.innerWidth === 390 &&
						state.innerHeight === 844 &&
						near(await aspect(desktopFrame), 390 / 844)
					);
				});
			},
		);
		await check(
			`desktop switch ${round} to Fill shows at once`,
			desktopOnly,
			async () => {
				await choose(/^Fill the pane/);
				return timeUntil(showsPane);
			},
		);
	}
	await check("desktop window resize shows at once", desktopOnly, async () => {
		await desktop.setViewportSize({ width: 1200, height: 800 });
		return timeUntil(showsPane);
	});
	await check(
		"desktop: a trackpad pinch zooms the page, and back out",
		desktopOnly,
		async () => {
			const box = await desktopFrame.boundingBox();
			if (!box) throw new Error("No frame shown");
			await desktop.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			// Chromium sends a trackpad pinch to the page as a wheel with ctrl held: here, zoom e^0.4.
			await desktop.keyboard.down("Control");
			await desktop.mouse.wheel(0, -40);
			await expect
				.poll(() => near(latest().zoom, Math.exp(0.4), 0.08))
				.toBe(true);
			const zoomed = latest().zoom;
			await desktop.mouse.wheel(0, 40);
			await desktop.keyboard.up("Control");
			await expect.poll(() => latest().zoom).toBeLessThan(1.02);
			return { zoomed };
		},
	);

	// The phone, with iOS's keyboard rule, opens the same session.
	const phoneContext = await browser.newContext({
		viewport: { width: 393, height: 852 },
		isMobile: true,
		hasTouch: true,
	});
	await phoneContext.addInitScript(modelIosKeyboard);
	const phone = await phoneContext.newPage();
	/** How long the full view's stream holds back each message, so a check can type before the full view has the keys. */
	let fullViewLag = 0;
	/** The full view's link, in bytes a millisecond. What it can't carry yet waits its turn, as on a relay. */
	let link = Number.POSITIVE_INFINITY;
	let linkFreeAt = 0;
	const slowFrames: number[] = [];
	/** The full view's stream to the daemon, for sending what the phone would. */
	let fullViewStream: { send: (message: string) => void } | undefined;
	await phone.routeWebSocket(/viewer=full/, (socket) => {
		const server = socket.connectToServer();
		fullViewStream = server;
		server.onMessage((message) => {
			const now = Date.now();
			const bytes = Buffer.byteLength(message);
			linkFreeAt = Math.max(linkFreeAt, now) + bytes / link;
			if (
				Number.isFinite(link) &&
				String(message).startsWith('{"_tag":"frame"')
			)
				slowFrames.push(bytes);
			setTimeout(
				() => socket.send(message),
				Math.max(fullViewLag, linkFreeAt - now),
			);
		});
	});
	const cdp = await phoneContext.newCDPSession(phone);
	const both = [
		["desktop", desktop],
		["phone", phone],
	] as const;
	const phoneOnly = [["phone", phone]] as const;
	/** A finger down at `at`, moved by `dy` in twelve steps, and lifted. */
	const finger = async (at: { x: number; y: number }, dy = 0) => {
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [at],
		});
		for (let step = 1; step <= 12 && dy !== 0; step++)
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: at.x, y: at.y + (dy * step) / 12 }],
			});
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
	};
	/** Two fingers `from` apart either side of `at`, spread or closed to `to` apart in twelve steps, and lifted. */
	const fingers = async (
		at: { x: number; y: number },
		from: number,
		to: number,
	) => {
		const pair = (apart: number) => [
			{ x: at.x - apart / 2, y: at.y, id: 0 },
			{ x: at.x + apart / 2, y: at.y, id: 1 },
		];
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: pair(from),
		});
		for (let step = 1; step <= 12; step++)
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: pair(from + ((to - from) * step) / 12),
			});
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
	};
	/** Where a page rect's middle shows on screen, in the frame `img`, as the page is zoomed. */
	const onScreen = async (img: Locator, rect: Rect) => {
		const box = await img.boundingBox();
		const { innerWidth, zoom, viewLeft, viewTop } = latest();
		if (!box) throw new Error("No frame shown");
		const scale = (box.width / innerWidth) * zoom;
		return {
			x: box.x + (rect.x + rect.width / 2 - viewLeft) * scale,
			y: box.y + (rect.y + rect.height / 2 - viewTop) * scale,
		};
	};
	const keyboard = () =>
		phone.evaluate(() => {
			const { focuses, isUp } = (window as unknown as { __keyboard: Keyboard })
				.__keyboard;
			return {
				focuses: [...focuses],
				drops: [
					...(window as unknown as { __keyboard: Keyboard }).__keyboard.drops,
				],
				up: isUp(),
				active:
					document.activeElement?.getAttribute("data-testid") ??
					document.activeElement?.tagName,
			};
		});
	const forgetFocuses = () =>
		phone.evaluate(() => {
			const { __keyboard } = window as unknown as { __keyboard: Keyboard };
			__keyboard.focuses.length = 0;
			__keyboard.drops.length = 0;
		});
	const phoneFrame = phone.getByTestId("browser-frame");
	const openFullView = async () => {
		await phone.getByTestId("session-bar-island-overflow").click();
		await phone.getByTestId("overflow-view-browser").click();
		await expect
			.poll(() => aspect(phoneFrame), { timeout: TIMEOUT })
			.toBeGreaterThan(0);
	};
	const phoneSurface = () =>
		phone.getByTestId("browser-surface").evaluate((surface) => ({
			width: surface.clientWidth,
			height: surface.clientHeight,
		}));
	const showsPhone = async () => {
		const surface = await phoneSurface();
		const state = latest();
		return (
			Math.abs(state.innerWidth - surface.width) <= 2 &&
			near(await aspect(desktopFrame), surface.width / surface.height)
		);
	};
	await new AppPage(phone).goto(sessionUrl);

	await check(
		"the phone's full view takes the tab, and the desktop shows it at once",
		both,
		async () => {
			await openFullView();
			return timeUntil(showsPhone);
		},
	);
	await check(
		"the desktop gets its size back at once when the phone leaves",
		both,
		async () => {
			await phone.getByTestId("browser-close").click();
			return timeUntil(showsPane);
		},
	);

	// The desktop leaves, so the phone alone sizes the tab.
	await desktop.goto("about:blank");
	await openFullView();
	await expect
		.poll(
			async () =>
				Math.abs(latest().innerWidth - (await phoneSurface()).width) <= 2,
		)
		.toBe(true);

	const tapCounter = async (img: Locator) => {
		const before = latest().taps;
		await finger(await onScreen(img, latest().rects.tap));
		await expect.poll(() => latest().taps).toBe(before + 1);
		// test-waits-allow real-wait: a tap that clicks twice shows its second click within this window.
		await phone.waitForTimeout(600);
		expect(latest().taps).toBe(before + 1);
		return { taps: latest().taps };
	};
	/** A tap on a field raises the keyboard inside the tap, and typing reaches the field. */
	const tapField = async (
		img: Locator,
		field: "top" | "bottom",
		text: string,
		early = false,
	) => {
		await forgetFocuses();
		const before = latest().values[field];
		const [atOnce, afterFocus] = early
			? [text.slice(0, 2), text.slice(2)]
			: ["", ""];
		fullViewLag = early ? 1500 : 0;
		await finger(await onScreen(img, latest().rects[field]));
		// Typing at once lands before the dock's stream hears the page focus the field.
		await phone.keyboard.type(atOnce);
		await expect.poll(() => latest().focused).toBe(field);
		if (early) {
			// test-waits-allow real-wait: the dock's stream hears the page focus the field, while the full view's lags behind.
			await phone.waitForTimeout(300);
			expect((await keyboard()).active, "the dock still holds the keys").toBe(
				"browser-dock-keys",
			);
			await phone.keyboard.type(afterFocus);
		}
		await expect(phone.getByTestId("browser-surface")).toBeVisible();
		await expect
			.poll(async () => (await keyboard()).active)
			.toBe("browser-keyboard");
		const shown = await keyboard();
		expect(
			shown.focuses.some((focus) => focus.typing && focus.inGesture),
			JSON.stringify(shown.focuses),
		).toBe(true);
		expect(
			shown.up,
			`the keyboard is up: ${JSON.stringify({ focuses: shown.focuses, drops: shown.drops })}`,
		).toBe(true);
		if (!early) await phone.keyboard.type(text);
		await expect.poll(() => latest().values[field]).toBe(before + text);
		fullViewLag = 0;
		return shown;
	};

	await check("full view: a tap on the counter counts once", phoneOnly, () =>
		tapCounter(phoneFrame),
	);
	await check(
		"full view: a tap on a field raises the keyboard, and typing reaches it",
		phoneOnly,
		() => tapField(phoneFrame, "top", "full"),
	);

	// Between the top field and the counter, so both stay in view at 1.5 times.
	const between = async () => {
		const [field, counter] = [
			await onScreen(phoneFrame, latest().rects.top),
			await onScreen(phoneFrame, latest().rects.tap),
		];
		return { x: (field.x + counter.x) / 2, y: (field.y + counter.y) / 2 };
	};
	await check(
		"full view: two fingers spreading zoom the page about the point between them",
		phoneOnly,
		async () => {
			const at = await between();
			await fingers(at, 100, 150);
			await expect.poll(() => near(latest().zoom, 1.5, 0.08)).toBe(true);
			const held = await between();
			expect(
				Math.hypot(held.x - at.x, held.y - at.y),
				"the point between the fingers stays under them",
			).toBeLessThan(12);
			return { zoom: latest().zoom, at, held };
		},
	);
	await check(
		"full view zoomed: a tap on the counter counts once",
		phoneOnly,
		() => tapCounter(phoneFrame),
	);
	await check(
		"full view zoomed: a tap on a field raises the keyboard, and typing reaches it",
		phoneOnly,
		() => tapField(phoneFrame, "top", "zoomed"),
	);
	await check(
		"full view zoomed: a pan moves the page by the finger's travel",
		phoneOnly,
		async () => {
			const { pageTop, zoom } = latest();
			const box = await phoneFrame.boundingBox();
			if (!box) throw new Error("No frame shown");
			await finger(
				{ x: box.x + box.width / 2, y: box.y + box.height / 2 },
				-90,
			);
			// The finger's travel in the zoomed page's own pixels.
			const travel = (90 * latest().innerWidth) / box.width / zoom;
			await expect
				.poll(() => near(latest().pageTop - pageTop, travel, 0.25))
				.toBe(true);
			return { moved: latest().pageTop - pageTop, travel };
		},
	);
	await check(
		"full view: two fingers closing zoom the page back out",
		phoneOnly,
		async () => {
			const box = await phoneFrame.boundingBox();
			if (!box) throw new Error("No frame shown");
			await fingers(
				{ x: box.x + box.width / 2, y: box.y + box.height / 2 },
				150,
				90,
			);
			await expect.poll(() => latest().zoom).toBeLessThan(1.02);
			return { zoom: latest().zoom };
		},
	);

	await check(
		"full view on a slow link: a fast pan's scroll stops as the finger lifts",
		phoneOnly,
		async () => {
			const box = await phoneFrame.boundingBox();
			if (!box) throw new Error("No frame shown");
			// The page back at its top, so the pan has room to scroll it.
			await finger(
				{ x: box.x + box.width / 2, y: box.y + box.height * 0.2 },
				box.height * 0.7,
			);
			await expect.poll(() => latest().scrollY).toBe(0);
			await phone.evaluate(() => {
				const shown: number[] = [];
				Object.assign(window, { __shown: shown });
				// The view paints each frame it is sent onto its canvas.
				const prototype = CanvasRenderingContext2D.prototype;
				prototype.drawImage = new Proxy(prototype.drawImage, {
					apply: (draw, context, args) => {
						shown.push(Date.now());
						return Reflect.apply(draw, context, args);
					},
				});
			});
			const stream = fullViewStream;
			if (!stream) throw new Error("No full view stream");
			const { innerWidth, innerHeight } = latest();
			const [distance, steps] = [200, 50];
			link = SLOW_LINK;
			try {
				const began = Date.now();
				for (let step = 1; step <= steps; step++) {
					stream.send(
						JSON.stringify({
							_tag: "wheel",
							x: innerWidth / 2,
							y: innerHeight / 2,
							deltaX: 0,
							deltaY: distance / steps,
							modifiers: { alt: false, ctrl: false, meta: false, shift: false },
						}),
					);
					// test-waits-allow real-wait: Safari reports a moving finger every 16ms.
					await phone.waitForTimeout(
						Math.max(0, began + step * 16 - Date.now()),
					);
				}
				const liftedAt = Date.now();
				await expect
					.poll(() => near(latest().scrollY, distance, 0.05), {
						timeout: 15_000,
					})
					.toBe(true);
				// test-waits-allow real-wait: frames of a scroll still landing show within this window.
				await phone.waitForTimeout(1_000);
				const shown = await phone.evaluate(
					() => (window as unknown as { __shown: number[] }).__shown,
				);
				const detail = {
					panMs: liftedAt - began,
					distance,
					moved: latest().scrollY,
					// The page reports its scroll 80ms after the last scroll event.
					landedMs: Math.round(latest().at - 80 - liftedAt),
					shownMs: (shown.at(-1) ?? liftedAt) - liftedAt,
					framesShown: shown.length,
				};
				expect(detail.landedMs, JSON.stringify(detail)).toBeLessThan(
					PAN_LANDS_MS,
				);
				expect(detail.shownMs, JSON.stringify(detail)).toBeLessThan(
					SLOW_TAP_MS,
				);
				return detail;
			} finally {
				link = Number.POSITIVE_INFINITY;
				linkFreeAt = 0;
				// Back at the top, where the dock's checks expect the page.
				await finger(
					{ x: box.x + box.width / 2, y: box.y + box.height * 0.2 },
					box.height * 0.7,
				);
				await expect.poll(() => latest().scrollY).toBe(0);
			}
		},
	);

	// Back to chat, where a tap on the floating player docks it.
	const dockFrame = phone.getByTestId("browser-player-frame");
	const dockPage = phone.getByTestId("browser-dock-page");
	const toDock = async () => {
		// A field tap that failed to open the full view leaves the phone in the dock already.
		if (await phone.getByTestId("browser-surface").isVisible())
			await phone.getByTestId("browser-close").click();
		if (!(await phone.getByTestId("browser-dock").isVisible()))
			await phone.getByTestId("browser-player-open").tap();
		await expect(phone.getByTestId("browser-dock")).toBeVisible();
		await expect.poll(() => aspect(dockFrame)).toBeGreaterThan(0);
	};
	await toDock();
	await check(
		"dock: the page's left and right edges show",
		phoneOnly,
		async () => {
			const [img, area] = await Promise.all([
				dockFrame.boundingBox(),
				dockPage.boundingBox(),
			]);
			if (!img || !area) throw new Error("No dock");
			expect(Math.abs(img.x - area.x)).toBeLessThanOrEqual(1);
			expect(Math.abs(img.width - area.width)).toBeLessThanOrEqual(1);
			return { img, area };
		},
	);
	await check(
		"dock: a tap on the counter counts once, and raises no keyboard",
		phoneOnly,
		async () => {
			await forgetFocuses();
			const counted = await tapCounter(dockFrame);
			const { focuses, up } = await keyboard();
			expect(
				focuses.filter((focus) => focus.typing),
				"no field took focus",
			).toEqual([]);
			expect(up).toBe(false);
			return counted;
		},
	);
	await check(
		"dock: a tap on a field opens the full view with the keyboard up, and typing at once reaches it",
		phoneOnly,
		() => tapField(dockFrame, "top", "dock", true),
	);
	await toDock();
	await check(
		"dock: a pan brings the page's end into view",
		phoneOnly,
		async () => {
			const area = await dockPage.boundingBox();
			if (!area) throw new Error("No dock");
			const middle = {
				x: area.x + area.width / 2,
				y: area.y + area.height * 0.75,
			};
			const atEnd = async () => {
				const state = latest();
				const bottom = await onScreen(dockFrame, state.rects.bottom);
				return (
					state.scrollY + state.innerHeight >= state.scrollHeight - 2 &&
					bottom.y > area.y &&
					bottom.y < area.y + area.height
				);
			};
			for (let swipe = 0; swipe < 12 && !(await atEnd()); swipe++) {
				await finger(middle, -area.height / 2);
				// test-waits-allow real-wait: the page's scroll lands after the swipe, before the next end check.
				await phone.waitForTimeout(300);
			}
			const state = latest();
			expect(
				state.scrollY + state.innerHeight,
				"the page scrolled to its end",
			).toBeGreaterThanOrEqual(state.scrollHeight - 2);
			const bottom = await onScreen(dockFrame, state.rects.bottom);
			expect(bottom.y, "the bottom field shows in the dock").toBeLessThan(
				area.y + area.height,
			);
			return { scrollY: state.scrollY, bottomOnScreen: bottom, area };
		},
	);
	await check(
		"dock: a tap on the bottom field opens the full view with the keyboard up, and typing reaches it",
		phoneOnly,
		() => tapField(dockFrame, "bottom", "end"),
	);

	await check(
		"full view on a slow link: a tap shows within a second while the page keeps moving",
		phoneOnly,
		async () => {
			if (!(await phone.getByTestId("browser-surface").isVisible()))
				await openFullView();
			/** The frame's colour away from the spinner. */
			const shade = () =>
				phoneFrame.evaluate((canvas: HTMLCanvasElement) => {
					const [red = 0, , blue = 0] =
						canvas
							.getContext("2d")
							?.getImageData(canvas.width * 0.1, canvas.height * 0.1, 1, 1)
							.data ?? [];
					return red > blue ? "red" : "blue";
				});
			writeFileSync(pagePath, SPIN);
			await Effect.runPromise(
				control.rpc.NavigateBrowserTab({
					tabId,
					navigation: { _tag: "reload" },
				}),
			);
			await expect.poll(shade, { timeout: TIMEOUT }).toBe("red");
			link = SLOW_LINK;
			const start = Date.now();
			try {
				// test-waits-allow real-wait: the moving page fills the slow link, as a scroll does, before the taps.
				await phone.waitForTimeout(3_000);
				const lags: number[] = [];
				for (const [taps, shown] of [
					[1, "blue"],
					[2, "red"],
					[3, "blue"],
				] as const) {
					const box = await phoneFrame.boundingBox();
					if (!box) throw new Error("No frame shown");
					await finger({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
					// The first page's last report counts its own taps.
					await expect
						.poll(() => (latest().event === "flip" ? latest().taps : 0))
						.toBe(taps);
					const tappedAt = latest().at;
					await expect
						.poll(shade, { timeout: 10 * SLOW_TAP_MS, intervals: [25] })
						.toBe(shown);
					lags.push(Date.now() - tappedAt);
				}
				const seconds = (Date.now() - start) / 1000;
				const detail = {
					lags,
					linkKBps: SLOW_LINK,
					framesSentPerSecond:
						Math.round((slowFrames.length / seconds) * 10) / 10,
					meanFrameKB:
						Math.round(
							slowFrames.reduce((sum, bytes) => sum + bytes, 0) /
								slowFrames.length /
								100,
						) / 10,
				};
				expect(Math.max(...lags), JSON.stringify(detail)).toBeLessThan(
					SLOW_TAP_MS,
				);
				return detail;
			} finally {
				link = Number.POSITIVE_INFINITY;
				linkFreeAt = 0;
			}
		},
	);
	await check(
		"the phone closes the tab from the tab count",
		phoneOnly,
		async () => {
			if (!(await phone.getByTestId("browser-surface").isVisible()))
				await openFullView();
			await phone.getByTestId("browser-tab-count").click();
			await phone.getByRole("menuitem", { name: "Close tab" }).click();
			await expect
				.poll(() =>
					Effect.runPromise(
						control.rpc.SubscribeBrowserTabs({}).pipe(
							Stream.runHead,
							Effect.map(Option.getOrThrow),
							Effect.map(({ tabs }) => tabs.some((tab) => tab.tabId === tabId)),
						),
					),
				)
				.toBe(false);
		},
	);
	await phoneContext.close();

	expect(results.filter((result) => !result.ok)).toEqual([]);
});
