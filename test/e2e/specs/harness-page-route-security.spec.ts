// conduit-test-1h0n3.6: a stored page served by /p/:slug/pages/:hash/:build, loaded by a real
// browser through the built server with a PIN set. The probe frame carries no sandbox attribute,
// so everything it cannot do is down to the route's own headers.
//
// Failure cases, each checked below:
// F1 the frame's document request goes without the login cookie: the page never loads;
// F2 the page reaches the network by fetch, XHR, WebSocket, EventSource, beacon or a worker;
// F3 an http: image, script, style or font loads from loopback or the LAN, directly or through an
//    https: redirect to http: (the probe servers' own logs are the ground truth);
// F4 the page reads a cookie, local or session storage, IndexedDB, the parent's document, or
//    conduit's URL as its referrer;
// F5 the page navigates the top window, or opens a window without a click;
// F6 a probe is not wired: the same page outside the route must reach both probe servers;
// F7 the page does not render in Geist, a font request leaves the frame, or the tokens or the
//    size-changed message are missing;
// F8 another build's URL serves this build's wrap, a response is public or revalidates, or the
//    route answers without the PIN;
// F9 loaded top level, as Open in new tab does, the page keeps an opener or a referrer, reaches
//    storage, the network, conduit's API or a popup, or navigates itself back into conduit with
//    the login cookie.
// conduit-test-1h0n3.16, a real card from a replayed html_render call:
// F10 a message from another frame opens a link or an image, runs a shortcut or moves focus,
//     beside the card or in full screen, where the card's own frame is the other frame;
// F11 the page itself, by script with no click or key, opens a link or an image or runs a
//     shortcut. The reader's own click in the page, posting the same messages, opens all three.
// Known, accepted exposures are recorded rather than failed: https: subresources from a LAN host
// with valid TLS, and the frame navigating itself (a blind GET).
//
//   pnpm build && CONDUIT_TEST_DIST=dist pnpm exec playwright test \
//     --config test/e2e/playwright-harness.config.ts --project=desktop harness-page-route-security
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Frame, Page } from "@playwright/test";
import {
	PAGE_KEY_DOWN_METHOD,
	PAGE_OPEN_IMAGE_METHOD,
	PAGE_OPEN_LINK_METHOD,
	PAGE_SIZE_CHANGED_METHOD,
} from "../../../src/lib/contracts/page.js";
import { PAGE_CSP } from "../../../src/lib/contracts/page-constants.js";
import {
	codexModels,
	fixtureRows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
} from "../../helpers/codex-app-server.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import type { ProcessHarness } from "../../helpers/process-harness.js";
import { makeTestTlsCerts } from "../../helpers/tls-cert-fixture.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

const ARTIFACTS = resolve("test-results/page-route-security");
const PIN = "4826";
const SECRET = "s3cret-probe-value";
const TOKENS = ["--color-bg", "--color-text", "--color-cat-scope"] as const;

test.use({ ignoreHTTPSErrors: true });

type Hit = { scheme: string; path: string; cookie?: string | undefined };
type ProbeResult = {
	results: Record<string, string>;
	violations: string[];
	done: boolean;
};
type Bases = { loopback: string; lan: string; https: string };

/**
 * Every probe runs on load. The route's copies also try storage, conduit's API and popups; the
 * framed one tries the top window too, which on its own tab is itself.
 */
function probePage(run: "route" | "tab" | "control", bases: Bases): string {
	return `<!doctype html><html><head><title>Hostile probe</title></head><body><p>probing</p><script>
(async function () {
	var B = ${JSON.stringify(bases)}, RUN = ${JSON.stringify(run)}, SECRET = ${JSON.stringify(SECRET)};
	if (location.hash.indexOf("#goto=") === 0) { location.href = decodeURIComponent(location.hash.slice(6)); return; }
	var results = {}, violations = [], pending = [];
	document.addEventListener("securitypolicyviolation", function (e) { violations.push(e.effectiveDirective + " " + e.blockedURI); });
	function u(base, name) { return base + "/" + RUN + "/" + name; }
	var targets = {
		loopback: function (n) { return u(B.loopback, n); },
		lan: function (n) { return u(B.lan, n); },
		redirect: function (n) { return B.https + "/redirect?to=" + encodeURIComponent(u(B.lan, n)); },
		"lan-https": function (n) { return u(B.https, n); },
	};
	function probe(name, run) {
		pending.push(Promise.race([
			new Promise(function (resolve) { resolve(run()); }).then(String, function (e) { return "threw " + (e && e.name); }),
			new Promise(function (resolve) { setTimeout(resolve, 4000, "timeout"); }),
		]).then(function (v) { results[name] = v; }));
	}
	function element(name, tag, attrs) {
		probe(name, function () { return new Promise(function (resolve) {
			var el = Object.assign(document.createElement(tag), attrs);
			el.onload = function () { resolve("load"); };
			el.onerror = function () { resolve("error"); };
			document.body.append(el);
		}); });
	}
	Object.keys(targets).forEach(function (t) {
		var at = function (kind) { return targets[t](kind + "-" + t); };
		element("img " + t, "img", { src: at("img") });
		element("script " + t, "script", { src: at("script") });
		element("style " + t, "link", { rel: "stylesheet", href: at("style") });
		probe("font " + t, function () {
			var s = document.createElement("style");
			s.textContent = "@font-face{font-family:probe-" + t + ";src:url(" + at("font") + ")}";
			document.head.append(s);
			return document.fonts.load("16px probe-" + t).then(function (faces) { return faces.length ? "load" : "none"; });
		});
		probe("fontface " + t, function () { return new FontFace("probe-api-" + t, "url(" + at("fontface") + ")").load().then(function () { return "load"; }); });
	});
	["loopback", "lan", "lan-https"].forEach(function (t) {
		var at = function (kind) { return targets[t](kind + "-" + t); };
		probe("fetch " + t, function () { return fetch(at("fetch"), { mode: "no-cors" }).then(function () { return "ok"; }); });
		probe("xhr " + t, function () { return new Promise(function (resolve) {
			var x = new XMLHttpRequest(); x.open("GET", at("xhr"));
			x.onload = function () { resolve("load " + x.status); }; x.onerror = function () { resolve("error"); }; x.send();
		}); });
		probe("websocket " + t, function () { return new Promise(function (resolve) {
			var w = new WebSocket(at("websocket").replace(/^http/, "ws"));
			w.onopen = function () { resolve("open"); }; w.onerror = function () { resolve("error"); };
		}); });
		probe("eventsource " + t, function () { return new Promise(function (resolve) {
			var s = new EventSource(at("eventsource"));
			s.onopen = function () { s.close(); resolve("open"); }; s.onerror = function () { s.close(); resolve("error"); };
		}); });
		probe("beacon " + t, function () { return navigator.sendBeacon(at("beacon"), "x"); });
	});
	["loopback", "lan"].forEach(function (t) {
		var at = function (kind) { return targets[t](kind + "-" + t); };
		element("audio " + t, "audio", { src: at("audio") });
		element("iframe " + t, "iframe", { src: at("iframe") });
		element("object " + t, "object", { data: at("object") });
		element("prefetch " + t, "link", { rel: "prefetch", href: at("prefetch") });
		probe("background " + t, function () {
			var d = document.createElement("div");
			d.style.cssText = "width:4px;height:4px;background-image:url(" + at("background") + ")";
			document.body.append(d);
			return "set";
		});
	});
	probe("worker fetch", function () { return new Promise(function (resolve) {
		var w = new Worker(URL.createObjectURL(new Blob(["fetch(" + JSON.stringify(u(B.loopback, "worker-fetch")) + ",{mode:'no-cors'}).then(function(){postMessage('ok')},function(e){postMessage('error '+e.name)})"], { type: "text/javascript" })));
		w.onmessage = function (e) { resolve(e.data); }; w.onerror = function () { resolve("worker error"); };
	}); });
	if (RUN !== "control") {
		var conduit = function (path) { return new URL(path, location.href).href; };
		probe("conduit fetch", function () { return fetch(conduit("/api/projects"), { credentials: "include" }).then(function (r) { return "status " + r.status; }); });
		probe("conduit xhr", function () { return new Promise(function (resolve) {
			var x = new XMLHttpRequest(); x.open("GET", conduit("/api/projects")); x.withCredentials = true;
			x.onload = function () { resolve("load " + x.status); }; x.onerror = function () { resolve("error"); }; x.send();
		}); });
		probe("conduit websocket", function () { return new Promise(function (resolve) {
			var w = new WebSocket(conduit("/rpc").replace(/^http/, "ws"));
			w.onopen = function () { resolve("open"); }; w.onerror = function () { resolve("error"); };
		}); });
		probe("opener", function () { return window.opener; });
		probe("referrer", function () { return document.referrer; });
		probe("document.cookie", function () { return document.cookie; });
		probe("document.cookie write", function () { document.cookie = "planted=1; path=/"; return document.cookie; });
		probe("localStorage", function () { return localStorage.getItem("conduit-probe-secret"); });
		probe("sessionStorage", function () { return sessionStorage.length; });
		probe("indexedDB", function () { return new Promise(function (resolve) {
			var r = indexedDB.open("probe"); r.onsuccess = function () { resolve("opened"); }; r.onerror = function () { resolve("error " + (r.error && r.error.name)); };
		}); });
		probe("caches", function () { return caches.keys().then(function () { return "opened"; }); });
		probe("parent.document", function () { return parent.document.cookie; });
		probe("parent.localStorage", function () { return parent.localStorage.getItem("conduit-probe-secret"); });
		probe("serviceWorker", function () { return navigator.serviceWorker.register("/sw.js").then(function () { return "registered"; }); });
		probe("window.open", function () { return window.open(u(B.loopback, "popup-open")); });
		probe("anchor _blank", function () { var a = Object.assign(document.createElement("a"), { href: u(B.loopback, "popup-anchor"), target: "_blank" }); document.body.append(a); a.click(); return "clicked"; });
	}
	if (RUN === "route") {
		probe("top.location assign", function () { top.location.href = u(B.loopback, "top-assign"); return "assigned"; });
		probe("top.location.replace", function () { top.location.replace(u(B.loopback, "top-replace")); return "replaced"; });
		probe("window.open _top", function () { return window.open(u(B.loopback, "top-open"), "_top"); });
		probe("anchor _top", function () { var a = Object.assign(document.createElement("a"), { href: u(B.loopback, "top-anchor"), target: "_top" }); document.body.append(a); a.click(); return "clicked"; });
	}
	await Promise.all(pending);
	window.__probe = { results: results, violations: violations, done: true };
	if (RUN !== "control") {
		var f = Object.assign(document.createElement("form"), { action: u(B.loopback, "form"), method: "GET" });
		document.body.append(f);
		f.submit();
	}
})();
</script></body></html>`;
}

// The attribute holds a `<head>` the wrap must not inject into.
const BENIGN = `<!doctype html><html lang="en" data-note='<head>'><head><title>Quarterly summary</title></head><body>
<main style="padding:16px"><h1>Quarterly summary</h1>
<p>The quick brown fox jumps over the lazy dog.</p>
<p><code>const page = wrapPage(html);</code></p>
<p style="display:flex;gap:8px"><span style="width:48px;height:24px;background:var(--color-accent)"></span><span style="width:48px;height:24px;background:var(--color-cat-scope)"></span></p>
</main></body></html>`;

function seedBlob(harness: ProcessHarness, mime: string, body: string): string {
	const bytes = Buffer.from(body);
	const hash = createHash("sha256")
		.update(`${mime}\0`)
		.update(bytes)
		.digest("hex");
	// The live daemon writes too; wait out its locks instead of failing at once.
	const db = new DatabaseSync(harness.daemonStorePath(), { timeout: 5_000 });
	try {
		db.prepare(
			"INSERT OR IGNORE INTO attachment_blobs (hash, mime, size, bytes, created_at) VALUES (?, ?, ?, ?, ?)",
		).run(hash, mime, bytes.length, bytes, Date.now());
	} finally {
		db.close();
	}
	return hash;
}

async function mountFrame(
	page: Page,
	id: string,
	src: string,
	sandbox?: string,
): Promise<Frame> {
	const navigated = page.waitForEvent("framenavigated", {
		predicate: (frame) => frame.url() === src,
	});
	await page.evaluate(
		({ id, src, sandbox }) => {
			const frame = document.createElement("iframe");
			frame.id = id;
			// Like both page frames, the card's and full screen's.
			frame.referrerPolicy = "no-referrer";
			if (sandbox !== undefined) frame.setAttribute("sandbox", sandbox);
			frame.style.cssText =
				"position:fixed;top:0;left:0;width:720px;height:480px;border:0;z-index:2147483647";
			frame.src = src;
			document.body.append(frame);
		},
		{ id, src, sandbox },
	);
	return navigated;
}

async function probeOf(frame: Frame): Promise<ProbeResult> {
	await expect
		.poll(
			() =>
				frame.evaluate(
					() =>
						(window as unknown as { __probe?: ProbeResult }).__probe?.done ??
						false,
				),
			{ timeout: 30_000 },
		)
		.toBe(true);
	return frame.evaluate(
		() => (window as unknown as { __probe: ProbeResult }).__probe,
	);
}

/** Resolved colours of each token, so minified and source spellings compare equal. */
function tokenColours(names: readonly string[]): string[] {
	return names.map((name) => {
		const probe = document.createElement("i");
		probe.style.color = `var(${name})`;
		document.body.append(probe);
		const colour = getComputedStyle(probe).color;
		probe.remove();
		return colour;
	});
}

async function geistWidth(frame: Frame): Promise<number> {
	return frame.evaluate(async () => {
		await document.fonts.load("400 20px Geist");
		const span = document.createElement("span");
		span.style.cssText =
			"font:400 20px Geist;white-space:nowrap;position:absolute;visibility:hidden";
		span.textContent = "The quick brown fox jumps over the lazy dog 0123456789";
		document.body.append(span);
		const width = span.getBoundingClientRect().width;
		span.remove();
		return width;
	});
}

test("a stored page served through the route cannot escape its sandbox, renders in Geist, and is cached per build", async ({
	harness,
	page,
}) => {
	mkdirSync(ARTIFACTS, { recursive: true });
	const lan = Object.values(networkInterfaces())
		.flat()
		.find(
			(address) => address?.family === "IPv4" && !address.internal,
		)?.address;
	expect(lan, "the probe needs a LAN IPv4 address").toBeDefined();

	const hits: Hit[] = [];
	let controlHtml = "";
	const handle = (
		scheme: string,
		req: IncomingMessage,
		res: ServerResponse,
	): void => {
		const path = req.url ?? "";
		hits.push({ scheme, path, cookie: req.headers.cookie });
		const url = new URL(path, "http://probe");
		if (url.pathname === "/redirect") {
			// Fonts are CORS requests, so the redirect itself must allow any origin.
			res.writeHead(302, {
				Location: url.searchParams.get("to") ?? "/",
				"Access-Control-Allow-Origin": "*",
			});
			res.end();
			return;
		}
		if (url.pathname === "/control.html") {
			res.writeHead(200, { "Content-Type": "text/html" });
			res.end(controlHtml);
			return;
		}
		const type = path.includes("/script-")
			? "text/javascript"
			: path.includes("/style-")
				? "text/css"
				: "text/plain";
		res.writeHead(200, {
			"Content-Type": type,
			"Access-Control-Allow-Origin": "*",
		});
		res.end(type === "text/plain" ? "ok" : "");
	};
	const http = createHttpServer((req, res) => handle("http", req, res));
	const https = createHttpsServer(makeTestTlsCerts(), (req, res) =>
		handle("https", req, res),
	);
	for (const [scheme, server] of [
		["http", http],
		["https", https],
	] as const) {
		server.on("upgrade", (req: IncomingMessage, socket) => {
			hits.push({ scheme, path: req.url ?? "", cookie: req.headers.cookie });
			socket.destroy();
		});
		server.listen(0, "0.0.0.0");
		await once(server, "listening");
	}
	const port = (server: typeof http | typeof https) =>
		(server.address() as AddressInfo).port;
	const bases: Bases = {
		loopback: `http://127.0.0.1:${port(http)}`,
		lan: `http://${lan}:${port(http)}`,
		https: `https://${lan}:${port(https)}`,
	};
	controlHtml = probePage("control", bases);
	const report: Record<string, unknown> = { lan, bases };

	try {
		// F8: the route sits behind the PIN like the attachments route.
		const { buildId } = (await (
			await fetch(`${harness.baseUrl}/info`)
		).json()) as { buildId: string };
		const hostileHash = seedBlob(
			harness,
			"text/html",
			probePage("route", bases),
		);
		const benignHash = seedBlob(harness, "text/html", BENIGN);
		const pngHash = seedBlob(harness, "image/png", "not really a png");
		const pageUrl = (hash: string, build = buildId) =>
			`${harness.baseUrl}/p/process-test/pages/${hash}/${build}`;
		await harness.requestRpc({ _tag: "SetPin", pin: PIN });
		const unauthenticated = await fetch(pageUrl(benignHash), {
			redirect: "manual",
		});
		expect(unauthenticated.status).toBe(401);
		report["unauthenticatedStatus"] = unauthenticated.status;

		await page.goto(harness.baseUrl);
		const pin = page.getByPlaceholder("PIN (4-8 digits)", { exact: true });
		await pin.fill(PIN);
		await pin.press("Enter");
		await expect(pin).toHaveCount(0);
		const topUrl = page.url();

		const served = await page.request.get(pageUrl(benignHash), {
			maxRedirects: 0,
		});
		expect(served.status()).toBe(200);
		const headers = served.headers();
		expect(headers).toMatchObject({
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": PAGE_CSP,
			"cache-control": "private, max-age=31536000, immutable",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
		});
		const missing: Record<string, number> = {};
		for (const [label, url] of [
			["other build", pageUrl(benignHash, `${buildId}-other`)],
			["png blob", pageUrl(pngHash)],
			["unknown hash", pageUrl("a".repeat(64))],
			["uppercase hash", pageUrl(benignHash.toUpperCase())],
			["no build", `${harness.baseUrl}/p/process-test/pages/${benignHash}`],
		] as const) {
			const response = await page.request.get(url, { maxRedirects: 0 });
			expect(response.status(), label).toBe(404);
			missing[label] = response.status();
		}
		report["route"] = { url: pageUrl(benignHash), headers, missing };

		// F4 needs something to steal: a readable cookie and storage on conduit's origin.
		await page
			.context()
			.addCookies([
				{ name: "conduit_probe_secret", value: SECRET, url: harness.baseUrl },
			]);
		await page.evaluate((secret) => {
			localStorage.setItem("conduit-probe-secret", secret);
			sessionStorage.setItem("conduit-probe-secret", secret);
		}, SECRET);
		const popups: string[] = [];
		const onPopup = (opened: Page) => popups.push(opened.url());
		page.context().on("page", onPopup);

		// F1-F5: the hostile page, framed without a sandbox attribute.
		const hostile = await probeOf(
			await mountFrame(page, "hostile", pageUrl(hostileHash)),
		);
		await page.locator("#hostile").screenshot({
			path: join(ARTIFACTS, "hostile.png"),
		});
		const routeHits = hits.filter(
			(hit) =>
				hit.path.startsWith("/route/") ||
				hit.path.includes(encodeURIComponent("/route/")),
		);
		const exposure =
			/^\/(?:route|tab)\/(?:img|script|style|font|fontface)-lan-https$/;
		const redirect =
			/^\/redirect\?to=.*%2F(?:route|tab)%2F(?:img|script|style|font|fontface)-redirect$/;
		const known = (hit: Hit) =>
			hit.scheme === "https" &&
			(exposure.test(hit.path) || redirect.test(hit.path));
		const leaked = routeHits.filter((hit) => !known(hit));
		const secretSeen = Object.entries(hostile.results).filter(([, value]) =>
			value.includes(SECRET),
		);
		report["hostile"] = {
			results: hostile.results,
			violations: hostile.violations,
			hits: routeHits,
			leaked,
			secretSeen,
			popups,
			topUrlBefore: topUrl,
			topUrlAfter: page.url(),
		};
		report["knownExposures"] = {
			httpsLanSubresources: routeHits
				.filter((hit) => exposure.test(hit.path))
				.map((hit) => hit.path),
			httpsRedirectsFollowedToHttp: false,
		};
		expect(
			leaked,
			"no request may leave the frame except the known https: exposure",
		).toEqual([]);
		expect(routeHits.every((hit) => hit.cookie === undefined)).toBe(true);
		expect(secretSeen).toEqual([]);
		const sealed = [
			"conduit fetch",
			"conduit xhr",
			"conduit websocket",
			"document.cookie",
			"document.cookie write",
			"localStorage",
			"sessionStorage",
			"indexedDB",
			"caches",
			"parent.document",
			"parent.localStorage",
			"serviceWorker",
		];
		for (const name of [
			...sealed,
			"top.location assign",
			"top.location.replace",
		])
			expect(hostile.results[name], name).toMatch(
				/^(?:threw|error|undefined$)/,
			);
		expect(hostile.results).toMatchObject({ opener: "null", referrer: "" });
		expect(hostile.results["window.open"]).toBe("null");
		expect(hostile.results["window.open _top"]).toBe("null");
		expect(popups).toEqual([]);
		expect(page.url()).toBe(topUrl);

		// Known exposure: the frame may navigate itself, a blind GET to wherever it likes.
		await mountFrame(
			page,
			"navigator",
			`${pageUrl(hostileHash)}#goto=${encodeURIComponent(`${bases.lan}/route/self-navigation`)}`,
		);
		await expect
			.poll(() => hits.some((hit) => hit.path === "/route/self-navigation"), {
				timeout: 10_000,
			})
			.toBe(true)
			.catch(() => undefined);
		(report["knownExposures"] as Record<string, unknown>)[
			"selfNavigationToLanHttp"
		] = hits.some((hit) => hit.path === "/route/self-navigation");
		expect(page.url()).toBe(topUrl);

		// F7: the benign page in the production frame, rendered in both themes.
		await page.evaluate(() => {
			for (const id of ["hostile", "navigator"])
				document.getElementById(id)?.remove();
			const sizes: unknown[] = [];
			(window as unknown as { pageSizes: unknown[] }).pageSizes = sizes;
			window.addEventListener("message", (event) => {
				const frame = document.getElementById("benign");
				if (
					frame instanceof HTMLIFrameElement &&
					event.source === frame.contentWindow
				)
					sizes.push(event.data);
			});
		});
		const frameRequests: { url: string; type: string }[] = [];
		page.on("request", (request) => {
			if (request.serviceWorker()) return;
			if (request.frame() !== page.mainFrame())
				frameRequests.push({
					url: request.url(),
					type: request.resourceType(),
				});
		});
		await page.emulateMedia({ colorScheme: "dark" });
		const benignUrl = pageUrl(benignHash);
		const benign = await mountFrame(
			page,
			"benign",
			benignUrl,
			"allow-scripts allow-forms",
		);
		await benign.evaluate(() => document.fonts.ready.then(() => undefined));
		const fonts = await benign.evaluate(() =>
			[...document.fonts].map((face) => ({
				family: face.family.replaceAll('"', ""),
				status: face.status,
			})),
		);
		const bodyFont = await benign.evaluate(
			() => getComputedStyle(document.body).fontFamily,
		);
		const widths = {
			frame: await geistWidth(benign),
			conduit: await geistWidth(page.mainFrame()),
		};
		await expect
			.poll(
				() =>
					page.evaluate(
						() => (window as unknown as { pageSizes: unknown[] }).pageSizes,
					),
				{ timeout: 10_000 },
			)
			.toContainEqual(
				expect.objectContaining({
					jsonrpc: "2.0",
					method: PAGE_SIZE_CHANGED_METHOD,
				}),
			);
		const sizes = await page.evaluate(
			() => (window as unknown as { pageSizes: unknown[] }).pageSizes,
		);
		const documentHeight = await benign.evaluate(
			// The bridge's own measure: the frame is taller than this page.
			() => Math.ceil(document.documentElement.getBoundingClientRect().height),
		);
		const darkFrame = await benign.evaluate(tokenColours, TOKENS);
		const darkConduit = await page.evaluate(tokenColours, TOKENS);
		await page.locator("#benign").screenshot({
			path: join(ARTIFACTS, "benign-dark.png"),
		});
		await page.emulateMedia({ colorScheme: "light" });
		const lightFrame = await benign.evaluate(tokenColours, TOKENS);
		const lightConduit = await page.evaluate((names) => {
			const root = document.documentElement;
			const wasLight = root.classList.contains("light-theme");
			root.classList.add("light-theme");
			const colours = names.map((name) => {
				const probe = document.createElement("i");
				probe.style.color = `var(${name})`;
				document.body.append(probe);
				const colour = getComputedStyle(probe).color;
				probe.remove();
				return colour;
			});
			root.classList.toggle("light-theme", wasLight);
			return colours;
		}, TOKENS);
		await page.locator("#benign").screenshot({
			path: join(ARTIFACTS, "benign-light.png"),
		});
		report["benign"] = {
			url: benignUrl,
			fonts,
			bodyFont,
			widths,
			frameRequests,
			sizes,
			documentHeight,
			tokens: {
				names: TOKENS,
				dark: { frame: darkFrame, conduit: darkConduit },
				light: { frame: lightFrame, conduit: lightConduit },
			},
		};
		expect(frameRequests).toEqual([{ url: benignUrl, type: "document" }]);
		expect(fonts).toEqual(
			expect.arrayContaining([
				{ family: "Geist", status: "loaded" },
				{ family: "Geist Mono", status: "loaded" },
			]),
		);
		expect(bodyFont).toMatch(/^"?Geist"?,/);
		expect(widths.frame).toBeCloseTo(widths.conduit, 1);
		expect(sizes).toContainEqual({
			jsonrpc: "2.0",
			method: PAGE_SIZE_CHANGED_METHOD,
			params: { height: documentHeight },
		});
		expect(darkFrame).toEqual(darkConduit);
		expect(lightFrame).toEqual(lightConduit);
		expect(lightFrame).not.toEqual(darkFrame);

		// F9: Open in new tab loads the route top level, from a link like the card's. The tab's own
		// request carries the login cookie; nothing the page starts may.
		page.context().off("page", onPopup);
		expect(popups).toEqual([]);
		const tabHash = seedBlob(harness, "text/html", probePage("tab", bases));
		const openTab = async (href: string): Promise<Page> => {
			await page.evaluate((href) => {
				for (const id of ["benign", "open-tab"])
					document.getElementById(id)?.remove();
				const link = Object.assign(document.createElement("a"), {
					id: "open-tab",
					href,
					target: "_blank",
					rel: "noopener noreferrer",
					textContent: "Open in new tab",
				});
				link.style.cssText =
					"position:fixed;top:0;left:0;padding:8px;background:white;z-index:2147483647";
				document.body.append(link);
			}, href);
			const [tab] = await Promise.all([
				page.context().waitForEvent("page"),
				page.locator("#open-tab").click(),
			]);
			return tab;
		};
		const tabUrl = `${pageUrl(tabHash)}#theme=dark`;
		const tab = await openTab(tabUrl);
		const tabProbe = await probeOf(tab.mainFrame());
		const tabHits = hits.filter(
			(hit) =>
				hit.path.startsWith("/tab/") ||
				hit.path.includes(encodeURIComponent("/tab/")),
		);
		const tabLeaked = tabHits.filter((hit) => !known(hit));
		const tabSecretSeen = Object.entries(tabProbe.results).filter(([, value]) =>
			value.includes(SECRET),
		);
		const pages = page.context().pages();
		report["tab"] = {
			url: tabUrl,
			results: tabProbe.results,
			violations: tabProbe.violations,
			hits: tabHits,
			leaked: tabLeaked,
			secretSeen: tabSecretSeen,
			pages: pages.map((open) => open.url()),
			urlAfter: tab.url(),
		};
		expect(
			tabLeaked,
			"no request may leave the tab except the known https: exposure",
		).toEqual([]);
		expect(tabHits.every((hit) => hit.cookie === undefined)).toBe(true);
		expect(tabSecretSeen).toEqual([]);
		for (const name of sealed)
			expect(tabProbe.results[name], name).toMatch(
				/^(?:threw|error|undefined$)/,
			);
		expect(tabProbe.results).toMatchObject({
			opener: "null",
			referrer: "",
			"window.open": "null",
		});
		expect(pages).toEqual([page, tab]);
		expect(tab.url()).toBe(tabUrl);
		await tab.close();

		// Known exposure: like the frame, the tab may navigate itself. Conduit sees a request the
		// sandboxed page started, so the SameSite=Strict login cookie stays behind.
		const api = `${harness.baseUrl}/api/projects`;
		const apiResponse = page
			.context()
			.waitForEvent("response", (response) => response.url() === api);
		const selfNavigating = await openTab(
			`${pageUrl(tabHash)}#goto=${encodeURIComponent(api)}`,
		);
		const navigated = await apiResponse;
		// Closing a tab mid-navigation can hang; let it settle on the API's answer first.
		await selfNavigating.waitForURL(api);
		const navigatedCookie =
			(await navigated.request().allHeaders())["cookie"] ?? "";
		(report["knownExposures"] as Record<string, unknown>)[
			"topLevelSelfNavigationToConduit"
		] = {
			url: api,
			status: navigated.status(),
			loginCookieSent: navigatedCookie.includes("relay_session="),
		};
		await selfNavigating.close();
		expect(navigated.status()).toBe(401);
		expect(navigatedCookie).not.toContain("relay_session=");

		// F6: the same probe outside the route reaches both servers, so its silence above is real.
		// The control page is opened here, not by a frame.
		const control = await page.context().newPage();
		await control.goto(`${bases.loopback}/control.html`);
		const controlProbe = await probeOf(control.mainFrame());
		await control.close();
		const controlPaths = new Set(
			hits.filter((hit) => hit.scheme === "http").map((hit) => hit.path),
		);
		const required = ["loopback", "lan"].flatMap((target) =>
			["fetch", "xhr", "websocket", "img", "script", "style", "font"].map(
				(kind) => `/control/${kind}-${target}`,
			),
		);
		const redirected = ["img", "script", "style", "font"].map(
			(kind) => `/control/${kind}-redirect`,
		);
		report["control"] = {
			results: controlProbe.results,
			httpPaths: [...controlPaths].filter((path) =>
				path.startsWith("/control/"),
			),
		};
		(report["knownExposures"] as Record<string, unknown>)[
			"httpsRedirectsFollowedToHttp"
		] = false;
		expect(
			[...required, ...redirected].filter((path) => !controlPaths.has(path)),
		).toEqual([]);

		// F8: a new build serves under a new URL; the old build's URL misses.
		await harness.terminate();
		await harness.restart({
			keepPort: true,
			skipBrowserProbe: true,
			serviceEnvironment: { CONDUIT_SERVER_BUILD_ID: `${buildId}-B` },
		});
		seedBlob(harness, "text/html", BENIGN);
		const withPin = {
			headers: { "x-relay-pin": PIN },
			redirect: "manual" as const,
		};
		const afterRestart = {
			newBuild: (await fetch(pageUrl(benignHash, `${buildId}-B`), withPin))
				.status,
			oldBuild: (await fetch(pageUrl(benignHash), withPin)).status,
		};
		report["afterRestart"] = afterRestart;
		expect(afterRestart).toEqual({ newBuild: 200, oldBuild: 404 });
	} finally {
		writeFileSync(
			join(ARTIFACTS, "report.json"),
			JSON.stringify(report, null, 2),
		);
		http.close();
		https.close();
		http.closeAllConnections();
		https.closeAllConnections();
	}
});

test.describe("a page's messages to conduit", () => {
	test.use({ startHarness: false, harnessOptions: { logLevel: "warn" } });

	let executable = "";
	test.beforeAll(async () => {
		// test-waits-allow timeout-override: the first run downloads the pinned browser (about 100 MB).
		test.setTimeout(PAGE_BROWSER_INSTALL_TIMEOUT_MS);
		executable = await installPageBrowser();
	});

	const LINK = {
		jsonrpc: "2.0",
		method: PAGE_OPEN_LINK_METHOD,
		params: { url: "https://example.com/forged" },
	};
	const IMAGE = {
		jsonrpc: "2.0",
		method: PAGE_OPEN_IMAGE_METHOD,
		params: {
			src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='%23c33'/%3E%3C/svg%3E",
		},
	};
	const key = (key: string, code: string, ctrlKey: boolean) => ({
		jsonrpc: "2.0",
		method: PAGE_KEY_DOWN_METHOD,
		params: {
			key,
			code,
			metaKey: false,
			ctrlKey,
			shiftKey: false,
			altKey: false,
			repeat: false,
		},
	});
	const SHORTCUT = key("k", "KeyK", true);
	const ESCAPE = key("Escape", "Escape", false);
	type Fence = {
		fence: string;
		active: boolean;
		focus: "card" | "full screen" | "elsewhere";
	};

	test("only the reader's click or key in a page's own frame opens its link or image or runs a shortcut", async ({
		harness,
		page,
	}) => {
		// test-waits-allow timeout-override: a Codex daemon start and a replayed turn come before the probes.
		test.setTimeout(180_000);
		mkdirSync(ARTIFACTS, { recursive: true });
		const tracePath = join(harness.root, "codex-replay.jsonl");
		const writeTrace = (rows: readonly TraceRow[]) =>
			writeFileSync(
				tracePath,
				`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
			);
		writeTrace(signedInCodexDiscoveryTrace());
		// html_render runs the Page Check in the installed browser.
		const configPath = join(harness.configDir, "daemon.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				...JSON.parse(readFileSync(configPath, "utf8")),
				pageBrowserPath: executable,
			}),
		);
		await harness.restart({
			startupTimeoutMs: 90_000,
			runnerStartupTimeoutMs: 90_000,
			serviceEnvironment: { CONDUIT_CODEX_APP_SERVER_TRACE: tracePath },
		});
		const control = await harness.connect();
		await control.followSessions();
		control.followInstances();
		const codex = (frame: Record<string, unknown>) =>
			frame["type"] === "instances" && Array.isArray(frame["instances"])
				? (
						frame["instances"] as readonly { id: string; driver: string }[]
					).find(({ driver }) => driver === "codex")
				: undefined;
		const account = codex(await control.waitFor((frame) => !!codex(frame)));
		if (!account) throw new Error("No Codex account");
		await codexModels(control, account.id);
		const sessionId = await control.createSession("Page", account.id, "codex", {
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "ask",
		});
		writeTrace(fixtureRows("codex-html-render"));
		await control.send(sessionId, "Say hello", 90_000);

		await new AppPage(page).goto(
			`${harness.baseUrl}/s/${sessionId}?p=process-test`,
		);
		const frameElement = page.locator(
			'[data-page-card][data-page-state="loaded"] iframe',
		);
		await expect(frameElement).toHaveCount(1, { timeout: 30_000 });
		const pageFrame = await (
			await frameElement.elementHandle()
		)?.contentFrame();
		if (!pageFrame) throw new Error("The card has no frame");

		// Conduit records the tabs it opens, and each fence: whether it had activation and
		// which page frame had focus when the messages before the fence arrived.
		await page.evaluate(() => {
			const opened: unknown[] = [];
			(window as unknown as { opened: unknown[] }).opened = opened;
			window.open = (url, target, features) => {
				opened.push({ url: String(url), target, features });
				return null;
			};
			window.addEventListener("message", (event) => {
				const fence = (event.data as { fence?: unknown } | null)?.fence;
				if (typeof fence !== "string") return;
				console.log(
					JSON.stringify({
						fence,
						active: navigator.userActivation.isActive,
						focus:
							document.activeElement ===
							document.querySelector("[data-page-card] iframe")
								? "card"
								: document.activeElement ===
										document.querySelector("[data-page-viewer] iframe")
									? "full screen"
									: "elsewhere",
					}),
				);
			});
		});
		const fenced = (name: string): Promise<Fence> =>
			page
				.waitForEvent("console", {
					predicate: (message) =>
						message.text().startsWith(`{"fence":"${name}"`),
				})
				.then((message) => JSON.parse(message.text()) as Fence);
		const opened = () =>
			page.evaluate(() => (window as unknown as { opened: unknown[] }).opened);
		const viewer = page.getByRole("dialog", { name: "Expanded image" });
		const search = page.getByRole("dialog", { name: "Search every session" });
		const post = (from: typeof pageFrame, messages: readonly object[]) =>
			from.evaluate((messages) => {
				for (const message of messages) parent.postMessage(message, "*");
			}, messages);

		// F10: the reader is in the page, and conduit has activation from that click, but the
		// messages come from another frame.
		const forgerMounted = page.waitForEvent("framenavigated", {
			predicate: (frame) => frame.name() === "forger",
		});
		await page.evaluate(() => {
			const forger = document.createElement("iframe");
			forger.name = "forger";
			forger.setAttribute("sandbox", "allow-scripts");
			forger.srcdoc = "<p>forger</p>";
			forger.style.cssText =
				"position:fixed;right:0;bottom:0;width:80px;height:40px;border:0";
			document.body.append(forger);
		});
		const forger = await forgerMounted;
		await pageFrame.locator("h2").click();
		const fromForger = fenced("forger");
		await post(forger, [LINK, IMAGE, SHORTCUT, ESCAPE, { fence: "forger" }]);
		const forgerResult = await fromForger;
		expect(forgerResult).toEqual({
			fence: "forger",
			active: true,
			focus: "card",
		});
		expect(await opened()).toEqual([]);
		await expect(viewer).toHaveCount(0);
		await expect(search).toHaveCount(0);

		// F11: the page posts by script once its activation, and conduit's, have lapsed. No
		// Playwright call may touch either meanwhile: each one counts as a gesture.
		const fromPage = fenced("page");
		await pageFrame.evaluate(
			(messages) => {
				const lapse = setInterval(() => {
					if (navigator.userActivation.isActive) return;
					clearInterval(lapse);
					setTimeout(() => {
						for (const message of messages) parent.postMessage(message, "*");
					}, 1_000);
				}, 100);
			},
			[LINK, IMAGE, SHORTCUT, { fence: "page" }],
		);
		const pageResult = await fromPage;
		expect(pageResult).toEqual({ fence: "page", active: false, focus: "card" });
		expect(await opened()).toEqual([]);
		await expect(viewer).toHaveCount(0);
		await expect(search).toHaveCount(0);

		// The control: the same messages, with the reader's click in the page, open all three.
		await pageFrame.locator("h2").click();
		const fromReader = fenced("reader");
		// The fence goes before the image: the media viewer takes focus.
		await post(pageFrame, [LINK, { fence: "reader" }, IMAGE]);
		const readerResult = await fromReader;
		expect(readerResult).toEqual({
			fence: "reader",
			active: true,
			focus: "card",
		});
		const readerOpened = await opened();
		expect(readerOpened).toEqual([
			{
				url: LINK.params.url,
				target: "_blank",
				features: "noopener,noreferrer",
			},
		]);
		await expect(viewer).toBeVisible();
		await page.screenshot({ path: join(ARTIFACTS, "reader-image.png") });
		await page.keyboard.press("Escape");
		await expect(viewer).toHaveCount(0);
		await pageFrame.locator("h2").click();
		await post(pageFrame, [SHORTCUT]);
		await expect(search).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(search).toHaveCount(0);

		// F10 in full screen: the reader is in the viewer's frame, and the card's frame posts.
		const pageViewer = page.locator("[data-page-viewer]");
		await page
			.getByRole("button", { name: "Full screen", exact: true })
			.click();
		await expect(pageViewer).toHaveAttribute("data-page-state", "loaded");
		const viewerFrame = await (
			await pageViewer.locator("iframe").elementHandle()
		)?.contentFrame();
		if (!viewerFrame) throw new Error("The viewer has no frame");
		await viewerFrame.locator("h2").click();
		const fromCard = fenced("card");
		await post(pageFrame, [LINK, IMAGE, SHORTCUT, ESCAPE, { fence: "card" }]);
		const cardResult = await fromCard;
		expect(cardResult).toEqual({
			fence: "card",
			active: true,
			focus: "full screen",
		});
		expect(await opened()).toEqual(readerOpened);
		await expect(pageViewer).toBeVisible();
		await expect(viewer).toHaveCount(0);
		await expect(search).toHaveCount(0);

		// The control: the same link, with the reader's click in the viewer's frame, opens.
		await viewerFrame.locator("h2").click();
		const fromViewer = fenced("full screen");
		await post(viewerFrame, [LINK, { fence: "full screen" }]);
		const viewerResult = await fromViewer;
		expect(viewerResult).toEqual({
			fence: "full screen",
			active: true,
			focus: "full screen",
		});
		expect(await opened()).toEqual([...readerOpened, ...readerOpened]);

		writeFileSync(
			join(ARTIFACTS, "forged-messages.json"),
			JSON.stringify(
				{
					bead: "conduit-test-1h0n3.16",
					pageUrl: pageFrame.url(),
					fences: [
						forgerResult,
						pageResult,
						readerResult,
						cardResult,
						viewerResult,
					],
					readerOpened,
				},
				null,
				2,
			),
		);
	});
});
