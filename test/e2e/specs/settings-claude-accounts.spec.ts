import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { Result as Either } from "effect";
import {
	type AccountChange,
	accountsStateFromInstances,
	apply,
	list,
	NO_OPENCODE_HEALTH,
	resolve as resolveAccount,
} from "../../../src/lib/account-directory.js";
import type {
	GetModelsResponse,
	InstanceListResponse,
} from "../../../src/lib/contracts/ws-rpc.js";
import { configuredClaudeConfigDir } from "../../../src/lib/provider/claude/claude-sdk-env.js";
import { openPickerAccounts, openPickerRoot } from "../helpers/model-picker.js";
import { expect, gotoApp, test } from "../helpers/replay-fixture.js";
import { mockWsRpc, sendMockDaemonList } from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket } from "../helpers/ws-mock.js";

test.use({ recording: "chat-simple" });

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
	await expect(page.getByTestId("server-settings")).toBeVisible();
}

test("Claude accounts can be edited and link to Usage with no project open", async ({
	page,
	appUrl,
}, testInfo) => {
	let instances: InstanceListResponse["instances"] = [
		{
			id: "claude",
			name: "Personal Claude",
			driver: "claude",
			configDir: "",
			port: 0,
			managed: false,
			status: "healthy",
			restartCount: 0,
			createdAt: 1_772_011_800_000,
			isDefault: true,
			usageEligible: true,
		},
		{
			id: "work-claude",
			name: "Work Claude",
			driver: "claude",
			configDir: "/profiles/work",
			port: 0,
			managed: false,
			status: "healthy",
			restartCount: 0,
			createdAt: 1_772_011_860_000,
			isDefault: false,
			usageEligible: true,
		},
		{
			id: "opencode",
			name: "Local OpenCode",
			driver: "opencode",
			port: 4096,
			managed: true,
			status: "healthy",
			restartCount: 0,
			createdAt: 1_772_011_800_000,
		},
	];
	const projects = [
		{ slug: "myapp", title: "My app", folders: ["/myapp"] as const },
	];
	const rpc = await mockWsRpc(page, {
		stubs: {
			"input.submit": ({ sessionId }) => ({
				ok: true,
				sessionId,
				handedOff: true,
			}),
			GetProjects: () => ({ projects }),
			DetectProxy: () => ({ found: false, port: 8317 }),
			UpdateInstance: (payload) => {
				const name = payload["name"];
				if (typeof name !== "string") throw new Error("Missing account name");
				instances = instances.map((instance) =>
					instance.id === payload["instanceId"]
						? { ...instance, name }
						: instance,
				);
				return { instances };
			},
		},
	});
	await mockDaemonWebSocket(page, {
		initMessages: [
			{ type: "project_list", projects, current: null },
			{ type: "shell_snapshot", roots: true, sessions: [] },
		],
		responses: new Map(),
	});
	rpc.setDaemonList("SubscribeInstances", { instances });
	await gotoApp(page, new URL("/", appUrl).toString());
	await expect(page).toHaveURL(new URL("/", appUrl).toString());
	await expect(
		page.locator('.session-empty, [data-testid="project-tree-empty"]').first(),
	).toBeVisible();
	// Remove projects after the initial shell settles so this remains a settings test.
	projects.length = 0;
	rpc.setProjects({ projects: [] });
	await expect(page.getByTestId("project-tree-header")).toHaveCount(0);

	await openServerSettings(page);
	const panel = page.locator("#settings-panel");
	const list = panel.locator("#instance-settings-list");
	const defaultRow = list.getByTestId("instance-row-claude");
	const workRow = list.getByTestId("instance-row-work-claude");
	await expect(
		list.getByRole("heading", { name: "Claude accounts" }),
	).toBeVisible();
	await expect(
		list.locator('[data-testid^="instance-row-"][data-driver="claude"]'),
	).toHaveCount(2);
	await expect(defaultRow.getByText("default", { exact: true })).toBeVisible();
	await expect(defaultRow.getByText("env", { exact: true })).toBeVisible();
	await expect(workRow.getByText("default", { exact: true })).toHaveCount(0);
	for (const row of [defaultRow, workRow]) {
		await expect(row.getByTestId("account-logo")).toBeVisible();
		await expect(row.getByText("Claude", { exact: true })).toHaveCount(0);
	}

	await defaultRow.getByRole("button", { expanded: false }).click();
	await expect(defaultRow.getByTestId("edit-instance-btn")).toBeVisible();
	await expect(defaultRow.getByTestId("remove-instance-btn")).toBeVisible();
	await expect(defaultRow.getByTestId("rename-instance-btn")).toHaveCount(0);
	await expect(defaultRow).toContainText(
		"New sessions, unless you pick another account",
	);

	await workRow.getByRole("button", { expanded: false }).click();
	await expect(
		defaultRow.getByRole("button", { expanded: false }),
	).toBeVisible();
	await expect(workRow.getByTestId("remove-instance-btn")).toBeVisible();
	await expect(workRow.getByTestId("rename-instance-btn")).toHaveCount(0);
	await expect(workRow).toContainText(
		"Sessions you move to it, and auto-switch",
	);
	await workRow.getByTestId("edit-instance-btn").click();
	await expect(panel.getByTestId("instance-form-name")).toHaveValue(
		"Work Claude",
	);
	await expect(panel.getByTestId("instance-form-configdir")).toHaveValue(
		"/profiles/work",
	);
	await panel.getByTestId("instance-form-name").fill("Team Claude");
	await panel.getByTestId("instance-form-save").click();
	const updated = await rpc.waitForRequest(
		(request) => request.tag === "UpdateInstance",
	);
	// The schema tag rides along on the wire; only the fields matter here.
	expect(updated.payload).toEqual({
		_tag: "UpdateInstance",
		instanceId: "work-claude",
		name: "Team Claude",
		configDir: "/profiles/work",
	});
	await expect(panel.getByTestId("instance-form")).toBeHidden();
	await expect(workRow.getByText("Team Claude", { exact: true })).toBeVisible();
	await expect(workRow.getByText("Work Claude", { exact: true })).toHaveCount(
		0,
	);
	await workRow.getByRole("button", { expanded: false }).click();

	const usageLink = panel.getByTestId("claude-accounts-usage-link");
	await expect(usageLink).toHaveText("Usage ›");
	await usageLink.scrollIntoViewIfNeeded();
	await page.evaluate(() => document.fonts.ready);
	const artifactDir = resolve(
		process.env["CONDUIT_E2E_ARTIFACTS"] ?? "test-results",
		"settings-claude-accounts",
	);
	await mkdir(artifactDir, { recursive: true });
	const accountsPath = resolve(
		artifactDir,
		`${testInfo.project.name}-accounts.png`,
	);
	await panel.getByTestId("claude-accounts-list").screenshot({
		path: accountsPath,
		animations: "disabled",
	});
	await testInfo.attach("claude-accounts", {
		path: accountsPath,
		contentType: "image/png",
	});

	await usageLink.click();
	await expect(panel.getByTestId("usage-settings")).toBeVisible();
	await expect(panel.getByTestId("server-settings")).toHaveCount(0);
	if ((page.viewportSize()?.width ?? 1440) < 768) {
		await expect(panel.locator("#settings-panel-title")).toHaveText("Usage");
		await expect(panel.getByTestId("settings-back-btn")).toBeFocused();
	} else {
		await expect(panel.getByTestId("settings-tab-usage")).toHaveAttribute(
			"aria-selected",
			"true",
		);
	}
});

test("deleting Claude defaults follows usage order and adding an account restores a blocked draft", async ({
	page,
	appUrl,
}, testInfo) => {
	const usageOrder = ["bravo", "zulu", "alpha", "claude"];
	// Failure modes: promotion keeps the removed account's model; switching keeps
	// a neighboring account's effort/window; restoring sends the obsolete pick.
	const catalogues: Readonly<
		Record<
			string,
			{
				readonly modelId: string;
				readonly variant: string;
				readonly contextWindow: string;
			}
		>
	> = {
		claude: {
			modelId: "claude-sonnet-4-5",
			variant: "high",
			contextWindow: "1m",
		},
		bravo: { modelId: "bravo-model", variant: "low", contextWindow: "200k" },
		zulu: { modelId: "bravo-model", variant: "high", contextWindow: "512k" },
		alpha: { modelId: "alpha-model", variant: "", contextWindow: "200k" },
		"bravo-2": {
			modelId: "restored-model",
			variant: "max",
			contextWindow: "1m",
		},
	};
	const providersForAccount = (id: string): GetModelsResponse["providers"] => {
		const catalogue = catalogues[id];
		if (!catalogue) throw new Error(`Missing fixture catalogue for ${id}`);
		return [
			{
				id: "claude",
				name: "Claude",
				configured: true,
				models: [
					{
						id: catalogue.modelId,
						name: catalogue.modelId,
						provider: "claude",
						variants: [catalogue.variant],
						contextWindowOptions: [
							{
								value: catalogue.contextWindow,
								label: catalogue.contextWindow,
								isDefault: true,
							},
						],
					},
				],
			},
		];
	};
	let state = accountsStateFromInstances(
		[
			{
				id: "claude",
				name: "Claude",
				driver: "claude",
				configDir: "/profiles/original",
			},
			{
				id: "zulu",
				name: "Zulu",
				driver: "claude",
				configDir: "/profiles/zulu",
			},
			{
				id: "alpha",
				name: "Alpha",
				driver: "claude",
				configDir: "/profiles/alpha",
			},
			{
				id: "bravo",
				name: "Bravo",
				driver: "claude",
				configDir: "/profiles/bravo",
			},
			{
				id: "opencode",
				name: "OpenCode",
				driver: "opencode",
				port: 4096,
				managed: false,
			},
		],
		configuredClaudeConfigDir("/profiles/launch"),
		5,
		{ defaultClaudeId: "claude", usageOrder },
	);
	const project = {
		slug: "myapp",
		title: "myapp",
		folders: ["/myapp"] as const,
	};
	const refreshAccounts = (change?: AccountChange) => {
		if (change)
			state = Either.getOrThrowWith(
				apply(state, change, usageOrder),
				(error) => error,
			);
		const instances = list(state).map(
			(account): InstanceListResponse["instances"][number] => ({
				id: account.id,
				name: account.name,
				driver: account.driver,
				isDefault: account.isDefault,
				usageEligible: account.driver === "claude" && account.usageEligible,
				configDir: account.configuredFolder ?? "",
				port: account.driver === "opencode" ? (account.port ?? 0) : 0,
				managed: account.driver === "opencode" && account.managed === true,
				status: "healthy",
				restartCount: 0,
				createdAt: 1,
			}),
		);
		rpc.setDaemonList("SubscribeInstances", { instances });
		rpc.setUsageReadings(
			list(state)
				.filter((account) => account.driver === "claude")
				.map((account) => ({
					accountId: account.id,
					harness: "claude",
					status: "available",
					windows: [{ kind: "five_hour", utilization: 20 }],
					readAt: Date.now(),
					stale: false,
				})),
		);
		const defaultAccount = instances.find(
			(account) => account.driver === "claude" && account.isDefault,
		);
		if (defaultAccount) publishCatalogue(defaultAccount.id);
		return { instances };
	};
	sendMockDaemonList(page, "SubscribeDaemonSettings", {
		usageLimits: {
			autoResume: false,
			autoSwitch: false,
			warnAt: 80,
			order: usageOrder,
		},
	});
	const rpc = await mockWsRpc(page, {
		stubs: {
			ResolveSession: () => ({ projectSlug: "myapp" }),

			CreateSession: (payload) => {
				const id = payload["instanceId"];
				if (typeof id !== "string") throw new Error("Missing account id");
				const account = Either.getOrThrowWith(
					resolveAccount(state, { _tag: "Id", id }, NO_OPENCODE_HEALTH),
					(error) => error,
				);
				rpc.upsertShellRow({
					id: "sess-restored",
					accountId: account.id,
					title: "Restored draft",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: Date.now(),
				});
				return { projectSlug: "myapp", sessionId: "sess-restored" };
			},
			GetModels: (payload) => {
				const id =
					typeof payload["instanceId"] === "string"
						? payload["instanceId"]
						: list(state).find(
								(account) => account.driver === "claude" && account.isDefault,
							)?.id;
				if (!id)
					return {
						projectSlug: "myapp",
						providers: [],
					};
				const catalogue = catalogues[id];
				if (!catalogue) throw new Error(`Missing fixture catalogue for ${id}`);
				publishCatalogue(id);
				return {
					projectSlug: "myapp",
					instanceId: id,
					providers: providersForAccount(id),
					active: { model: catalogue.modelId, provider: "claude" },
					variant: {
						variant: catalogue.variant,
						variants: [catalogue.variant],
					},
					contextWindow: {
						contextWindow: catalogue.contextWindow,
						options: [
							{
								value: catalogue.contextWindow,
								label: catalogue.contextWindow,
								isDefault: true,
							},
						],
					},
				};
			},
			GetAgents: () => ({
				projectSlug: "myapp",
				providerScope: { id: "claude", name: "Claude" },
				agents: [],
			}),
			GetProjects: () => ({ projects: [project], current: "myapp" }),
			DetectProxy: () => ({ found: false, port: 8317 }),
			RemoveInstance: (payload) => {
				const id = payload["instanceId"];
				if (typeof id !== "string") throw new Error("Missing account id");
				return refreshAccounts({ _tag: "Remove", id });
			},
			AddInstance: (payload) => {
				const name = payload["name"];
				if (typeof name !== "string") throw new Error("Missing account name");
				return refreshAccounts({ _tag: "Add", name, driver: "claude" });
			},
		},
	});
	const publishCatalogue = (id: string) => {
		const catalogue = catalogues[id];
		if (!catalogue) throw new Error(`Missing fixture catalogue for ${id}`);
		rpc.setProjectSetting({
			_tag: "providerModels",
			accountId: id,
			providers: providersForAccount(id),
		});
		if (list(state).some((account) => account.id === id && account.isDefault))
			rpc.setProjectSetting({
				_tag: "harnessDefaults",
				claude: {
					status: "ok",
					pick: {
						providerId: "claude",
						modelId: catalogue.modelId,
						effort: catalogue.variant,
						contextWindow: catalogue.contextWindow,
					},
				},
				opencode: { status: "missing" },
			});
	};
	await mockDaemonWebSocket(page, {
		initMessages: [
			{ type: "project_list", projects: [project], current: "myapp" },
			{ type: "shell_snapshot", roots: true, sessions: [] },
		],
		responses: new Map(),
	});
	refreshAccounts();
	rpc.setProjectSetting({
		_tag: "defaultModel",
		model: "claude-sonnet-4-5",
		provider: "claude",
		variant: "high",
	});
	await gotoApp(page, new URL("/?p=myapp", appUrl).toString());
	const composerPick = page
		.locator(
			'[data-testid="composer-word-model"]:visible, [data-testid="model-picker-trigger"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
		)
		.first();
	await expect(composerPick).toHaveAttribute(
		"data-shown-model",
		"claude-sonnet-4-5",
	);
	await openServerSettings(page);
	const removeAccount = async (id: string) => {
		const row = page.getByTestId(`instance-row-${id}`);
		await row.getByRole("button", { expanded: false }).click();
		await row.getByTestId("remove-instance-btn").click();
		await page.getByTestId("confirm-modal-action").click();
		await expect(row).toHaveCount(0);
	};
	const artifactDir = resolve(
		process.env["CONDUIT_E2E_ARTIFACTS"] ?? "test-results",
		"settings-claude-accounts",
	);
	await mkdir(artifactDir, { recursive: true });
	const capture = async (name: string) => {
		const path = resolve(artifactDir, `${testInfo.project.name}-${name}.png`);
		await page.screenshot({ path, animations: "disabled" });
		await testInfo.attach(name, { path, contentType: "image/png" });
	};
	await removeAccount("claude");
	const accounts = page.getByTestId("claude-accounts-list");
	await expect(accounts.getByTestId("default-account-marker")).toHaveCount(1);
	await expect(
		page
			.getByTestId("instance-row-bravo")
			.getByTestId("default-account-marker"),
	).toBeVisible();
	await capture("usage-order-promotion-settings");
	await page.getByTestId("settings-close-btn").click();
	await page.locator("#new-session-btn:visible").click();
	await expect(
		page.locator('#input-area [data-testid="harness-logo"]:visible').first(),
	).toHaveAttribute("data-account", "bravo");
	await expect(composerPick).toHaveAttribute("data-shown-model", "bravo-model");
	await expect(composerPick).toHaveAttribute("data-shown-effort", "low");
	await expect(composerPick).toHaveAttribute(
		"data-shown-context-window",
		"200k",
	);
	await expect(page.getByTestId("usage-footer-row-bravo")).toHaveAttribute(
		"data-default",
		"true",
	);
	await expect(
		page.locator('[data-testid^="usage-footer-row-"][data-default="true"]'),
	).toHaveCount(1);
	await openPickerRoot(page, composerPick);
	await openPickerAccounts(page);
	await expect(page.getByTestId("picker-account-bravo")).toHaveAttribute(
		"aria-checked",
		"true",
	);
	await expect(page.getByTestId("picker-account-name")).toHaveText([
		"Bravo",
		"Zulu",
		"Alpha",
	]);
	await capture("usage-order-promotion-composer");
	await page.getByTestId("picker-account-zulu").click();
	await expect(composerPick).toHaveAttribute("data-instance-id", "zulu");
	await expect(composerPick).toHaveAttribute("data-shown-model", "bravo-model");
	await expect(composerPick).toHaveAttribute("data-shown-effort", "high");
	await expect(composerPick).toHaveAttribute(
		"data-shown-context-window",
		"512k",
	);
	await capture("switched-account-catalogue-options");
	await openPickerAccounts(page);
	await page.getByTestId("picker-account-bravo").click();
	await expect(composerPick).toHaveAttribute("data-instance-id", "bravo");
	await expect(composerPick).toHaveAttribute("data-shown-effort", "low");
	await expect(composerPick).toHaveAttribute(
		"data-shown-context-window",
		"200k",
	);
	await page.keyboard.press("Escape");
	await openServerSettings(page);
	for (const id of ["zulu", "alpha", "bravo"]) await removeAccount(id);
	const empty = page.getByTestId("claude-empty-state");
	await expect(empty).toContainText(/No.*accounts/);
	await expect(
		empty.getByRole("button", { name: "Add account", exact: true }),
	).toBeVisible();
	await expect(page.getByTestId("instance-row-opencode")).toBeVisible();
	await expect(accounts.getByTestId("default-account-marker")).toHaveCount(0);
	await capture("last-account-removed-settings");
	await page.getByTestId("settings-close-btn").click();
	await expect(page.getByTestId("add-claude-account-btn")).toHaveText(
		"Add account",
	);
	await openPickerRoot(page, composerPick);
	await expect(page.getByTestId("picker-account-name")).toHaveCount(0);
	await expect(page.getByTestId("picker-add-account-btn")).toHaveText(
		"Add account",
	);
	await page.keyboard.press("Escape");
	await page.locator("#input").fill("Keep my Claude draft");
	await page.locator("#send").click();
	await expect(
		page.getByText("Add a Claude account in Settings before sending", {
			exact: false,
		}),
	).toBeVisible();
	await expect(page.locator("#input")).toHaveValue("Keep my Claude draft");
	expect(
		rpc
			.getRequests()
			.filter(
				(request) =>
					request.tag === "CreateSession" || request.tag === "input.submit",
			),
	).toEqual([]);
	await capture("last-account-removed-composer");
	await page.getByTestId("add-claude-account-btn").click();
	await expect(page.getByTestId("server-settings")).toBeVisible();
	await empty.getByRole("button", { name: "Add account", exact: true }).click();
	await expect(page.getByTestId("instance-form-configdir")).toBeVisible();
	await page.getByTestId("instance-form-name").fill("Bravo");
	await page.getByTestId("instance-form-save").click();
	await expect(
		page
			.getByTestId("instance-row-bravo-2")
			.getByTestId("default-account-marker"),
	).toBeVisible();
	await expect(accounts.getByTestId("default-account-marker")).toHaveCount(1);
	await expect(page.getByTestId("instance-row-bravo")).toHaveCount(0);
	await page.getByTestId("settings-close-btn").click();
	await expect(page.getByTestId("add-claude-account-btn")).toHaveCount(0);
	await expect(page.locator("#input")).toHaveValue("Keep my Claude draft");
	await expect(
		page.locator('#input-area [data-testid="harness-logo"]:visible').first(),
	).toHaveAttribute("data-account", "bravo-2");
	await expect(composerPick).toHaveAttribute(
		"data-shown-model",
		"restored-model",
	);
	await expect(composerPick).toHaveAttribute("data-shown-effort", "max");
	await expect(composerPick).toHaveAttribute("data-shown-context-window", "1m");
	await expect(
		page.getByText("Add a Claude account in Settings before sending", {
			exact: false,
		}),
	).toBeHidden();
	await capture("claude-account-restored");
	await page.locator("#send").click();
	const created = await rpc.waitForRequest(
		(request) => request.tag === "CreateSession",
	);
	expect(created.payload["instanceId"]).toBe("bravo-2");
	expect(created.payload["model"]).toEqual({
		providerId: "claude",
		modelId: "restored-model",
		variant: "max",
		contextWindow: "1m",
	});
	await testInfo.attach("account-catalogue-picks", {
		body: JSON.stringify({ catalogues, created: created.payload }, null, 2),
		contentType: "application/json",
	});
	expect(created.payload["firstMessage"]).toMatchObject({
		text: "Keep my Claude draft",
	});
	await expect(page).toHaveURL(/\/s\/sess-restored(?:\?|$)/);
	await expect(
		page.locator(".msg-user", { hasText: "Keep my Claude draft" }),
	).toBeVisible();
});
