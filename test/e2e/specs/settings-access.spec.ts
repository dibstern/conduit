import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";

import { ProcessHarness } from "../../helpers/process-harness.js";
import { closeSettings } from "../helpers/settings.js";
import { AppPage } from "../page-objects/app.page.js";

// A stand-in for the tailscale CLI, so the test never changes the real
// tailnet. It answers the four commands conduit runs and keeps the Serve
// mapping in a file beside itself, so it survives a daemon restart.
const FAKE_TAILSCALE = `#!/bin/sh
state="$0.json"
case "$*" in
"status --json") echo '{"BackendState":"Running","Self":{"DNSName":"fake.tailnet.ts.net."},"CertDomains":["fake.tailnet.ts.net"]}' ;;
"serve status --json") cat "$state" 2>/dev/null || echo '{}' ;;
"serve --bg "*) printf '{"Web":{"fake.tailnet.ts.net:%s":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "\${3#--https=}" "$5" >"$state" ;;
"serve --https="*) rm -f "$state" ;;
*) exit 1 ;;
esac
`;

const test = base.extend<{
	harness: ProcessHarness;
	serviceEnvironment: {
		CONDUIT_SERVICE: string;
		CONDUIT_TAILSCALE_BIN: string;
	};
}>({
	serviceEnvironment: async ({ browserName: _browserName }, use, testInfo) => {
		const bin = testInfo.outputPath("tailscale");
		writeFileSync(bin, FAKE_TAILSCALE);
		chmodSync(bin, 0o755);
		await use({ CONDUIT_SERVICE: "1", CONDUIT_TAILSCALE_BIN: bin });
	},
	harness: [
		async ({ serviceEnvironment }, use, testInfo) => {
			const harness = ProcessHarness.create({
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			});
			try {
				await harness.restart({ startupTimeoutMs: 60_000, serviceEnvironment });
				await harness.requestRpc({
					_tag: "RemoveProject",
					slug: "process-test",
				});
				await use(harness);
			} finally {
				writeFileSync(testInfo.outputPath("daemon.log"), harness.logTail);
				await harness.dispose();
				harness.assertNoRunners();
			}
		},
		{ timeout: 120_000 },
	],
});

test.setTimeout(180_000);
test.use({ actionTimeout: 30_000 });

if (process.env["CONDUIT_E2E_SINGLE_PROCESS"] === "1") {
	test.use({
		launchOptions: { args: ["--single-process", "--in-process-gpu"] },
	});
}

async function openServerSettings(page: Page): Promise<void> {
	const listSettings = page.getByTestId("list-bar-settings");
	const sessionOverflow = page
		.getByTestId("session-bar-overflow")
		.or(page.getByTestId("session-bar-island-overflow"));
	await expect(listSettings.or(sessionOverflow).first()).toBeVisible();
	if (await listSettings.isVisible()) {
		await listSettings.click();
	} else {
		await sessionOverflow.click();
		await page.getByTestId("overflow-settings").click();
	}
	await page.getByTestId("settings-tab-server").click();
	await expect(page.getByTestId("server-access-settings")).toBeVisible();
}

test("Access toggles Tailscale Serve, keeps it across a restart, and shows read-only startup settings", async ({
	page,
	harness,
	serviceEnvironment,
}, testInfo) => {
	const initial = await harness.requestRpc({ _tag: "GetStatus" });
	expect(initial.tailscaleServeAvailable).toBe(true);
	expect(initial.tailscaleServeEnabled ?? false).toBe(false);
	await new AppPage(page).mountWithoutProjects(harness);
	await openServerSettings(page);
	const toggle = page
		.getByTestId("server-access-settings")
		.getByRole("switch", { name: "Toggle Tailscale Serve" });
	await expect(toggle).toHaveAttribute("aria-checked", "false");

	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	await expect(toggle).toBeEnabled();
	await expect(page.getByTestId("server-tailscale-error")).toHaveCount(0);
	const url = `https://fake.tailnet.ts.net:${initial.port}`;
	await expect(toggle).toContainText(url);
	const saved = await harness.requestRpc({ _tag: "GetStatus" });
	expect(saved.projects).toEqual([]);
	expect(saved.tailscaleServeEnabled).toBe(true);
	expect(saved.tailscaleServe).toEqual({ url });

	// Restart checks the stored choice; reload discards the browser snapshot.
	await closeSettings(page);
	await harness.shutdown();
	await harness.restart({
		keepPort: true,
		startupTimeoutMs: 60_000,
		serviceEnvironment,
		// The fixture removed the default project, so there is no project to probe.
		skipBrowserProbe: true,
	});
	expect((await harness.requestRpc({ _tag: "GetStatus" })).projects).toEqual(
		[],
	);
	await new AppPage(page).mountWithoutProjects(harness, async () => {
		await page.reload();
	});
	await openServerSettings(page);
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	await expect(toggle).toContainText(url);

	const startup = page.getByTestId("server-startup-settings");
	const disclosure = startup.getByRole("button", {
		name: "Set when conduit starts Port · host · HTTPS · more",
	});
	await expect(disclosure).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("server-startup-port")).toHaveCount(0);
	await disclosure.click();
	await expect(disclosure).toHaveAttribute("aria-expanded", "true");
	await expect(startup).toContainText(
		"Change these from the terminal, then restart.",
	);
	for (const [id, label, flag, value] of [
		["port", "Port", "--port", String(initial.port)],
		["host", "Host", "--host", initial.host],
		["https", "HTTPS", "--no-https", initial.tlsEnabled ? "On" : "Off"],
		[
			"login",
			"Start at login",
			"conduit service install",
			initial.supervised ? "Installed" : "Not installed",
		],
	] as const) {
		const row = page.getByTestId(`server-startup-${id}`);
		await expect(row).toContainText(label);
		await expect(row).toContainText(flag);
		await expect(row).toContainText(value);
		await expect(row.locator("input, select, textarea, button")).toHaveCount(0);
	}
	await expect(startup).not.toContainText("skip-permissions");
	await disclosure.evaluate((element) => element.blur());
	await startup.scrollIntoViewIfNeeded();
	const artifacts = resolve("test-results/settings-access");
	mkdirSync(artifacts, { recursive: true });
	const screenshot = await page.screenshot({
		path: resolve(artifacts, `${testInfo.project.name}-access.png`),
		animations: "disabled",
	});
	await testInfo.attach("settings-access", {
		body: screenshot,
		contentType: "image/png",
	});
});

test("Access shows who manages Serve, its verified origin, and why remote access closed", async ({
	page,
	harness,
	serviceEnvironment,
}, testInfo) => {
	const origin = "https://worker.example.ts.net";
	const statusFile = testInfo.outputPath("serve-status.json");
	const { port } = await harness.requestRpc({ _tag: "GetStatus" });
	const publish = (mapped: boolean) =>
		writeFileSync(
			statusFile,
			JSON.stringify({
				observedAt: new Date().toISOString(),
				status: {
					BackendState: "Running",
					Self: { DNSName: "worker.example.ts.net." },
					CertDomains: ["worker.example.ts.net"],
				},
				serve: mapped
					? {
							Foreground: {
								session: {
									TCP: { "443": { HTTPS: true } },
									Web: {
										"worker.example.ts.net:443": {
											Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } },
										},
									},
								},
							},
						}
					: {},
			}),
		);
	await harness.requestRpc({ _tag: "SetPin", pin: "4321" });
	await harness.shutdown();
	const config = resolve(harness.configDir, "daemon.json");
	writeFileSync(
		config,
		JSON.stringify({
			...JSON.parse(readFileSync(config, "utf8")),
			externalServe: { origin, statusFile },
		}),
	);
	publish(true);
	const bridge = setInterval(() => publish(true), 5000);
	try {
		await harness.restart({
			keepPort: true,
			startupTimeoutMs: 60_000,
			serviceEnvironment,
			skipBrowserProbe: true,
		});
		await page.request.post(`${harness.baseUrl}/auth`, {
			data: { pin: "4321" },
		});
		await new AppPage(page).mountWithoutProjects(harness);
		await openServerSettings(page);
		const row = page.getByTestId("external-serve");
		await expect(row).toContainText(origin);
		await expect(row).toContainText("Managed by a system service");
		await expect(
			page
				.getByTestId("server-access-settings")
				.getByRole("switch", { name: "Toggle Tailscale Serve" }),
		).toHaveCount(0);
		await testInfo.attach("external-serve", {
			body: await page.screenshot({ animations: "disabled" }),
			contentType: "image/png",
		});
	} finally {
		clearInterval(bridge);
	}
	publish(false);
	await expect
		.poll(
			async () =>
				(await harness.requestRpc({ _tag: "GetStatus" })).tailscaleServe,
		)
		.toHaveProperty("error");
	await closeSettings(page);
	await openServerSettings(page);
	await expect(page.getByTestId("external-serve")).toContainText(
		"Remote access is off. Tailscale Serve has no mapping",
	);
});
