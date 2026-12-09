// Failure cases: a project's square follows its list position, so a reorder
// recolours it; a custom hue does not reach the square; the dialog opens on a
// colour other than the saved one; a picked swatch or hue never reaches
// SaveProject; a saved colour does not repaint the sidebar.
// Daemon persistence is covered by test/integration/daemon/project-colours.test.ts.
import { writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type {
	ProjectInfo,
	SessionInfo,
} from "../../../src/lib/shared-types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { mockWsRpc, type RpcMockControl } from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket } from "../helpers/ws-mock.js";

test.use({ recording: "chat-simple", viewport: { width: 1440, height: 900 } });
const controls = new WeakMap<Page, RpcMockControl>();
const TEAL = "rgb(47, 211, 192)";
const LIME = "rgb(143, 212, 90)";

async function openList(page: Page, baseUrl: string) {
	let projects: ProjectInfo[] = [
		{
			slug: "alpha",
			title: "Alpha",
			folders: ["/workspace/alpha"],
			color: "teal",
		},
		{ slug: "beta", title: "Beta", folders: ["/workspace/beta"], color: 200 },
	];
	const sessions: SessionInfo[] = projects.map((project, index) => ({
		accountId: null,
		id: `colour-${project.slug}`,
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
	return {
		rpc,
		reorder: () => {
			projects = [...projects].reverse();
			rpc.setProjects({ projects });
		},
	};
}

function mark(page: Page, slug: string) {
	return page
		.locator(`#session-list a[data-session-id="colour-${slug}"]`)
		.locator(".project-mark");
}

async function openEdit(page: Page, slug: string) {
	await page.getByTestId("session-scope-chip").click();
	const row = page
		.getByRole("menu", { name: "Project scope" })
		.getByRole("menuitemradio")
		.filter({ hasText: `project:${slug}` });
	await row.hover();
	await row.getByTestId("session-scope-edit").click();
	const dialog = page.getByRole("dialog", {
		name: "Edit project",
		exact: true,
	});
	await expect(dialog).toBeVisible();
	return dialog;
}

test.afterEach(async ({ page }, info) => {
	const saves =
		controls
			.get(page)
			?.getRequests()
			.filter(({ tag }) => tag === "SaveProject")
			.map(({ payload }) => ({
				slug: payload["slug"],
				color: payload["color"],
			})) ?? [];
	const artifact = info.outputPath("project-colours.json");
	writeFileSync(artifact, `${JSON.stringify({ saves }, null, 2)}\n`);
	await info.attach("project-colours-saves", {
		path: artifact,
		contentType: "application/json",
	});
});

test("saved colours survive a reorder and the dialog saves swatches and custom hues", async ({
	page,
	harness,
}, info) => {
	const { rpc, reorder } = await openList(page, harness.appBaseUrl);
	await expect(mark(page, "alpha")).toHaveCSS("background-color", TEAL);
	await expect(mark(page, "beta")).toHaveCSS(
		"background-color",
		"oklch(0.78 0.14 200)",
	);
	reorder();
	await expect(mark(page, "alpha")).toHaveCSS("background-color", TEAL);

	let dialog = await openEdit(page, "alpha");
	const swatches = dialog.getByRole("group", { name: "Project colour" });
	await expect(swatches.getByRole("button", { name: "Teal" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await swatches.getByRole("button", { name: "Lime" }).click();
	await expect(dialog.locator(".project-square")).toHaveCSS(
		"background-color",
		LIME,
	);
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	await expect(mark(page, "alpha")).toHaveCSS("background-color", LIME);

	dialog = await openEdit(page, "alpha");
	await dialog
		.getByRole("group", { name: "Project colour" })
		.getByRole("button", { name: "Custom hue" })
		.click();
	const slider = dialog.getByRole("slider", { name: "Custom hue" });
	await slider.focus();
	for (let step = 0; step < 5; step++) await slider.press("ArrowRight");
	await expect(slider).toHaveValue("215");
	const shot = info.outputPath("project-colours-dialog.png");
	await dialog.screenshot({ path: shot, animations: "disabled" });
	await info.attach("project-colours-dialog", {
		path: shot,
		contentType: "image/png",
	});
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toBeHidden();
	await expect(mark(page, "alpha")).toHaveCSS(
		"background-color",
		"oklch(0.78 0.14 215)",
	);
	expect(
		rpc
			.getRequests()
			.filter(({ tag }) => tag === "SaveProject")
			.map(({ payload }) => payload["color"]),
	).toEqual(["lime", 215]);
});
