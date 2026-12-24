// Exercise one application lifetime. Fail on local fallback, double delivery,
// stale replies, residual viewers or opening another app tab to switch hosts.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { Effect } from "effect";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { publishAlert } from "../../../src/lib/domain/project-services/Services/alerts.js";
import { fixtureRows } from "../../helpers/codex-app-server.js";
import {
	checkouts,
	openTab,
	publish,
	serveFiles,
} from "../helpers/environment-content.js";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";
import { AppPage } from "../page-objects/app.page.js";
import { PermissionPage } from "../page-objects/permission.page.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

test.use({
	...environmentOptions,
	projectFolders: true,
	workspaceJourney: true,
});
test.beforeEach(({ projectFolders }, info) => {
	if (projectFolders) checkouts(info);
});

async function deviceLogin(page: Page, info: TestInfo, id: string) {
	const target = page.getByLabel("Settings machine");
	const account = page
		.locator('[data-driver="codex"]')
		.filter({ hasText: "Same account" })
		.first();
	for (const [machine, dir] of [
		["local", "A"],
		[id, "B"],
	] as const) {
		await target.selectOption(machine);
		await page.getByTestId("add-instance-btn").click();
		await page.getByTestId("instance-form-driver-codex").click();
		await page.getByTestId("instance-form-name").fill("Same account");
		await page
			.getByTestId("instance-form-configdir")
			.fill(info.outputPath(dir, "codex"));
		await page.getByTestId("instance-form-save").click();
		await expect(account).toBeVisible();
	}
	await account.getByRole("button").first().click();
	// The actual Codex app-server replay is gated before login completion.
	const trace = resolve(
		"test/fixtures/codex-app-server-traces/login-device-code.jsonl",
	);
	const map = info.outputPath("trace-map.json");
	const gate = info.outputPath("login-gate");
	const done = fixtureRows("login-device-code").find(
		(r) => r.message?.method === "account/login/completed",
	);
	writeFileSync(gate, String(Number(done?.["at"]) - 1));
	writeFileSync(map, JSON.stringify({ "*": { "codex-login": { trace } } }));
	const vars = {
		NODE_ENV: "test",
		CONDUIT_TEST_CODEX_TRACE_MAP: map,
		CONDUIT_CODEX_APP_SERVER_TRACE_GATE: gate,
	};
	const previous = Object.keys(vars).map(
		(key) => [key, process.env[key]] as const,
	);
	Object.assign(process.env, vars);
	try {
		await page.getByTestId("codex-login-device-code").click();
		await expect(page.getByTestId("codex-login-code")).toHaveText("ABCD-EFGH");
		await target.selectOption("local");
		await account.getByRole("button").first().click();
		await expect(page.getByTestId("codex-auth-account")).toBeVisible();
		await expect(page.getByTestId("codex-login-code")).toHaveCount(0);
	} finally {
		writeFileSync(gate, String(Number.MAX_SAFE_INTEGER));
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("one app tab owns the whole journey across two machines", async ({
	page,
	isMobile,
	hosts: { a, b, local, remote, host, invite },
}, info) => {
	test.setTimeout(120_000);
	const sessionId = decodeURIComponent(a.projectUrl.slice(3));
	const log = recordEnvironment(page, local.origin, remote.origin);
	const errors: string[] = [];
	page.on("pageerror", (err) => errors.push(err.name));
	if (isMobile) {
		await host.goto(remote.origin);
		await signIn(host);
		await settings(host);
		await host
			.getByRole("checkbox", { name: "Allow interactive access" })
			.check();
		await page.goto(await invite());
		await signIn(page);
		await page.getByRole("button", { name: "Pair machine" }).tap();
		const remoteRow = page.getByTestId("paired-session");
		await remoteRow.tap({ timeout: 10000 });
		await expect(page).toHaveURL(/\/s\/[^?]+\?env=/);
		await expect(page.getByTestId("session-machine")).toHaveText(
			new URL(remote.origin).host,
		);
		const phone = new AppPage(page);
		await phone.sendMessage("Only on B from this phone");
		await expect(phone.messages).toContainText(
			"Hello, reply with just the word pong",
		);
		expect(log.count("A", "input.submit")).toBe(0);
		expect(log.count("B", "input.submit")).toBe(1);
		expect(page.context().pages()).toHaveLength(1);
		expect(new URL(page.url()).origin).toBe(local.origin);
		await page.screenshot({ path: info.outputPath("phone.png") });
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect(phone.messages).toHaveCount(0);
		await expect(
			page.getByText("Hello, reply with just the word pong"),
		).toHaveCount(0);
		expect(errors).toEqual([]);
		writeFileSync(
			info.outputPath("operations.json"),
			JSON.stringify(log.since(), null, 2),
		);
		await log.attach(info);
		return;
	}
	serveFiles(info, a, b);
	publish(b.eventsDbPath, sessionId);
	b.mock.holdRepliesUntilAnswered();
	await page.addInitScript((origin) => {
		if (window !== window.top) return;
		Object.defineProperty(navigator.serviceWorker, "getRegistration", {
			value: async () => ({
				pushManager: { getSubscription: async () => ({}) },
			}),
		});
		const remoteSockets = new Set<WebSocket>();
		window.addEventListener("attemptSave", () => {
			const rpc = [...remoteSockets].find(
				(s) => s.readyState === WebSocket.OPEN,
			);
			if (!rpc) throw new Error("Missing paired connection");
			rpc.send(
				JSON.stringify({
					_tag: "Request",
					id: "989898989",
					tag: "SetSessionTools",
					payload: { _tag: "SetSessionTools", enabled: false },
					headers: [],
				}),
			);
		});
		window.WebSocket = class extends WebSocket {
			private hold: string | undefined;
			override send(data: Parameters<WebSocket["send"]>[0]) {
				if (
					document.body?.dataset["stall"] &&
					typeof data === "string" &&
					data.startsWith("{")
				) {
					const request = JSON.parse(data);
					if (request.tag === "GetFileContent") this.hold = request.id;
				}
				super.send(data);
			}
			constructor(...args: ConstructorParameters<typeof WebSocket>) {
				super(...args);
				if (new URL(this.url).host !== new URL(origin).host) return;
				if (new URL(this.url).pathname !== "/rpc") return;
				remoteSockets.add(this);
				this.addEventListener("close", () => remoteSockets.delete(this));
				this.addEventListener("message", (event) => {
					if (typeof event.data !== "string" || !event.data.startsWith("{"))
						return;
					const response = JSON.parse(event.data);
					if (response._tag !== "Exit") return;
					if (response.requestId === "989898989") {
						event.stopImmediatePropagation();
						document.body.dataset["denial"] = event.data.includes(
							"environment-forbidden",
						)
							? "forbidden"
							: "unexpected";
						return;
					}
					if (!this.hold || response.requestId !== this.hold) return;
					event.stopImmediatePropagation();
					this.hold = undefined;
					document.body.dataset["held"] = "yes";
					window.addEventListener(
						"deliverOld",
						() =>
							this.dispatchEvent(
								new MessageEvent("message", { data: event.data }),
							),
						{ once: true },
					);
				});
			}
		};
	}, remote.origin);
	await host.goto(remote.origin);
	await signIn(host);
	const source = host.locator(`.session-item[data-session-id="${sessionId}"]`);
	const title = (
		await source.locator(".session-title-inner").innerText()
	).trim();
	await new SidebarPage(host).openContextMenu(sessionId);
	await host.getByTestId("session-ctx-archive").click();
	await expect(source).toHaveCount(0);
	await settings(host);
	const grant = async () => {
		for (const kind of ["interactive", "administrative"])
			await host
				.getByRole("checkbox", { name: `Allow ${kind} access` })
				.check();
		return invite();
	};
	await page.goto(await grant());
	await signIn(page);
	const pair = page.getByRole("button", { name: "Pair machine" });
	await pair.click();
	const origins = new Set([new URL(page.url()).origin]);
	page.on("framenavigated", (f) => {
		if (f === page.mainFrame()) origins.add(new URL(f.url()).origin);
	});
	let tabs = page.context().pages().length;
	page.context().on("page", () => tabs++);
	const single = () => {
		expect(tabs).toBe(1);
		expect([...origins]).toEqual([local.origin]);
		expect(errors).toEqual([]);
	};
	const actions = (operation: string) =>
		log.since().filter((e) => e.operation === operation && !e.background);
	const toolsEnabled = (h: typeof a) =>
		h.project.daemon.runPromise(
			Effect.gen(function* () {
				return (yield* (yield* DaemonSettings).get).sessionTools === true;
			}),
		);
	const accepted = async (operation: string, recipient = "B", n = 1) => {
		await expect
			.poll(
				() =>
					actions(operation)
						.filter((e) => e.event === "accepted")
						.map((e) => e.recipient),
				{ message: operation },
			)
			.toEqual(Array(n).fill(recipient));
		const replies = actions(operation).filter((e) => e.event === "accepted");
		expect(
			actions(operation)
				.filter((e) => e.event === "sent")
				.map((e) => [e.recipient, e.correlation]),
		).toEqual(replies.map((e) => [e.recipient, e.correlation]));
		single();
	};
	const here = page
		.locator(`[data-session-id="${sessionId}"]:not([data-environment])`)
		.first();
	const other = page.getByTestId("paired-session");
	const app = new AppPage(page);
	const dismiss = page.getByTestId("settings-close-btn");
	const files = page.getByTestId("views-rail-files");
	const pane = page.getByTestId("side-pane-files");
	const openFile = async () => {
		if (!(await pane.isVisible())) await files.click();
		await pane.locator('[data-path="same.txt"]').click();
	};
	try {
		await expect(
			page.getByRole("button", { name: / · Online/ }).first(),
		).toBeVisible();
		await page.keyboard.press("ControlOrMeta+k");
		const query = page.getByTestId("deep-search-input");
		await query.fill(title);
		await page.getByTestId("deep-search-include-archived").check();
		const hits = page.getByTestId("deep-search-result");
		await expect(hits).toHaveCount(2);
		await hits
			.filter({ has: page.getByTestId("session-archived-badge") })
			.click();
		await expect(page).toHaveURL(/\?env=/);
		const id = new URL(page.url()).searchParams.get("env");
		if (!id) throw new Error("Missing machine");
		await settings(page);
		await page.getByTestId("settings-tab-archived").click();
		await page.getByTestId("archived-unarchive").click();
		await expect(source).toBeVisible();
		await accepted("SetSessionArchived");
		await dismiss.click();
		await other.click();
		const photo = page.getByRole("img", { name: "paired.png" });
		const frame = page.locator('iframe[title="Remote report"]');
		await expect(photo).toHaveAttribute("src", /^blob:/);
		await expect(
			frame.contentFrame().getByText("Published on B"),
		).toBeVisible();
		await expect
			.poll(() => log.count("B", "SubscribeRecaps"))
			.toBeGreaterThan(0);
		expect(log.count("A", "SubscribeRecaps")).toBe(0);
		await expect(page.getByTestId("session-machine")).toHaveText(
			new URL(remote.origin).host,
		);
		await expect(other).toHaveAttribute("aria-current", "page");
		await page.screenshot({ path: info.outputPath("media.png") });
		await page
			.getByRole("button", { name: "New session on e2e-replay" })
			.click();
		await expect(page).toHaveURL(/\/draft\/[^?]+\?.*env=/);
		await page
			.locator("input[type=file]")
			.last()
			.setInputFiles({
				name: "paired.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("only on B"),
			});
		const remove = page.getByRole("button", { name: "Remove file paired.txt" });
		await expect(remove).toBeVisible();
		await accepted("AddDraftAttachment");
		await remove.click();
		await accepted("RemoveDraftAttachment");
		await app.sendMessage("Approve this change on B");
		await accepted("CreateSession");
		await new PermissionPage(page).clickAllow();
		await accepted("RespondPermission");
		await app.sendMessage("Follow up on B");
		await accepted("input.submit");
		const paired = page.locator(
			`[data-testid="paired-session"][data-session-id="${sessionId}"]`,
		);
		await page.getByTestId("views-rail-terminal").click();
		const terminal = page.locator("#terminal-panel");
		await terminal.locator(".xterm-helper-textarea").focus();
		await page.keyboard.insertText("printf 'REMOTE_%s\\n' ONLY");
		await page.keyboard.press("Enter");
		await expect(terminal.locator(".xterm-rows")).toContainText("REMOTE_ONLY");
		await accepted("CreatePty");
		await accepted("PtyInput", "B", 2);
		await openFile();
		await expect(pane.locator(".fv-content")).toContainText("checkout-B");
		await accepted("GetFileContent");
		await page.getByTestId("views-rail-diff").click();
		await expect(
			page.getByTestId("session-diff-file").filter({ hasText: "same.txt" }),
		).toBeVisible();
		const active = decodeURIComponent(new URL(page.url()).pathname.slice(3));
		const { target } = await openTab(active, b, "blue");
		await page.getByTestId("views-rail-browser").click();
		const toggle = page.getByTestId("browser-driver-toggle");
		await toggle.click();
		await expect(toggle).toHaveAttribute("data-driver", "user");
		await accepted("SetBrowserDriver");
		await page.getByTestId("browser-frame").click();
		await expect.poll(() => target.title()).toBe("clicked");
		await settings(page);
		await page.getByRole("switch", { name: "Toggle session tools" }).click();
		await accepted("SetSessionTools");
		await deviceLogin(page, info, id);
		await accepted("StartCodexLogin");
		await dismiss.click();
		await here.click();
		await expect(page).toHaveURL(local.origin + a.projectUrl);
		await b.project.daemon.runPromise(
			publishAlert({
				_tag: "alert",
				sessionId,
				alertId: "return-to-B",
				kind: "done",
			}),
		);
		await page
			.getByRole("status")
			.filter({ hasText: title })
			.getByRole("button", { name: "Open session", exact: true })
			.click();
		await expect(page).toHaveURL(`${local.origin + a.projectUrl}?env=${id}`);
		await expect(photo).toHaveAttribute("src", /^blob:/);
		await here.click();
		await paired.click();
		const before = log.count("B", "SubscribeShell");
		await b.restart();
		await expect
			.poll(() => log.count("B", "SubscribeShell"))
			.toBeGreaterThan(before);
		await expect(
			frame.contentFrame().getByText("Published on B"),
		).toBeVisible();
		await host.context().clearCookies();
		await host.goto(remote.origin);
		await signIn(host);
		await settings(host);
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await settings(page);
		const tools = page.getByRole("switch", { name: "Toggle session tools" });
		await expect(tools).toHaveAttribute("aria-checked", "true");
		await host
			.getByRole("checkbox", { name: "Administrative access", exact: true })
			.uncheck();
		await expect(tools).toHaveCount(0);
		await dismiss.click();
		await expect(app.input).toBeEditable();
		await expect(
			frame.contentFrame().getByText("Published on B"),
		).toBeVisible();
		const saved = await Promise.all([toolsEnabled(a), toolsEnabled(b)]);
		expect(saved).toEqual([false, true]);
		await page.evaluate(() => window.dispatchEvent(new Event("attemptSave")));
		await expect(page.locator("body")).toHaveAttribute(
			"data-denial",
			"forbidden",
		);
		expect(await Promise.all([toolsEnabled(a), toolsEnabled(b)])).toEqual(
			saved,
		);
		await page.evaluate(() => {
			document.body.dataset["stall"] = "yes";
		});
		await openFile();
		await expect(page.locator("body")).toHaveAttribute("data-held", "yes");
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect(other).toHaveCount(0);
		// A permission from the follow-up cannot leave a clickable title behind.
		// Allow the 160ms outro, well below the ordinary seven-second dismissal.
		await expect(page.locator("#toasts")).not.toContainText("needs approval", {
			timeout: 1000,
		});
		await expect(photo).toHaveCount(0);
		await expect(frame).toHaveCount(0);
		await expect
			.poll(() =>
				log
					.since()
					.filter((e) => e.recipient === "B")
					.reduce(
						(n, e) =>
							n + Number(e.event === "open") - Number(e.event === "close"),
						0,
					),
			)
			.toBe(0);
		await here.click();
		await expect(app.input).toBeEditable();
		await settings(page);
		await page.getByLabel("Paste invitation").fill(await grant());
		await page
			.getByRole("button", { name: "Add machine", exact: true })
			.click();
		await pair.click();
		await expect(paired).toHaveAttribute("data-environment", id);
		await dismiss.click();
		await paired.click();
		await expect(
			frame.contentFrame().getByText("Published on B"),
		).toBeVisible();
		await page.evaluate(() => {
			delete document.body.dataset["stall"];
			window.dispatchEvent(new Event("deliverOld"));
		});
		await expect(page.getByText("checkout-B")).toHaveCount(0);
		await expect(app.input).toBeEditable();
		await accepted("input.submit");
		expect(
			actions("SetSessionTools").map((e) => [e.recipient, e.event]),
		).toEqual([
			["B", "sent"],
			["B", "accepted"],
			["B", "sent"],
			["B", "denied"],
		]);
		expect(
			actions("AddInstance")
				.filter((e) => e.event === "accepted")
				.map((e) => e.recipient),
		).toEqual(["A", "B"]);
		for (const operation of ["page", "attachment"]) {
			const reads = actions(operation).filter((e) => e.event === "accepted");
			expect(reads.length).toBeGreaterThan(0);
			expect(reads.every((e) => e.recipient === "B")).toBe(true);
		}
		for (const operation of [
			"ListRecaps",
			"SubscribeRecaps",
			"GetResumePlan",
			"GetHeadBranches",
			"GetSessionAutoSettleOutlook",
		]) {
			const history = log
				.since()
				.filter((e) => e.operation === operation && e.recipient === "B");
			expect(
				history.some((e) => e.event === "accepted"),
				operation,
			).toBe(true);
			expect(
				history.filter((e) => e.event === "denied" || e.event === "failed"),
				operation,
			).toEqual([]);
		}
		expect(
			log
				.since()
				.filter(
					(e) =>
						e.event === "denied" &&
						!["SetSessionTools", "descriptor"].includes(e.operation),
				),
		).toEqual([]);
		await page.screenshot({ path: info.outputPath("repaired.png") });
		single();
	} finally {
		writeFileSync(
			info.outputPath("operations.json"),
			JSON.stringify(log.since(), null, 2),
		);
		await log.attach(info);
	}
});
