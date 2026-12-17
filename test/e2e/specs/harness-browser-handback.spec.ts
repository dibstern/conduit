// The Browser end to end (6zn97.23): a built daemon with a PIN, replayed Codex 0.172.0 opening its
// session's dev server in a Browser Tab, and a desktop and a phone watching it live. The user takes
// control on the desktop, types into the page's field and hands back; Codex then fills and submits
// the form, and the user takes the tab again before Codex's later acts.
//
// Failure cases: the tab stream accepts a viewer without conduit's login; either viewport misses
// the tab or its frame; the switch does not reach the other viewport; typed text never reaches the
// dev server's page; hand-back leaves the tab with the user, or the act after it fails; the agent
// acts while the user drives. The snapshot's consoleErrors go unasserted: the focus binding's noise
// there is 6zn97.22's to fix.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Page } from "@playwright/test";
import { Effect, Option, Schema, Stream } from "effect";
import { WebSocket } from "ws";
import { BROWSER_STREAM_PATH } from "../../../src/lib/contracts/browser.js";
import type { AppServerTraceReport } from "../../../src/lib/provider/codex/app-server/trace-player.js";
import type { HistoryMessagePart } from "../../../src/lib/shared-types.js";
import {
	codexModels,
	fixtureRows,
	rows,
	signedInCodexDiscoveryTrace,
	type TraceRow,
	usageTraceRoute,
} from "../../helpers/codex-app-server.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

const PIN = "4826";
const TIMEOUT = 90_000;
const ARTIFACTS = resolve("test-results/browser-handback");
const acts = fixtureRows("codex-browser-acts");
// The acts recording's guestbook, its field laid over the middle of the page and clear of the
// heading, button and link, and every edit sent home so the server logs what reached the page.
const DEV_SERVER = `const fs = require("node:fs");
const log = (entry) => fs.appendFileSync(process.env.LOG, JSON.stringify(entry) + "\\n");
const form = '<!doctype html><title>Guestbook</title><style>input { position: fixed; left: 5%; top: 40%; width: 90%; height: 25%; font-size: 40px }</style><h1>Guestbook</h1><form method="post" action="/signed"><label>Name <input name="name"></label> <button>Sign</button></form><p><a href="/about">About</a></p><script>document.querySelector("input").addEventListener("input", (event) => fetch("/typed?value=" + encodeURIComponent(event.target.value)));</script>';
const server = require("node:http").createServer((req, res) => {
	const url = new URL(req.url, "http://localhost");
	if (url.pathname === "/typed") {
		log({ typed: url.searchParams.get("value") });
		return res.end();
	}
	res.setHeader("content-type", "text/html");
	if (url.pathname === "/signed") {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		return req.on("end", () => {
			const name = new URLSearchParams(body).get("name");
			log({ signed: name });
			res.end('<!doctype html><title>Signed</title><output>Thanks, ' + name + '</output>');
		});
	}
	res.end(url.pathname === "/about" ? '<!doctype html><title>About</title><p>About</p>' : form);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

const decodeReply = Schema.decodeUnknownSync(
	Schema.Struct({
		success: Schema.Boolean,
		contentItems: Schema.Array(Schema.Struct({ text: Schema.String })),
	}),
);

const codex = (frame: Record<string, unknown>) =>
	frame["type"] === "instances" && Array.isArray(frame["instances"])
		? (frame["instances"] as readonly { id: string; driver: string }[]).find(
				({ driver }) => driver === "codex",
			)
		: undefined;

test.use({ startHarness: false, harnessOptions: { logLevel: "warn" } });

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

test("the user takes the agent's Browser Tab on a PIN-locked daemon, types into the dev server's page and hands back, watched live on desktop and phone", async ({
	harness,
	page: desktop,
	browser,
}) => {
	// test-waits-allow timeout-override: one replayed Run of fifteen browser calls, eight approvals and two viewers.
	test.setTimeout(300_000);
	mkdirSync(ARTIFACTS, { recursive: true });
	const reportPath = join(ARTIFACTS, "trace-report.jsonl");
	const capturePath = join(ARTIFACTS, "capture.jsonl");
	const serverLog = join(ARTIFACTS, "dev-server.jsonl");
	for (const path of [reportPath, capturePath, serverLog])
		writeFileSync(path, "");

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
	const writeTrace = (trace: readonly TraceRow[]) =>
		writeFileSync(
			tracePath,
			`${trace.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
	writeTrace(signedInCodexDiscoveryTrace());
	// The usage read each viewer's sign-in starts replays its own trace, not the session's.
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
			CONDUIT_CODEX_APP_SERVER_CAPTURE: capturePath,
			CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: reportPath,
			CONDUIT_TEST_CODEX_TRACE_MAP: mapPath,
		},
	});
	await harness.requestRpc({ _tag: "SetPin", pin: PIN });
	// The test's own client signs in with the PIN's header; the viewers below with the login page.
	const control = await harness.connect();
	await control.followSessions();
	control.followInstances();
	const account = codex(await control.waitFor((frame) => !!codex(frame)));
	if (!account) throw new Error("No Codex account");
	await codexModels(control, account.id);
	const sessionId = await control.createSession(
		"Browser",
		account.id,
		"codex",
		{
			modelId: "gpt-6.1-sol",
			contextWindow: "",
			permissionMode: "plan",
		},
	);

	// The session's dev server, started the way the agent's shell would, outside this test's session.
	const env: NodeJS.ProcessEnv = {
		...process.env,
		SERVER: DEV_SERVER,
		LOG: serverLog,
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
	const logged = () => rows<{ typed?: string; signed?: string }>(serverLog);

	// Codex's recorded Run, its port 4173 now the dev server's.
	writeTrace(
		acts.map(
			(row) =>
				JSON.parse(
					JSON.stringify(row)
						.replaceAll('"port":4173', `"port":${port}`)
						.replaceAll("localhost:4173", `localhost:${port}`),
				) as TraceRow,
		),
	);
	const turn = control.send(
		sessionId,
		"Open my dev server and sign the guestbook",
		TIMEOUT,
	);
	const asks = new Set<unknown>();
	const nextAsk = async () => {
		const request = await control.waitFor(
			(frame) =>
				frame["type"] === "permission_pending" &&
				frame["sessionId"] === sessionId &&
				!asks.has(frame["requestId"]),
			0,
			TIMEOUT,
		);
		asks.add(request["requestId"]);
		return request;
	};
	// Codex opened the tab and read it, and now asks to type into the field.
	const firstAct = await nextAsk();
	const tab = await Effect.runPromise(
		control.rpc.SubscribeBrowserTabs({}).pipe(
			Stream.map(({ tabs }) =>
				tabs.find((entry) => entry.sessionId === sessionId),
			),
			Stream.filter((entry) => entry !== undefined),
			Stream.runHead,
			Effect.map(Option.getOrThrow),
		),
	);

	// Without conduit's login, the tab stream refuses a viewer.
	const stranger = await new Promise<string>((done) => {
		const ws = new WebSocket(
			`${harness.baseUrl.replace("http", "ws")}${BROWSER_STREAM_PATH}?tabId=${tab.tabId}&viewer=full`,
		);
		ws.once("open", () => {
			ws.close();
			done("opened");
		});
		ws.once("unexpected-response", (_request, response) =>
			done(`HTTP ${response.statusCode}`),
		);
		ws.once("error", (error) => done(error.message));
	});
	expect(stranger).not.toBe("opened");

	// Both viewports sign in with the PIN and open the session's Browser.
	const phoneContext = await browser.newContext({
		viewport: { width: 393, height: 852 },
		isMobile: true,
		hasTouch: true,
	});
	const phone = await phoneContext.newPage();
	const sessionUrl = `${harness.baseUrl}/s/${sessionId}?p=process-test`;
	for (const viewer of [desktop, phone]) {
		await viewer.goto(harness.baseUrl);
		const pin = viewer.getByPlaceholder("PIN (4-8 digits)", { exact: true });
		await pin.fill(PIN);
		await pin.press("Enter");
		await expect(pin).toHaveCount(0);
		await new AppPage(viewer).goto(sessionUrl);
	}
	await desktop.getByTestId("views-rail-browser").click();
	await phone.getByTestId("session-bar-island-overflow").click();
	await phone.getByTestId("overflow-view-browser").click();
	/** What each viewer has drawn, or "" while its canvas is still blank. */
	const frames = () =>
		Promise.all(
			[desktop, phone].map((viewer) =>
				viewer
					.getByTestId("browser-frame")
					.evaluate((canvas: HTMLCanvasElement) =>
						canvas
							.getContext("2d")
							?.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3]
							? canvas.toDataURL()
							: "",
					),
			),
		);
	await expect.poll(async () => (await frames()).includes("")).toBe(false);

	const shots: string[] = [];
	const transitions: { step: string; driver: string }[] = [];
	const toggle = (viewer: Page) => viewer.getByTestId("browser-driver-toggle");
	/** Both viewports show `driver` driving; screenshots of each. */
	const settle = async (step: string, driver: "agent" | "user") => {
		for (const viewer of [desktop, phone])
			await expect(toggle(viewer)).toHaveAttribute("data-driver", driver);
		transitions.push({ step, driver });
		for (const [name, viewer] of [
			["desktop", desktop],
			["phone", phone],
		] as const) {
			const path = join(ARTIFACTS, `${step}-${name}.png`);
			await viewer.screenshot({ path });
			shots.push(path);
		}
	};
	await settle("1-agent-driving", "agent");

	// The user takes control on the desktop and types into the page's field.
	await toggle(desktop).click();
	await settle("2-you-driving", "user");
	const before = await frames();
	const box = await desktop.getByTestId("browser-frame").boundingBox();
	if (!box) throw new Error("No frame on the desktop");
	await desktop.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await desktop.keyboard.type("Grace");
	const typedOnPage = () =>
		logged().flatMap(({ typed }) => (typed ? [typed] : []));
	await expect.poll(typedOnPage).toContain("Grace");
	// Both viewers show the typing: a new decoded frame on each.
	await expect
		.poll(async () =>
			(await frames()).every((src, i) => src !== "" && src !== before[i]),
		)
		.toBe(true);
	await expect(toggle(desktop)).toContainText("Hand back to Codex");
	await settle("3-you-typed", "user");

	await toggle(desktop).click();
	await settle("4-handed-back", "agent");

	// Codex fills and submits the form, reads the result, and acts on; the user takes the tab
	// again before its seventh ask.
	await control.answerApproval(firstAct, "allow");
	for (let ask = 2; ask <= 8; ask++) {
		const request = await nextAsk();
		if (ask === 7) {
			await toggle(desktop).click();
			await settle("5-you-retook", "user");
		}
		await control.answerApproval(request, "allow");
	}
	// The last wait is for text that never shows; Stop ends it.
	await control.waitFor(
		(frame) =>
			frame["type"] === "session_detail" &&
			frame["sessionId"] === sessionId &&
			(frame["item"] as { part?: HistoryMessagePart } | undefined)?.part
				?.callID === "call_act_15",
		0,
		TIMEOUT,
	);
	await Effect.runPromise(
		control.rpc.CancelSession({ sessionId, commandId: randomUUID() }),
	);
	await turn;
	await settle("6-after-run", "user");
	await phoneContext.close();

	const captured = rows<TraceRow>(capturePath);
	const replies = acts.flatMap((row) =>
		row.dir === "in" && row.message?.method === "item/tool/call"
			? [
					decodeReply(
						captured.find(
							(out) =>
								out.dir === "out" &&
								out.message?.method === undefined &&
								out.message?.id === row.message?.id,
						)?.message?.result,
					),
				]
			: [],
	);
	const texts = replies.map(({ contentItems }) => contentItems[0]?.text ?? "");
	const ok = (index: number) => {
		expect(replies[index]?.success, texts[index]).toBe(true);
		return JSON.parse(texts[index] ?? "{}");
	};
	// After hand-back, Codex's type and click run, and it reads back what it signed.
	expect(ok(0).tabId).toBe(tab.tabId);
	ok(2);
	expect(ok(3).url).toBe(`http://localhost:${port}/signed`);
	ok(4);
	expect(ok(5).value).toBe("Thanks, Ada");
	// Once the user retook the tab, Codex's act, navigate and evaluate did not run.
	for (const [index, tool] of [
		[10, "browser_act"],
		[11, "browser_navigate"],
		[12, "browser_evaluate"],
	] as const) {
		expect(replies[index]?.success).toBe(false);
		expect(texts[index]).toBe(
			`The user is driving this tab, so ${tool} did not run. browser_status says who drives.`,
		);
	}
	// The user's typing reached the page, and Codex's fill replaced it before it signed.
	const typed = typedOnPage();
	expect(typed).toContain("Ada");
	expect(logged().flatMap(({ signed }) => (signed ? [signed] : []))).toEqual([
		"Ada",
	]);

	await harness.dispose();
	const reports = rows<AppServerTraceReport>(reportPath);
	expect(reports.length).toBeGreaterThan(0);
	for (const report of reports) {
		expect(report.consumed).toBe(report.total);
		expect(report.mismatches).toEqual([]);
	}
	writeFileSync(
		join(ARTIFACTS, "evidence.json"),
		`${JSON.stringify(
			{
				bead: "conduit-test-6zn97.23",
				sessionId,
				tabId: tab.tabId,
				strangerStream: stranger,
				transitions,
				typedOnPage: typed,
				signed: logged().flatMap(({ signed }) => (signed ? [signed] : [])),
				replies: texts,
				approvals: asks.size,
				screenshots: shots,
			},
			null,
			2,
		)}\n`,
	);
});
