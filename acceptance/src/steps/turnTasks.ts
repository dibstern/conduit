import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { sessionIdOf } from "./launchingRows.js";
import { requireRpcControl } from "./shared.js";

const turn = (page: Page) => page.locator("#messages .turn-activity").last();
const tab = (page: Page) => turn(page).getByTestId("turn-tasks");
const taskRow = (page: Page, title: string) =>
	tab(page)
		.getByTestId("turn-task")
		.filter({
			has: page
				.getByTestId("turn-task-title")
				.getByText(title, { exact: true }),
		});
const finished = (page: Page) => tab(page).getByTestId("turn-tasks-finished");

/** Replace the session row's fields, keeping the rest. */
function patchRow(
	page: Page,
	patch: (row: Record<string, unknown>) => Record<string, unknown>,
) {
	const rpc = requireRpcControl(page);
	const id = sessionIdOf(page);
	const row = (rpc.shellRows?.find(
		(candidate) => (candidate as { id?: string }).id === id,
	) ?? { id }) as Record<string, unknown>;
	rpc.setShellRows([
		...(rpc.shellRows ?? []).filter((candidate) => candidate !== row),
		patch(row),
	]);
}

export const turnTasksHandlers: StepHandler[] = [
	{
		name: "name a live task's command",
		match: /^the live "([^"]+)" task runs "([^"]+)"$/,
		run: ({ world, match }) =>
			patchRow(world.page, (row) => ({
				...row,
				backgroundTasks: (
					row["backgroundTasks"] as { description: string }[]
				).map((task) =>
					task.description === match[1] ? { ...task, detail: match[2] } : task,
				),
			})),
	},
	{
		name: "re-check the session's tasks",
		match: /^the server re-checks the session's tasks$/,
		// While it re-checks, the server keeps the last known tasks as stale.
		run: ({ world }) =>
			patchRow(world.page, (row) => ({
				...row,
				tasksChecking: true,
				staleTasks: row["backgroundTasks"],
				backgroundTasks: undefined,
			})),
	},
	{
		name: "select the turn Tasks tab",
		match: /^I select the turn Tasks tab$/,
		run: async ({ world }) => {
			const bar = turn(world.page).getByTestId("turn-show-bar");
			if ((await bar.getAttribute("data-layout")) === "menu") {
				await bar.getByTestId("surfacing-level").click();
				await world.page
					.getByRole("menu", { name: "Show, least to most", exact: true })
					.getByRole("menuitemradio", { name: "Tasks", exact: true })
					.click();
			} else await bar.getByRole("tab", { name: /^Tasks/ }).click();
			await expect(tab(world.page)).toBeVisible();
		},
	},
	{
		name: "assert the Tasks tab is picked",
		match: /^the turn shows its Tasks tab$/,
		run: async ({ world }) => {
			await expect(tab(world.page)).toBeVisible();
			await expect(turn(world.page).locator(".step-log:visible")).toHaveCount(
				0,
			);
			await expect(
				turn(world.page).getByRole("tab", { name: /^Tasks/ }),
			).toHaveAttribute("aria-selected", "true");
		},
	},
	{
		name: "assert the Tasks tab's groups",
		match: /^the Tasks tab groups read "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(
				tab(world.page).getByTestId("turn-tasks-group").locator("h3"),
			).toHaveText((match[1] ?? "").split(" | "));
		},
	},
	{
		name: "assert a Tasks row",
		match:
			/^the "([^"]+)" task is (running|checking) and reads "([^"]+)"(?: at "([^"]+)")?$/,
		run: async ({ world, match }) => {
			const [, title = "", state = "", detail = "", time] = match;
			const row = taskRow(world.page, title);
			await expect(row).toHaveAttribute(
				"data-state",
				state === "running" ? "running" : "unknown",
			);
			await expect(row.getByTestId("turn-task-detail")).toHaveText(detail);
			await expect(
				row.getByRole("img", { name: state, exact: true }),
			).toBeVisible();
			await expect(row.getByTestId("turn-task-stop")).toHaveCount(
				state === "running" ? 1 : 0,
			);
			if (state === "checking") await expect(row).toHaveCSS("opacity", "0.5");
			await expect(row.getByTestId("turn-task-time")).toHaveText(time ?? "");
		},
	},
	{
		name: "assert a Tasks row opens its child session",
		match: /^the "([^"]+)" task (offers an|has no) open arrow$/,
		run: async ({ world, match }) => {
			await expect(
				taskRow(world.page, match[1] ?? "").getByTestId("turn-task-open"),
			).toHaveCount(match[2] === "offers an" ? 1 : 0);
		},
	},
	{
		name: "toggle Finished",
		match: /^I (open|close) Finished$/,
		run: async ({ world }) => {
			await finished(world.page).click();
			// A pointer left on the toggle would paint its hover into the shot.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert Finished",
		match: /^Finished is (collapsed|open) with ([0-9]+) tasks$/,
		run: async ({ world, match }) => {
			const open = match[1] === "open";
			await expect(finished(world.page)).toHaveText(`Finished (${match[2]})`);
			await expect(finished(world.page)).toHaveAttribute(
				"aria-expanded",
				String(open),
			);
			await expect(
				tab(world.page).locator(
					'[data-testid="turn-task"][data-state="finished"], [data-testid="turn-task"][data-state="gone"]',
				),
			).toHaveCount(open ? Number(match[2]) : 0);
		},
	},
	{
		name: "assert a finished task",
		match: /^the finished "([^"]+)" task reads "([^"]+)"$/,
		run: async ({ world, match }) => {
			await expect(
				tab(world.page)
					.getByTestId("turn-task")
					.filter({ hasText: match[1] ?? "" })
					.getByTestId("turn-task-time"),
			).toHaveText(match[2] ?? "");
		},
	},
];
