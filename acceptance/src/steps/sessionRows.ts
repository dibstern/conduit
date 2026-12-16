import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import type { DraftListItem } from "../../../src/lib/contracts/ws-rpc.js";
import type {
	ProjectInfo,
	SessionInfo,
} from "../../../src/lib/shared-types.js";
import {
	freezeAnimations,
	screenshotLocator,
	waitForIcons,
} from "../../../test/e2e/helpers/visual-helpers.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import { tapAt } from "./composer.js";
import { requireRpcControl } from "./shared.js";

function titledRow(page: Page, title: string): Locator {
	return page.locator("#session-list .session-item").filter({
		has: page.locator(".session-item-title", { hasText: title }),
	});
}

const OPENCODE_ROW_ID = "row-opencode";

const failedDraft = {
	draftId: "draft-failed",
	projectSlug: "myapp",
	firstLine: "Fix the flaky sidebar test",
	updatedAt: PINNED_CLOCK_MS,
	imageCount: 0,
	fileCount: 0,
};

/** Replace the sidebar's Draft list and show the sidebar on a phone. */
async function showDraftRows(
	page: Page,
	rows: readonly DraftListItem[],
): Promise<void> {
	const rpc = requireRpcControl(page);
	await expect.poll(() => rpc.hasStream("SubscribeDrafts")).toBe(true);
	rpc.sendChunk("SubscribeDrafts", [rows]);
	if (!(await page.locator("#session-list").isVisible()))
		await page.getByTestId("session-bar-back").click();
}

export const sessionRowsHandlers: StepHandler[] = [
	{
		name: "seed textless Draft sidebar counts",
		match:
			/^the sidebar has a textless Draft with (\d+) images and (\d+) files$/,
		run: async ({ world, match }) => {
			await showDraftRows(world.page, [
				{
					draftId: "draft-label",
					projectSlug: "myapp",
					firstLine: "",
					updatedAt: PINNED_CLOCK_MS,
					imageCount: Number(match[1]),
					fileCount: Number(match[2]),
				},
			]);
		},
	},
	{
		name: "textless Draft sidebar label",
		match: /^the Draft sidebar label is (.+) with a paperclip$/,
		run: async ({ world, match }) => {
			const row = world.page.locator('[data-draft-id="draft-label"]');
			await expect(row.locator("[title]")).toHaveAttribute(
				"title",
				match[1] ?? "",
			);
			await expect(row.getByTestId("draft-attachment-icon")).toBeVisible();
		},
	},
	{
		name: "seed a failed Draft in the sidebar",
		match: /^the sidebar has a Draft whose launch failed with "([^"]+)"$/,
		run: async ({ world, match }) => {
			await showDraftRows(world.page, [
				{ ...failedDraft, launchError: match[1] ?? "" },
			]);
		},
	},
	{
		name: "edit the failed Draft elsewhere",
		match: /^the Draft is edited on another device$/,
		run: async ({ world }) => {
			await showDraftRows(world.page, [
				{ ...failedDraft, firstLine: "Fix the flaky sidebar test again" },
			]);
		},
	},
	{
		name: "assert the failed Draft's sidebar marker",
		match: /^the Draft sidebar row says it did not start: "([^"]+)"$/,
		run: async ({ world, match }) => {
			const marker = world.page
				.locator(`[data-draft-id="${failedDraft.draftId}"]`)
				.getByTestId("draft-launch-error");
			await expect(marker).toHaveText("Not started");
			await expect(marker).toHaveAttribute("title", match[1] ?? "");
		},
	},
	{
		name: "assert the Draft sidebar row has no launch error",
		match: /^the Draft sidebar row shows no launch error$/,
		run: async ({ world }) => {
			const row = world.page.locator(
				`[data-draft-id="${failedDraft.draftId}"]`,
			);
			await expect(row).toContainText("Fix the flaky sidebar test again");
			await expect(row.getByTestId("draft-launch-error")).toHaveCount(0);
		},
	},
	{
		name: "seed Flow session states",
		match: /^the sidebar has the Flow status fixture$/,
		run: async ({ world }) => {
			const rows: SessionInfo[] = (
				["working", "done-unread", "idle"] as const
			).map((attention) => ({
				id: `flow-${attention}`,
				title: `Flow ${attention}`,
				accountId: null,
				projectSlug: "myapp",
				status: attention === "working" ? "busy" : "idle",
				attention,
				updatedAt: PINNED_CLOCK_MS,
			}));
			const rpc = requireRpcControl(world.page);
			rpc.setShellRows(rows);
			rpc.setStubs({
				ListDaemonSessions: () => ({
					sessions: rows,
					availability: [],
					hasMore: false,
					nextCursor: null,
				}),
			});
			if (!(await world.page.locator("#session-list").isVisible()))
				await world.page.getByTestId("session-bar-back").click();
		},
	},
	{
		name: "assert Flow session states",
		match:
			/^the Flow session glyphs distinguish running and unread, and idle rows show none$/,
		run: async ({ world }) => {
			for (const [attention, variant] of [
				["working", "running"],
				["done-unread", "unread"],
			] as const) {
				const row = world.page.locator(
					`.session-item[data-session-id="flow-${attention}"]`,
				);
				const glyph = row.locator(`[data-flow-glyph="${variant}"]`);
				await expect(glyph).toBeVisible();
				await expect(glyph).toHaveCSS("width", "12px");
				await expect(glyph).toHaveCSS("height", "12px");
				await expect(glyph.locator("[data-flow-packet]")).toHaveCount(
					variant === "running" ? 1 : 0,
				);
			}
			await expect(
				world.page.locator(
					'.session-item[data-session-id="flow-idle"] .session-status-glyph',
				),
			).toHaveCount(0);
			await expect(
				world.page
					.locator('[data-session-id="flow-done-unread"]')
					.getByTestId("session-unread-dot"),
			).toBeVisible();
		},
	},
	{
		name: "assert static Running header",
		match: /^the Running group Flow glyph stays still$/,
		run: async ({ world }) => {
			const glyph = world.page
				.getByTestId("running-shelf-toggle")
				.locator('[data-flow-glyph="running"]');
			await expect(glyph).toBeVisible();
			await expect(glyph.locator("[data-flow-packet]")).toHaveCSS(
				"animation-name",
				"none",
			);
		},
	},
	{
		name: "reduce Flow motion",
		match: /^the (Flow )?motion preference is reduced$/,
		run: async ({ world }) => {
			await world.page.emulateMedia({ reducedMotion: "reduce" });
		},
	},
	{
		name: "assert static Flow packet",
		match: /^the Flow session packet is a static highlight$/,
		run: async ({ world }) => {
			const packet = world.page.locator(
				'[data-session-id="flow-working"] [data-flow-packet]',
			);
			await expect(packet).toHaveCSS("animation-name", "none");
			await expect(packet).toHaveAttribute("stroke-dasharray", "30 100");
			await expect(packet).toHaveCSS("stroke-dashoffset", "-30px");
		},
	},
	{
		name: "seed session groups",
		match: /^the sidebar has the session group fixture$/,
		run: async ({ world }) => {
			const rows: SessionInfo[] = (
				["pinned", "running", "idle"] as const
			).flatMap((group) =>
				Array.from({ length: 3 }, (_, i) => ({
					id: `${group}-${i}`,
					accountId: null,
					projectSlug: "myapp",
					title: `${group} task ${i + 1}`,
					status: group === "running" ? "busy" : "idle",
					attention: group === "running" ? "working" : "idle",
					...(group === "pinned" ? { pinnedAt: PINNED_CLOCK_MS } : {}),
				})),
			);
			const rpc = requireRpcControl(world.page);
			rpc.setShellRows(rows);
			rpc.setStubs({
				ListDaemonSessions: () => ({
					sessions: rows,
					availability: [],
					hasMore: false,
					nextCursor: null,
				}),
			});
			const list = world.page.locator("#session-list");
			if (!(await list.isVisible()))
				await world.page.getByTestId("session-bar-back").click();
			await expect(list).toBeVisible();
		},
	},
	{
		name: "toggle a session group",
		match: /^I (collapse|expand) the (pinned|running|idle) session group$/,
		run: async ({ world, match }) => {
			const toggle = world.page.getByTestId(`${match[2]}-shelf-toggle`);
			await expect(toggle).toHaveAttribute(
				"aria-expanded",
				String(match[1] === "collapse"),
			);
			await toggle.click();
		},
	},
	{
		name: "session group visibility",
		match:
			/^the (pinned|running|idle) session group is (collapsed|expanded) with (\d+) rows$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId(`${match[1]}-shelf-toggle`),
			).toHaveAttribute("aria-expanded", String(match[2] === "expanded"));
			await expect(
				world.page.locator(`#${match[1]}-shelf-rows .session-item`),
			).toHaveCount(Number(match[3]));
		},
	},
	{
		name: "reload session group preferences",
		match: /^I reload the session group list$/,
		run: async ({ world }) => {
			await world.page.reload();
			await expect(world.page.locator("#layout")).toBeVisible();
			if (!(await world.page.locator("#session-list").isVisible()))
				await world.page.getByTestId("session-bar-back").click();
		},
	},
	{
		name: "seed worktree and Local session rows",
		match:
			/^the sidebar has an existing worktree on (.+), a new worktree on (.+) and a Local session on (.+)$/,
		run: ({ world, match }) => {
			const rows: SessionInfo[] = [
				{
					accountId: null,
					id: "row-existing",
					title: "Existing worktree",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: PINNED_CLOCK_MS - 60_000,
					workspace: {
						cause: "user",
						origin: "existing",
						worktrees: { "/myapp": "/worktrees/existing" },
					},
					git: { branch: match[1] ?? "", worktree: "existing", merged: false },
				},
				{
					accountId: null,
					id: "row-new",
					title: "New worktree",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: PINNED_CLOCK_MS - 120_000,
					workspace: {
						cause: "launch",
						origin: "conduit",
						worktrees: { "/myapp": "/worktrees/new" },
					},
					git: { branch: match[2] ?? "", worktree: "new", merged: false },
				},
				{
					accountId: null,
					id: "row-local",
					title: "Local session",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: PINNED_CLOCK_MS - 180_000,
					// A project's primary folder can itself be a linked checkout.
					git: { branch: match[3] ?? "", worktree: "primary", merged: false },
				},
			];
			requireRpcControl(world.page).setShellRows(rows);
		},
	},
	{
		name: "seed separate project session rows",
		match:
			/^the sidebar has sessions in two projects for a shared repository and one project for a lone repository$/,
		run: ({ world }) => {
			const projects: ProjectInfo[] = [
				{
					slug: "myapp",
					title: "Checkout one",
					color: "violet",
					folders: ["/myapp"],
					repositoryIdentities: {
						"/myapp": {
							key: "example.test/team/shared",
							name: "Shared",
							root: "/myapp",
						},
					},
				},
				{
					slug: "checkout-two",
					title: "Checkout two",
					color: "orange",
					folders: ["/workspaces/shared-two"],
					repositoryIdentities: {
						"/workspaces/shared-two": {
							key: "example.test/team/shared",
							name: "Shared",
							root: "/workspaces/shared-two",
						},
					},
				},
				{
					slug: "solo",
					title: "Solo checkout",
					color: "teal",
					folders: ["/workspaces/solo"],
					repositoryIdentities: {
						"/workspaces/solo": {
							key: "example.test/team/solo",
							name: "Solo",
							root: "/workspaces/solo",
						},
					},
				},
			];
			const rows: SessionInfo[] = [
				{
					accountId: null,
					id: "row-project-one",
					title: "First project session",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: PINNED_CLOCK_MS - 60_000,
					git: { branch: "main" },
				},
				{
					accountId: null,
					id: "row-project-two",
					title: "Second project session",
					status: "idle",
					projectSlug: "checkout-two",
					updatedAt: PINNED_CLOCK_MS - 120_000,
					git: { branch: "main" },
				},
				{
					accountId: null,
					id: "row-solo",
					title: "Lone repository session",
					status: "idle",
					projectSlug: "solo",
					updatedAt: PINNED_CLOCK_MS - 180_000,
					git: { branch: "main" },
				},
			];
			const rpc = requireRpcControl(world.page);
			rpc.setProjects({ projects });
			rpc.setStubs({
				ListDaemonSessions: ({ scope }) => ({
					sessions: rows.filter((row) => !scope || row.projectSlug === scope),
					availability: [],
					hasMore: false,
					nextCursor: null,
				}),
			});
			rpc.setShellRows(rows);
		},
	},
	{
		name: "seed an OpenCode session row",
		match: /^the sidebar has an OpenCode session titled "([^"]+)"$/,
		run: ({ world, match }) => {
			requireRpcControl(world.page).setShellRows([
				{
					accountId: "opencode",
					id: OPENCODE_ROW_ID,
					title: match[1] ?? "",
					status: "idle",
					projectSlug: "myapp",
					updatedAt: PINNED_CLOCK_MS - 60_000,
					// A non-Claude model provider is what marks the row as OpenCode.
					model: { model: "gpt-5.1", provider: "openai" },
				} satisfies SessionInfo,
			]);
		},
	},
	{
		// session.renamed has no daemon message: committing it re-projects the
		// session, and the shell stream upserts the row with its new title.
		name: "rename the OpenCode session from the server",
		match: /^the server renames the OpenCode session to "([^"]+)"$/,
		run: ({ world, match }) => {
			const rpc = requireRpcControl(world.page);
			const row = rpc.shellRows?.find(
				(candidate) => (candidate as SessionInfo).id === OPENCODE_ROW_ID,
			);
			if (!row) throw new Error("The OpenCode session row was not seeded");
			rpc.upsertShellRow({
				...(row as SessionInfo),
				title: match[1] ?? "",
			});
		},
	},
	{
		name: "OpenCode session row title",
		match: /^the OpenCode session row shows the title "([^"]+)"$/,
		run: async ({ world, match }) => {
			const title = world.page
				.locator(`#session-list [data-session-id="${OPENCODE_ROW_ID}"]`)
				.locator(".session-title-inner");
			await expect(title).toHaveText(match[1] ?? "");
			// Let a rename's one-shot gleam end so the baseline holds the settled row.
			await expect(title).not.toHaveClass(/session-title-gleam/);
		},
	},
	{
		name: "select All projects in the session list",
		match: /^I select All projects in the session list$/,
		run: async ({ world }) => {
			await world.page.getByTestId("session-scope-chip").click();
			await world.page
				.getByRole("menuitemradio", { name: "All projects", exact: true })
				.click();
			await expect(world.page.getByTestId("session-scope-chip")).toHaveText(
				"All projects",
			);
		},
	},
	{
		name: "session row project and git icon",
		match:
			/^the "([^"]+)" session row shows project "([^"]+)" and (?:a (worktree|branch) icon for "([^"]+)"|no git icon)$/,
		run: async ({ world, match }) => {
			const row = titledRow(world.page, match[1] ?? "");
			await expect(row.locator(".session-item-project-name")).toHaveText(
				match[2] ?? "",
			);
			const git = row.getByTestId("session-git");
			if (!match[3]) {
				await expect(git).toHaveCount(0);
				return;
			}
			await expect(git).toBeVisible();
			await expect(git).toHaveAttribute("data-kind", match[3]);
			const branch = (match[4] ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			await expect(git).toHaveAccessibleName(new RegExp(branch));
			await expect(row).toHaveAccessibleName(new RegExp(branch));
			await expect(row.locator("code")).toHaveCount(0);
		},
	},
	{
		name: "session row last update",
		match: /^the "([^"]+)" session row was last updated "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(
				titledRow(world.page, match[1] ?? "").locator(".session-item-meta"),
			).toHaveText(match[2] ?? "");
		},
	},
	{
		name: "hover a session row's git icon",
		match: /^I hover the git icon on the "([^"]+)" session row$/,
		run: async ({ world, match }) => {
			await titledRow(world.page, match[1] ?? "")
				.getByTestId("session-git")
				.hover();
		},
	},
	{
		name: "tap a session row's git icon",
		match: /^I tap the git icon on the "([^"]+)" session row$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const icon = titledRow(page, match[1] ?? "").getByTestId("session-git");
			// The session list slides open; a trial click waits until the icon stops moving.
			await icon.click({ trial: true });
			const box = await icon.boundingBox();
			if (!box) throw new Error("The git icon is not visible");
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Emulation.setTouchEmulationEnabled", {
				enabled: true,
				maxTouchPoints: 1,
			});
			await tapAt(cdp, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
		},
	},
	{
		name: "git tooltip text",
		match: /^the git tooltip reads "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByRole("tooltip")).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "seed session state rows",
		match:
			/^the sidebar has an unread, a working, a pinned, a reply-needed and an idle session$/,
		run: async ({ world }) => {
			const git = { branch: "main" };
			const rows: SessionInfo[] = (
				[
					["Unread row", "done-unread", { git }],
					["Working row", "working", { git, status: "busy" }],
					["Pinned row", "idle", { git, pinnedAt: PINNED_CLOCK_MS }],
					["Reply row", "needs-reply", { git }],
					// No git, so the row also shows no git icon.
					["Idle row", "idle", {}],
				] as const
			).map(([title, attention, extra], i) => ({
				accountId: null,
				id: `state-${i}`,
				title,
				status: "idle",
				projectSlug: "myapp",
				attention,
				updatedAt: PINNED_CLOCK_MS - (i + 1) * 60_000,
				...extra,
			}));
			const rpc = requireRpcControl(world.page);
			rpc.setShellRows(rows);
			rpc.setStubs({
				ListDaemonSessions: () => ({
					sessions: rows,
					availability: [],
					hasMore: false,
					nextCursor: null,
				}),
			});
			if (!(await world.page.locator("#session-list").isVisible()))
				await world.page.getByTestId("session-bar-back").click();
		},
	},
	{
		name: "session row state word",
		match:
			/^the "([^"]+)" session row(?:'s state reads "([^"]+)"| shows no state)$/,
		run: async ({ world, match }) => {
			const state = titledRow(world.page, match[1] ?? "").getByTestId(
				"session-state",
			);
			if (match[2]) await expect(state).toHaveText(match[2]);
			else await expect(state).toHaveCount(0);
		},
	},
	{
		name: "save repository session row screenshot",
		match: /^the session list grouping screenshot is saved as ([a-z0-9-]+)$/,
		run: async ({ world, match }) => {
			await waitForIcons(world.page);
			await freezeAnimations(world.page);
			const screenshot = await screenshotLocator(
				world.page.locator("#session-list"),
			);
			const directory = resolve("acceptance/visual/artifacts");
			await mkdir(directory, { recursive: true });
			const path = resolve(directory, `${match[1]}.png`);
			await writeFile(path, screenshot);
			world.artifacts.push(path);
			console.log(`ARTIFACT ${path}`);
		},
	},
];
