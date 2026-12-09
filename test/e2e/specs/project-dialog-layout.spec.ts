// Failure cases: Advanced hides a saved session mode or setup script on Edit;
// Advanced opens on Add, or its summary misreports what is set; folding
// Advanced drops sessionMode or setupScript from SaveProject; the payload
// loses color; the browser and preview panes are not side by side from 860px,
// or do not stack below it, or spill out of the dialog.
import { writeFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type {
	ProjectInfo,
	SessionInfo,
} from "../../../src/lib/shared-types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { mockWsRpc, type RpcMockControl } from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket } from "../helpers/ws-mock.js";

test.use({ recording: "chat-simple", viewport: { width: 1440, height: 900 } });
const controls = new WeakMap<Page, RpcMockControl>();
const layouts = new WeakMap<Page, unknown[]>();

async function openApp(page: Page, baseUrl: string) {
	const projects: ProjectInfo[] = [
		{
			slug: "alpha",
			title: "Alpha",
			folders: ["/workspace/alpha"],
			color: "teal",
			sessionMode: "local",
			setupScript: "pnpm install",
		},
	];
	const sessions: SessionInfo[] = [
		{
			accountId: null,
			id: "layout-alpha",
			title: "Alpha work",
			status: "idle",
			projectSlug: "alpha",
			updatedAt: 2_000_000_000_000,
			messageCount: 0,
		},
	];
	const rpc = await mockWsRpc(page, {
		stubs: {
			FindFolders: ({ query }) => ({
				home: "/workspace",
				entries: query
					? [{ path: query, isGitRepo: true, exists: true, reason: "match" }]
					: [],
			}),
			ListDaemonSessions: () => ({
				sessions,
				availability: [],
				hasMore: false,
				nextCursor: null,
			}),
			GetProjects: () => ({ projects, current: "alpha" }),
			SaveProject: ({ slug }) => ({
				savedSlug: slug ?? "new-app",
				projects,
				warnings: [],
			}),
		},
		streams: {
			SubscribeShell: () => [
				{ _tag: "snapshot", sequence: 1, rows: sessions },
				{ _tag: "synchronized" },
			],
		},
	});
	await mockDaemonWebSocket(page, {
		initMessages: [{ type: "project_list", projects, current: "alpha" }],
		responses: new Map(),
	});
	rpc.setProjects({ projects });
	rpc.setShellRows(sessions);
	controls.set(page, rpc);
	layouts.set(page, []);
	await page.goto(baseUrl);
	await expect(page.locator("#session-list")).toBeVisible();
	return rpc;
}

async function openAdd(page: Page) {
	await page.getByTestId("session-scope-chip").click();
	await page.getByRole("menuitem", { name: "Add a project…" }).click();
	const dialog = page.getByRole("dialog", {
		name: "Add a project",
		exact: true,
	});
	await expect(dialog).toBeVisible();
	return dialog;
}

async function openEdit(page: Page) {
	await page.getByTestId("session-scope-chip").click();
	const row = page
		.getByRole("menu", { name: "Project scope" })
		.getByRole("menuitemradio")
		.filter({ hasText: "project:alpha" });
	await row.hover();
	await row.getByTestId("session-scope-edit").click();
	const dialog = page.getByRole("dialog", {
		name: "Edit project",
		exact: true,
	});
	await expect(dialog).toBeVisible();
	return dialog;
}

async function panes(page: Page, dialog: Locator) {
	const layout = await dialog.evaluate((element) => {
		const rect = (id: string) => {
			const box = element
				.querySelector(`[data-testid="${id}"]`)
				?.getBoundingClientRect();
			return {
				left: box?.left ?? 0,
				top: box?.top ?? 0,
				right: box?.right ?? 0,
				bottom: box?.bottom ?? 0,
			};
		};
		return {
			viewport: window.innerWidth,
			surface: rect("project-dialog"),
			browser: rect("project-dialog-browser"),
			preview: rect("project-dialog-preview"),
		};
	});
	layouts.get(page)?.push(layout);
	for (const pane of [layout.browser, layout.preview]) {
		expect(pane.left).toBeGreaterThanOrEqual(layout.surface.left - 0.5);
		expect(pane.right).toBeLessThanOrEqual(layout.surface.right + 0.5);
	}
	return layout;
}

async function attachShot(dialog: Locator, name: string) {
	const info = test.info();
	const path = info.outputPath(`${name}.png`);
	await dialog.screenshot({ path, animations: "disabled" });
	await info.attach(name, { path, contentType: "image/png" });
}

test.afterEach(async ({ page }, info) => {
	const saves =
		controls
			.get(page)
			?.getRequests()
			.filter(({ tag }) => tag === "SaveProject")
			.map(({ payload }) => payload) ?? [];
	const artifact = info.outputPath("project-dialog-layout.json");
	writeFileSync(
		artifact,
		`${JSON.stringify({ layouts: layouts.get(page) ?? [], saves }, null, 2)}\n`,
	);
	await info.attach("project-dialog-layout", {
		path: artifact,
		contentType: "application/json",
	});
});

test("Add folds Advanced, summarises it, and still saves what it hides", async ({
	page,
	harness,
}) => {
	const rpc = await openApp(page, harness.appBaseUrl);
	const dialog = await openAdd(page);
	const { surface, browser, preview } = await panes(page, dialog);
	expect(surface.right - surface.left).toBeCloseTo(800, 0);
	expect(preview.left).toBeGreaterThanOrEqual(browser.right - 0.5);
	expect(preview.top).toBeCloseTo(browser.top, 0);

	const advanced = dialog.getByRole("button", { name: /^Advanced/ });
	await expect(advanced).toHaveAttribute("aria-expanded", "false");
	await expect(advanced).toContainText("Global default · no script");

	await dialog
		.getByRole("combobox", { name: "Add folder" })
		.fill("/workspace/new-app");
	const folder = dialog.locator(
		'[data-testid="folder-picker-row"][data-path="/workspace/new-app"]',
	);
	await folder.click();
	await expect(folder).toHaveAttribute("aria-selected", "true");

	await advanced.click();
	await dialog
		.getByRole("combobox", { name: "Default session mode" })
		.selectOption("worktree");
	const script = dialog.getByRole("textbox", {
		name: "Setup script",
		exact: true,
	});
	await script.fill("pnpm install\npnpm build");
	await advanced.click();
	await expect(advanced).toHaveAttribute("aria-expanded", "false");
	await expect(advanced).toContainText("New worktree · pnpm install");
	await expect(script).toHaveCount(0);
	await attachShot(dialog, "project-dialog-add");

	await dialog
		.getByRole("button", { name: "Add project", exact: true })
		.click();
	const request = await rpc.waitForRequest(({ tag }) => tag === "SaveProject");
	expect(request.payload).toEqual({
		_tag: "SaveProject",
		title: "new-app",
		folders: ["/workspace/new-app"],
		sessionMode: "worktree",
		setupScript: "pnpm install\npnpm build",
		color: "violet",
	});
});

test("Edit opens Advanced on saved settings and keeps them when folded", async ({
	page,
	harness,
}) => {
	const rpc = await openApp(page, harness.appBaseUrl);
	const dialog = await openEdit(page);
	const advanced = dialog.getByRole("button", { name: /^Advanced/ });
	await expect(advanced).toHaveAttribute("aria-expanded", "true");
	await expect(
		dialog.getByRole("combobox", { name: "Default session mode" }),
	).toHaveValue("local");
	await expect(
		dialog.getByRole("textbox", { name: "Setup script", exact: true }),
	).toHaveValue("pnpm install");
	await attachShot(dialog, "project-dialog-edit");

	await advanced.click();
	await expect(advanced).toContainText("Local folder · pnpm install");
	await dialog
		.getByRole("textbox", { name: "Project name", exact: true })
		.fill("Alpha two");
	await dialog.getByRole("button", { name: "Save", exact: true }).click();
	await expect(dialog).toBeHidden();
	const request = await rpc.waitForRequest(({ tag }) => tag === "SaveProject");
	expect(request.payload).toEqual({
		_tag: "SaveProject",
		slug: "alpha",
		title: "Alpha two",
		folders: ["/workspace/alpha"],
		sessionMode: "local",
		setupScript: "pnpm install",
		color: "teal",
	});
});

test("the panes sit side by side from 860px and stack below it", async ({
	page,
	harness,
}) => {
	await openApp(page, harness.appBaseUrl);
	const dialog = await openAdd(page);

	await page.setViewportSize({ width: 860, height: 900 });
	const wide = await panes(page, dialog);
	expect(wide.preview.left).toBeGreaterThanOrEqual(wide.browser.right - 0.5);
	expect(wide.preview.top).toBeCloseTo(wide.browser.top, 0);

	await page.setViewportSize({ width: 859, height: 900 });
	const narrow = await panes(page, dialog);
	expect(narrow.preview.top).toBeGreaterThanOrEqual(
		narrow.browser.bottom - 0.5,
	);
	expect(narrow.preview.left).toBeCloseTo(narrow.browser.left, 0);
	expect(narrow.preview.right).toBeCloseTo(narrow.browser.right, 0);
	await attachShot(dialog, "project-dialog-stacked");
});
