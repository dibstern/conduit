// Failure cases for the scope picker's peek pane (conduit-test-2so6f.1):
// - the pane does not follow the row under the pointer, ArrowDown or typeahead,
//   or the row's square puts its initials in front of the typeahead's name;
// - a press in the pane takes focus out of the menu, so keys stop working;
// - pane controls reach the tab order or the a11y tree;
// - "All projects" or the pointer crossing into the pane blanks the pane;
// - a colour picked in the pane drops the title, folders, setup script or
//   session mode, or a hue drag sends one SaveProject per step;
// - a failed save leaves the unsaved colour showing, with no toast;
// - closing the menu right after a pick loses the save;
// - pane Remove skips the confirm; pane Edit opens another project;
// - removing the peeked project leaves the pane on a project that is gone;
// - the popover runs off the viewport;
// - on a phone the sheet loses its ⋯, left swipe, Add or Select, or a row
//   drops under 44px.
import { writeFileSync } from "node:fs";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import type {
	ProjectInfo,
	SessionInfo,
} from "../../../src/lib/shared-types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { mockWsRpc, type RpcMockControl } from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket } from "../helpers/ws-mock.js";

test.use({ recording: "chat-simple" });
const controls = new WeakMap<Page, RpcMockControl>();
const panes = new WeakMap<Page, { step: string; pane: string | null }[]>();

async function openList(
	page: Page,
	baseUrl: string,
	options: { failSave?: boolean } = {},
) {
	let projects: ProjectInfo[] = [
		{
			slug: "alpha",
			title: "Alpha",
			folders: ["/workspace/alpha", "/workspace/alpha-docs"],
			color: "teal",
			setupScript: "pnpm install",
			sessionMode: "worktree",
		},
		{ slug: "beta", title: "Beta", folders: ["/workspace/beta"], color: 200 },
		{
			slug: "gamma",
			title: "Gamma",
			folders: ["/workspace/gamma"],
			color: "amber",
		},
	];
	const sessions: SessionInfo[] = projects.map((project, index) => ({
		accountId: null,
		id: `peek-${project.slug}`,
		title: `${project.title} work`,
		status: "idle" as const,
		projectSlug: project.slug,
		updatedAt: 2_000_000_000_000 - index * 1000,
		messageCount: 0,
	}));
	const rpc = await mockWsRpc(page, {
		stubs: {
			FindFolders: () => ({ home: "/workspace", entries: [] }),
			ListDaemonSessions: () => ({
				sessions,
				availability: [],
				hasMore: false,
				nextCursor: null,
			}),
			GetProjects: () => ({ projects, current: "alpha" }),
			SaveProject: ({ slug, color }) => {
				if (options.failSave)
					throw new WsRpcError({ message: "The project file is read-only." });
				projects = projects.map((project) =>
					project.slug === slug && color !== undefined
						? { ...project, color }
						: project,
				);
				rpc.setProjects({ projects });
				return { savedSlug: slug ?? "alpha", projects, warnings: [] };
			},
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
	await page.goto(baseUrl);
	await expect(page.locator("#session-list")).toBeVisible();
	await expect(page.locator("#connect-overlay")).toBeHidden();
	return {
		rpc,
		remove: (slug: string) => {
			projects = projects.filter((project) => project.slug !== slug);
			rpc.setProjects({ projects });
		},
	};
}

const menu = (page: Page) => page.getByRole("menu", { name: "Project scope" });
const row = (page: Page, slug: string) =>
	menu(page).locator(`[role="menuitemradio"][data-project-slug="${slug}"]`);
const pane = (page: Page) => page.getByTestId("session-scope-peek");
// The pane is aria-hidden, so its controls have no role to find them by.
const paneButton = (page: Page, label: string) =>
	pane(page).locator(`button[aria-label="${label}"]`);
const saves = (rpc: RpcMockControl) =>
	rpc
		.getRequests()
		.filter(({ tag }) => tag === "SaveProject")
		.map(({ payload }) => payload);

async function expectPane(page: Page, step: string, slug: string) {
	await expect(pane(page)).toHaveAttribute("data-slug", slug);
	const entries = panes.get(page) ?? [];
	entries.push({ step, pane: await pane(page).getAttribute("data-slug") });
	panes.set(page, entries);
}

async function shot(page: Page, info: TestInfo, name: string) {
	const path = info.outputPath(`${name}.png`);
	await page.screenshot({ path, animations: "disabled" });
	await info.attach(name, { path, contentType: "image/png" });
}

test.afterEach(async ({ page }, info) => {
	const rpc = controls.get(page);
	const artifact = info.outputPath("project-peek-pane.json");
	writeFileSync(
		artifact,
		`${JSON.stringify(
			{
				viewport: page.viewportSize(),
				panes: panes.get(page) ?? [],
				saves: rpc ? saves(rpc) : [],
				removes: rpc
					?.getRequests()
					.filter(({ tag }) => tag === "RemoveProject")
					.map(({ payload }) => payload),
			},
			null,
			2,
		)}\n`,
	);
	await info.attach("project-peek-pane-state", {
		path: artifact,
		contentType: "application/json",
	});
});

test.describe("desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("the pane follows the highlighted row and stays out of focus and the a11y tree", async ({
		page,
		harness,
	}, info) => {
		const { remove } = await openList(page, harness.appBaseUrl);
		await page.getByTestId("session-scope-chip").click();
		await expect(menu(page)).toBeVisible();
		await expectPane(page, "open", "alpha");
		const box = await menu(page).boundingBox();
		expect(box).not.toBeNull();
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(1440);
		expect(box?.width ?? 0).toBeLessThanOrEqual(640);

		await row(page, "beta").hover();
		await expectPane(page, "hover beta", "beta");
		await page.keyboard.press("ArrowDown");
		await expect(row(page, "gamma")).toBeFocused();
		await expectPane(page, "ArrowDown", "gamma");
		await page.keyboard.type("Alp");
		await expect(row(page, "alpha")).toBeFocused();
		await expectPane(page, "typeahead", "alpha");
		await expect(pane(page)).toContainText("alpha-docs");
		await expect(pane(page)).toContainText("project:alpha");

		await menu(page)
			.getByRole("menuitemradio", { name: "All projects", exact: true })
			.hover();
		await expectPane(page, "hover All projects", "alpha");
		await row(page, "beta").hover();
		await pane(page).hover();
		await expectPane(page, "pointer in pane", "beta");

		await expect(pane(page)).toHaveAttribute("aria-hidden", "true");
		const tabStops = await pane(page)
			.locator("button, input")
			.evaluateAll((controls) =>
				controls.map((control) => control.getAttribute("tabindex")),
			);
		expect(tabStops.length).toBeGreaterThan(0);
		expect(new Set(tabStops)).toEqual(new Set(["-1"]));
		await expect(page.getByRole("button", { name: /^Edit…/ })).toHaveCount(0);
		// The peeked row keeps focus while the pointer works the pane, so the
		// pane's F2 and Del hints still work.
		await paneButton(page, "Lime").click();
		await expect(row(page, "beta")).toBeFocused();
		await shot(page, info, "project-peek-pane");

		await row(page, "gamma").hover();
		await expectPane(page, "hover gamma", "gamma");
		remove("gamma");
		await expect(row(page, "gamma")).toHaveCount(0);
		await expectPane(page, "peeked project removed", "alpha");
		await expect(menu(page)).toBeVisible();
	});

	test("a colour picked in the pane saves once with the project's other fields", async ({
		page,
		harness,
	}) => {
		const { rpc } = await openList(page, harness.appBaseUrl);
		await page.getByTestId("session-scope-chip").click();
		await row(page, "alpha").hover();
		await expectPane(page, "hover alpha", "alpha");
		await expect(paneButton(page, "Teal")).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await paneButton(page, "Custom hue").click();
		const slider = pane(page).locator('input[type="range"]');
		await expect(slider).toHaveValue("210");
		await slider.evaluate((element) =>
			element.addEventListener("input", () => {
				const input = element as HTMLInputElement;
				input.dataset["steps"] = String(
					Number(input.dataset["steps"] ?? 0) + 1,
				);
			}),
		);
		const track = await slider.boundingBox();
		if (!track) throw new Error("hue slider is not rendered");
		const y = track.y + track.height / 2;
		await page.mouse.move(track.x + track.width * 0.6, y);
		await page.mouse.down();
		await page.mouse.move(track.x + track.width * 0.9, y, { steps: 12 });
		await page.mouse.up();
		const hue = Number(await slider.inputValue());
		const steps = Number(await slider.getAttribute("data-steps"));
		expect(hue).not.toBe(210);
		await expect(menu(page)).toBeVisible();
		await expect
			.poll(() => saves(rpc).at(-1))
			.toEqual({
				_tag: "SaveProject",
				slug: "alpha",
				title: "Alpha",
				folders: ["/workspace/alpha", "/workspace/alpha-docs"],
				setupScript: "pnpm install",
				sessionMode: "worktree",
				color: hue,
			});
		// The custom-hue pick plus every drag step, against what was sent.
		expect(saves(rpc).length).toBeLessThan((steps + 1) / 2);
		await expect(
			page
				.locator('#session-list a[data-session-id="peek-alpha"]')
				.locator(".project-mark"),
		).toHaveCSS("background-color", `oklch(0.78 0.14 ${hue})`);

		// Escape straight after a pick still saves it.
		await row(page, "gamma").hover();
		await paneButton(page, "Pink").click();
		await page.keyboard.press("Escape");
		await expect(menu(page)).toBeHidden();
		await expect
			.poll(() => saves(rpc).filter(({ slug }) => slug === "gamma"))
			.toEqual([
				{
					_tag: "SaveProject",
					slug: "gamma",
					title: "Gamma",
					folders: ["/workspace/gamma"],
					color: "pink",
				},
			]);
	});

	test("a failed colour save puts the saved colour back and says so", async ({
		page,
		harness,
	}) => {
		const { rpc } = await openList(page, harness.appBaseUrl, {
			failSave: true,
		});
		await page.getByTestId("session-scope-chip").click();
		await row(page, "alpha").hover();
		await paneButton(page, "Lime").click();
		await expect(paneButton(page, "Lime")).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect(
			page.getByRole("alert").filter({ hasText: "Couldn't save the colour" }),
		).toContainText("The project file is read-only.");
		await expect(paneButton(page, "Teal")).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(saves(rpc)).toHaveLength(1);
	});

	test("pane Edit opens the peeked project and pane Remove asks first", async ({
		page,
		harness,
	}, info) => {
		const { rpc } = await openList(page, harness.appBaseUrl);
		await page.getByTestId("session-scope-chip").click();
		await row(page, "beta").hover();
		await expectPane(page, "hover beta", "beta");
		// Edit right after a pick, before the save is back, opens on the pick.
		await paneButton(page, "Pink").click();
		await pane(page).getByTestId("session-scope-peek-edit").click();
		const dialog = page.getByRole("dialog", {
			name: "Edit project",
			exact: true,
		});
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("Project name")).toHaveValue("Beta");
		await expect(
			dialog.getByRole("button", { name: "Pink", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		await page.getByTestId("session-scope-chip").click();
		await row(page, "gamma").hover();
		await expectPane(page, "hover gamma", "gamma");
		await pane(page).getByTestId("session-scope-peek-remove").click();
		const confirm = page.locator("#confirm-modal");
		await expect(confirm).toBeVisible();
		await expect(confirm).toContainText("Gamma");
		await shot(page, info, "project-peek-remove-confirm");
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toBeHidden();
		expect(
			rpc.getRequests().filter(({ tag }) => tag === "RemoveProject"),
		).toHaveLength(0);
	});
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

	async function swipeLeft(target: Locator) {
		await target.evaluate((element) => {
			const box = element.getBoundingClientRect();
			const x0 = box.left + box.width * 0.8;
			const y = box.top + box.height / 2;
			const fire = (type: string, x: number) =>
				element.dispatchEvent(
					new PointerEvent(type, {
						pointerType: "touch",
						pointerId: 9,
						isPrimary: true,
						bubbles: true,
						cancelable: true,
						clientX: x,
						clientY: y,
					}),
				);
			fire("pointerdown", x0);
			fire("pointermove", x0 - 12);
			fire("pointermove", x0 - box.width * 0.7);
			fire("pointerup", x0 - box.width * 0.7);
			(element as HTMLElement).click();
		});
	}

	test("the Projects sheet keeps ⋯, swipe, Add and Select on 44px rows", async ({
		page,
		harness,
	}, info) => {
		const { rpc } = await openList(page, harness.appBaseUrl);
		await page.getByTestId("session-scope-chip").tap();
		await expect(menu(page)).toBeVisible();
		await expect(
			menu(page).getByText("Projects", { exact: true }),
		).toBeVisible();
		await expect(pane(page)).toHaveCount(0);
		const heights = await menu(page)
			.locator('[role="menuitemradio"], [role="menuitem"]')
			.evaluateAll((items) =>
				items.map((item) => item.getBoundingClientRect().height),
			);
		expect(heights.length).toBe(6);
		for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
		await expect(menu(page).getByTestId("session-scope-edit")).toHaveCount(3);
		const add = menu(page).getByRole("menuitem", { name: "Add a project…" });
		const select = menu(page).getByTestId("session-scope-select");
		await expect(add).toBeVisible();
		await expect(select).toBeVisible();
		expect((await add.boundingBox())?.y ?? 0).toBeLessThan(
			(await select.boundingBox())?.y ?? 0,
		);
		await shot(page, info, "project-peek-sheet");

		await row(page, "beta").getByTestId("session-scope-edit").tap();
		const dialog = page.getByRole("dialog", {
			name: "Edit project",
			exact: true,
		});
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("Project name")).toHaveValue("Beta");
		expect(new URL(page.url()).searchParams.get("p")).toBeNull();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		await page.getByTestId("session-scope-chip").tap();
		await swipeLeft(row(page, "gamma"));
		const confirm = page.locator("#confirm-modal");
		await expect(confirm).toBeVisible();
		await expect(confirm).toContainText("Gamma");
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toBeHidden();
		expect(new URL(page.url()).searchParams.get("p")).toBeNull();
		expect(
			rpc.getRequests().filter(({ tag }) => tag === "RemoveProject"),
		).toHaveLength(0);
	});
});
