// Tests the Ask/Edits/Full access approvals pill in the input area via WS mock.
//
// A draft keeps its approval choice until CreateSession; selecting an existing
// session must leave that session's own mode intact (2ba9fc5b).
//
// Uses WS mock — no real daemon needed. The RPC mock is stateful (per-session
// mode map) so re-sync paths return what a correct server would.

import { expect, test } from "@playwright/test";
import type { GetModelsResponse } from "../../../src/lib/contracts/ws-rpc.js";
import type { MockMessage } from "../fixtures/mockup-state.js";
import { openPickerRoot } from "../helpers/model-picker.js";
import {
	mockWsRpc,
	type RpcMockControl,
	sendMockShellRowPatch,
} from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket, type WsMockControl } from "../helpers/ws-mock.js";

type Page = import("@playwright/test").Page;

const PROJECT_URL = "/s/sess-pm-001";

const existingSession = {
	id: "sess-pm-001",
	projectSlug: "myapp",
	title: "Existing session",
	status: "idle",
	updatedAt: Date.now(),
	messageCount: 4,
};

type Account = "claude" | "opencode";

/** The shell row names the session's account, which fixes its driver. */
const sessionList = (accountId: Account): MockMessage => ({
	type: "shell_snapshot",
	roots: true,
	sessions: [{ ...existingSession, accountId }],
});

/** The server reports the session's account and mode on its shell row. */
const reportMode = (
	rpc: RpcMockControl,
	mode: string,
	accountId: Account = (rpc.catalog.active as GetModelsResponse["active"])
		?.provider === "claude"
		? "claude"
		: "opencode",
): void =>
	rpc.setShellRows([
		{
			...existingSession,
			accountId,
			permissionMode: mode,
		},
	]);

const modelList: MockMessage = {
	type: "mock_model_catalog",
	providers: [
		{
			id: "anthropic",
			name: "Anthropic",
			configured: true,
			models: [
				{
					id: "claude-sonnet-4",
					name: "claude-sonnet-4",
					provider: "anthropic",
				},
			],
		},
	],
};

/** A session's driver, and so its approval modes, comes from its instance. */
const instanceList: MockMessage = {
	type: "instance_list",
	instances: (["claude", "opencode"] as const).map((driver) => ({
		id: driver,
		name: driver,
		driver,
		isDefault: true,
		port: 0,
		managed: false,
		status: "healthy",
		restartCount: 0,
		createdAt: 1,
	})),
};

const projectList: MockMessage = {
	type: "project_list",
	projects: [{ slug: "myapp", title: "myapp", folders: ["/tmp/myapp"] }],
	current: "myapp",
};

/** Init state WITH a bound session (normal connected flow). */
const boundInit: MockMessage[] = [
	{ type: "status", status: "idle" },
	{ type: "model_info", model: "claude-sonnet-4", provider: "anthropic" },
	sessionList("opencode"),
	modelList,
	instanceList,
	projectList,
];

const claudeBoundInit: MockMessage[] = [
	{ type: "status", status: "idle" },
	{ type: "model_info", model: "claude-sonnet-4", provider: "claude" },
	sessionList("claude"),
	modelList,
	instanceList,
	projectList,
];

/** Init state without a selected session. */
const unboundInit: MockMessage[] = [
	{ type: "status", status: "idle" },
	{ type: "model_info", model: "claude-sonnet-4", provider: "anthropic" },
	sessionList("opencode"),
	modelList,
	instanceList,
	projectList,
];

interface PermissionModeHarness {
	readonly project: WsMockControl;
	readonly rpc: RpcMockControl;
	/** Every mode the server was asked to switch to (sessionId → mode). */
	readonly serverModes: Map<
		string,
		NonNullable<GetModelsResponse["permissionMode"]>
	>;
}

async function setup(
	page: Page,
	initMessages: MockMessage[],
): Promise<PermissionModeHarness> {
	const serverModes = new Map<
		string,
		NonNullable<GetModelsResponse["permissionMode"]>
	>();
	const project = await mockDaemonWebSocket(page, {
		initMessages: [
			...initMessages,
			{
				type: "instance_list",
				instances: ["claude", "opencode"].map((driver) => ({
					id: driver,
					driver,
					name: driver,
					isDefault: true,
					port: 0,
					managed: false,
					status: "healthy",
					restartCount: 0,
					createdAt: 0,
				})),
			},
		],
		responses: new Map(),
		initDelay: 0,
		messageDelay: 0,
	});
	const rpc = await mockWsRpc(page, {
		stubs: {
			GetFileTree: () => ({ projectSlug: "myapp", entries: [] }),
			"input.submit": ({ sessionId }) => ({
				ok: true,
				sessionId,
				handedOff: true,
			}),
			ViewSession: () => ({ ok: true }),
			// Like the server, a switch lands on the session row before it replies.
			SwitchPermissionMode: (params) => {
				serverModes.set(params["sessionId"], params["mode"]);
				sendMockShellRowPatch(page, params["sessionId"], () => ({
					permissionMode: params["mode"],
				}));
				return { projectSlug: "myapp", mode: params["mode"] };
			},
			GetAgents: () => ({
				projectSlug: "myapp",
				providerScope: { id: "opencode", name: "OpenCode" },
				agents: [],
			}),
			GetCommands: () => ({ projectSlug: "myapp", commands: [] }),
			GetProjects: () => ({
				projects: [{ slug: "myapp", title: "myapp", folders: ["/tmp/myapp"] }],
				current: "myapp",
			}),
		},
	});
	// A bound composer reads its own GetModels pick, never legacy global state
	// (781f799d). Keep the catalog mock's active model and account in the reply.
	const readModels = rpc.catalogStubs().GetModels;
	rpc.setStubs({
		GetModels: async (params) => ({
			...(await readModels(params)),
			permissionMode:
				serverModes.get(
					String("sessionId" in params ? params.sessionId : undefined),
				) ?? "ask",
		}),
	});
	rpc.setProjectSetting({
		_tag: "defaultModel",
		variant: "",
	});
	rpc.setProjectSetting({
		_tag: "harnessDefaults",
		opencode: {
			status: "ok",
			pick: {
				providerId: "anthropic",
				modelId: "claude-sonnet-4",
				effort: "",
				contextWindow: "",
			},
		},
	});
	reportMode(rpc, "ask");
	const bound = initMessages !== unboundInit;
	await page.goto(bound ? PROJECT_URL : "/");
	await page.locator("#input").waitFor({ state: "visible", timeout: 10_000 });
	if (bound) {
		await rpc.waitForRequest((request) => request.tag === "ViewSession");
		const modelInfo = initMessages.find(
			(message) => message.type === "model_info",
		);
		if (modelInfo)
			project.sendMessage({ ...modelInfo, sessionId: "sess-pm-001" });
	}
	return { project, rpc, serverModes };
}

const pill = (page: Page) =>
	page.locator("[data-testid='permission-mode-badge']");

async function selectFullAccess(page: Page): Promise<void> {
	await pill(page).click();
	await page.getByTestId("picker-permission-full").click();
	// Picking returns to the Session root; OpenCode's root has no Permissions row.
	await expect(page.getByTestId("picker-subtitle")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("model-picker")).toBeHidden();
	await expect(pill(page)).toHaveAccessibleName(
		"Permissions: Full access. Open options",
	);
}

const switchCalls = (rpc: RpcMockControl) =>
	rpc.getRequests().filter((r) => r.tag === "SwitchPermissionMode");

test.describe("Permission mode with a bound session", () => {
	test("shows Auto for Claude", async ({ page }) => {
		await setup(page, claudeBoundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });
		await pill(page).click();
		await expect(page.getByTestId("picker-permission-auto")).toBeVisible();
	});

	test("hides Auto for non-Claude providers", async ({ page }) => {
		await setup(page, boundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });
		await pill(page).click();
		await expect(page.getByTestId("picker-permission-auto")).toHaveCount(0);
	});

	test("offers Plan for Claude", async ({ page }) => {
		await setup(page, claudeBoundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });
		await pill(page).click();
		await expect(page.getByTestId("picker-permission-plan")).toBeVisible();
	});

	test("an approved plan drops the pill back off Plan", async ({ page }) => {
		const { rpc, serverModes } = await setup(page, claudeBoundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });

		// The server's live mode moves with each report; a catalog refetch reads it.
		serverModes.set("sess-pm-001", "plan");
		reportMode(rpc, "plan", "claude");
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Plan. Open options",
		);

		// Approving ExitPlanMode makes the SDK leave plan mode, which conduit
		// learns from the SDK's own report rather than from its stored request.
		// A pill still reading "Plan" after that is the difference between "read
		// only" on screen and a session that is now editing files.
		serverModes.set("sess-pm-001", "ask");
		reportMode(rpc, "ask", "claude");
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
	});

	test("the pill reads the session row, not a catalog read", async ({
		page,
	}) => {
		const { rpc } = await setup(page, boundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);

		// A session read that disagrees with the row must not move the pill. The
		// same read moves the effort badge, which marks the reply applied.
		const readModels = rpc.catalogStubs().GetModels;
		rpc.setStubs({
			GetModels: async (params) => ({
				...(await readModels(params)),
				...("sessionId" in params
					? {
							permissionMode: "full",
							variant: { variant: "high", variants: ["high"] },
						}
					: { permissionMode: "ask" }),
			}),
		});
		rpc.setModelState({});
		await expect(page.locator("[data-testid='variant-badge']")).toContainText(
			"High",
		);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
	});

	test("switching an Auto session to an OpenCode model resets it to Ask", async ({
		page,
	}) => {
		const { rpc, serverModes } = await setup(page, claudeBoundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });

		serverModes.set("sess-pm-001", "auto");
		reportMode(rpc, "auto", "claude");
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Auto. Open options",
		);

		// The session moves to an OpenCode account, which has no Auto mode.
		reportMode(rpc, "auto", "opencode");

		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
		await expect
			.poll(() => switchCalls(rpc).at(-1)?.payload)
			.toMatchObject({ sessionId: "sess-pm-001", mode: "ask" });
		expect(serverModes.get("sess-pm-001")).toBe("ask");
	});

	test("selecting Full access sends SwitchPermissionMode for the current session", async ({
		page,
	}) => {
		const { rpc } = await setup(page, boundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });

		await selectFullAccess(page);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Full access. Open options",
		);

		await expect
			.poll(() => switchCalls(rpc).at(-1)?.payload)
			.toMatchObject({ sessionId: "sess-pm-001", mode: "full" });
	});

	test("re-selecting the mode already shown still asserts it to the server", async ({
		page,
	}) => {
		const { rpc } = await setup(page, boundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });

		await selectFullAccess(page);
		await expect.poll(() => switchCalls(rpc).length).toBe(1);

		// The server keeps the mode in memory only, so a daemon restart resets it
		// to "ask" while this client still shows "Full access". If picking the mode the
		// pill already displays short-circuits, the user has no way back to
		// auto-approval without selecting some other mode first.
		await selectFullAccess(page);
		await expect.poll(() => switchCalls(rpc).length).toBe(2);
		await expect
			.poll(() => switchCalls(rpc).at(-1)?.payload)
			.toMatchObject({ sessionId: "sess-pm-001", mode: "full" });
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Full access. Open options",
		);
	});

	test("mode survives navigate away and back (server re-sync)", async ({
		page,
	}) => {
		const { rpc } = await setup(page, boundInit);
		await page
			.locator(".connect-overlay")
			.waitFor({ state: "hidden", timeout: 10_000 });
		await selectFullAccess(page);
		await expect.poll(() => switchCalls(rpc).length).toBeGreaterThan(0);

		// Full reload navigation (PWA-style revisit) — re-sync must keep "Full access".
		await page.goto("/s/sess-pm-001");
		await page.locator("#input").waitFor({ state: "visible", timeout: 10_000 });
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Full access. Open options",
		);
	});
});

test.describe("Permission mode selected in a draft", () => {
	test("a draft approval choice does not change an existing session on selection", async ({
		page,
	}) => {
		const { rpc, serverModes } = await setup(page, unboundInit);

		// 2ba9fc5b removed the pending-mode flush. The draft owns this choice.
		await selectFullAccess(page);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Full access. Open options",
		);
		expect(switchCalls(rpc)).toHaveLength(0);

		await page
			.locator('[data-session-id="sess-pm-001"]')
			.getByText("Existing session")
			.click();

		await expect(page).toHaveURL(/\/s\/sess-pm-001$/);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
		expect(switchCalls(rpc)).toHaveLength(0);
		expect(serverModes.has("sess-pm-001")).toBe(false);

		// Hydrating the existing session cannot inherit the draft's elevation.
		reportMode(rpc, "ask");
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
		expect(switchCalls(rpc)).toHaveLength(0);

		await page
			.getByRole("button", { name: "New session", exact: true })
			.click();
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
		await openPickerRoot(
			page,
			page.locator(
				'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible',
			),
		);
		await page.getByTestId("picker-harness-opencode").click();
		await page.keyboard.press("Escape");
		await selectFullAccess(page);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Full access. Open options",
		);
		rpc.setStubs({
			CreateSession: () => ({
				projectSlug: "myapp",
				sessionId: "sess-pm-created",
			}),
		});
		await page.locator("#input").fill("Run with the draft's approvals");
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect
			.poll(
				() =>
					rpc.getRequests().find((request) => request.tag === "CreateSession")
						?.payload,
			)
			.toMatchObject({
				permissionMode: "full",
				firstMessage: { text: "Run with the draft's approvals" },
			});
		await expect(page).toHaveURL(/\/s\/sess-pm-created(?:\?|$)/);
		await expect(
			page.locator(".msg-user", { hasText: "Run with the draft's approvals" }),
		).toBeVisible();
		expect(switchCalls(rpc)).toHaveLength(0);
	});

	test("re-selecting Ask in a draft does not elevate an existing session", async ({
		page,
	}) => {
		const { rpc } = await setup(page, unboundInit);

		await selectFullAccess(page);
		await pill(page).click();
		await page.getByTestId("picker-permission-ask").click();
		await page.keyboard.press("Escape");
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);

		await page
			.locator('[data-session-id="sess-pm-001"]')
			.getByText("Existing session")
			.click();

		// The existing session keeps its own mode after the draft choice is cleared.
		await rpc.waitForRequest(
			(request) =>
				request.tag === "ViewSession" &&
				request.payload["sessionId"] === "sess-pm-001",
		);
		await expect(page.getByTestId("session-bar-title")).toHaveText(
			"Existing session",
		);
		await expect(page).toHaveURL(/\/s\/sess-pm-001$/);
		const flushed = switchCalls(rpc).map((c) => c.payload["mode"]);
		expect(flushed).not.toContain("full");
		expect(switchCalls(rpc)).toHaveLength(0);
		await expect(pill(page)).toHaveAccessibleName(
			"Permissions: Ask before edits. Open options",
		);
	});
});
