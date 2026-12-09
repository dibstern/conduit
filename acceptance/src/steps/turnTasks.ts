import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { FLAKY_TEST_PROMPT, sessionIdOf } from "./launchingRows.js";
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
const openRow = (page: Page) =>
	tab(page).locator('[data-testid="turn-task"][data-open="true"]');
const prompt = (page: Page) => openRow(page).getByTestId("task-prompt");
const fold = (page: Page) => prompt(page).getByTestId("task-prompt-fold");
const promptText = (page: Page) => prompt(page).getByTestId("task-prompt-text");
const chips = (page: Page) => turn(page).getByTestId("turn-task-chip");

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
		name: "assert the turn's head chips",
		match: /^the turn's head chips read "(.+)"$/,
		// What a screen reader reads: a phone hides the noun, not from it.
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					chips(world.page).evaluateAll((all) =>
						all
							.map((chip) => {
								const copy = chip.cloneNode(true) as HTMLElement;
								for (const hidden of copy.querySelectorAll(
									'[aria-hidden="true"]',
								))
									hidden.remove();
								return copy.textContent?.trim();
							})
							.join(" · "),
					),
				)
				.toBe(match[1]);
		},
	},
	{
		name: "assert the turn has no head chips",
		match: /^the turn has no head chips$/,
		run: ({ world }) => expect(chips(world.page)).toHaveCount(0),
	},
	{
		name: "tap a head chip",
		match: /^I tap the "(subagent|shell|workflow|other|finished)" head chip$/,
		run: async ({ world, match }) => {
			await chips(world.page)
				.and(world.page.locator(`[data-kind="${match[1]}"]`))
				.click();
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert a Tasks group is in view",
		match: /^the (Subagents|Shells|Workflows|Other) group is in view$/,
		run: async ({ world, match }) => {
			await expect(tab(world.page)).toBeVisible();
			await expect(
				tab(world.page)
					.getByTestId("turn-tasks-group")
					.filter({
						has: world.page.locator("h3", { hasText: match[1] ?? "" }),
					}),
			).toBeInViewport();
		},
	},
	{
		name: "open a Tasks row's session from its arrow",
		match: /^I open the "([^"]+)" task's session$/,
		run: ({ world, match }) =>
			taskRow(world.page, match[1] ?? "")
				.getByTestId("turn-task-open")
				.click(),
	},
	{
		name: "assert a Tasks row has focus in view",
		match: /^the "([^"]+)" task row has focus and is in view$/,
		run: async ({ world, match }) => {
			const row = taskRow(world.page, match[1] ?? "");
			await expect(row).toBeFocused();
			await expect(row).toBeInViewport();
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
	{
		name: "open or close a Tasks row",
		match: /^I (?:open|close) the "([^"]+)" task( from the keyboard)?$/,
		run: async ({ world, match }) => {
			const toggle = taskRow(world.page, match[1] ?? "").getByTestId(
				"turn-task-toggle",
			);
			if (match[2]) {
				await toggle.focus();
				await world.page.keyboard.press("Enter");
			} else await toggle.click();
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the open Tasks row",
		match: /^the "([^"]+)" task is the open row(?:, listing nested "(.+)")?$/,
		run: async ({ world, match }) => {
			const row = taskRow(world.page, match[1] ?? "");
			await expect(openRow(world.page)).toHaveCount(1);
			await expect(row).toHaveAttribute("data-open", "true");
			await expect(row.getByTestId("turn-task-toggle")).toHaveAttribute(
				"aria-expanded",
				"true",
			);
			if (match[2])
				await expect(row.getByTestId("turn-task-nested-title")).toHaveText(
					match[2].split(" | "),
				);
		},
	},
	{
		name: "assert no Tasks row is open",
		match: /^no task is open$/,
		run: ({ world }) => expect(openRow(world.page)).toHaveCount(0),
	},
	{
		name: "assert the open row's usage",
		match: /^the open task's usage reads "(.+)"$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					openRow(world.page)
						.locator("dl > div")
						.evaluateAll((facts) =>
							facts
								.map(
									(fact) =>
										`${fact.querySelector("dt")?.textContent} ${fact.querySelector("dd")?.textContent}`,
								)
								.join(" | "),
						),
				)
				.toBe(match[1]);
		},
	},
	{
		name: "assert the open row's actions",
		match: /^the open task offers "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(
				openRow(world.page).locator(
					'[data-testid="turn-task-open"], [data-testid="turn-task-stop"]',
				),
			).toHaveText((match[1] ?? "").split(" | "));
		},
	},
	{
		name: "assert the open row has no prompt",
		match: /^the open task shows no prompt$/,
		run: ({ world }) => expect(prompt(world.page)).toHaveCount(0),
	},
	{
		name: "assert the open row's body columns",
		match: /^the open task's body is in (one|two) columns?$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					openRow(world.page)
						.getByTestId("turn-task-body")
						.evaluate(
							(body) =>
								getComputedStyle(body).gridTemplateColumns.split(" ").length,
						),
				)
				.toBe(match[1] === "one" ? 1 : 2);
		},
	},
	{
		name: "assert the prompt is folded",
		match: /^the prompt is folded to two lines( and has focus)?$/,
		run: async ({ world, match }) => {
			await expect(prompt(world.page)).toHaveAttribute(
				"data-expanded",
				"false",
			);
			await expect(fold(world.page)).toHaveAttribute("aria-expanded", "false");
			// Two lines tall, with more of the prompt clipped below them.
			await expect
				.poll(() =>
					fold(world.page)
						.locator("span")
						.first()
						.evaluate((clamp) => [
							Math.round(
								clamp.getBoundingClientRect().height /
									Number.parseFloat(getComputedStyle(clamp).lineHeight),
							),
							clamp.scrollHeight > clamp.clientHeight,
						]),
				)
				.toEqual([2, true]);
			if (match[1]) await expect(fold(world.page)).toBeFocused();
		},
	},
	{
		name: "hover the prompt",
		match: /^I hover the prompt$/,
		run: ({ world }) => fold(world.page).hover(),
	},
	{
		name: "assert the prompt's rule colour",
		match: /^the prompt's rule (is|is not) the agent's colour$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					fold(world.page).evaluate((button) => {
						const probe = document.createElement("i");
						probe.style.color = "var(--hue)";
						button.append(probe);
						const hue = getComputedStyle(probe).color;
						probe.remove();
						return getComputedStyle(button).borderLeftColor === hue;
					}),
				)
				.toBe(match[1] === "is");
		},
	},
	{
		name: "expand the prompt",
		match: /^I expand the prompt( from the keyboard)?$/,
		run: async ({ world, match }) => {
			if (match[1]) {
				await fold(world.page).focus();
				await world.page.keyboard.press("Enter");
				return;
			}
			await fold(world.page).click();
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the prompt is expanded",
		match:
			/^the prompt is expanded in ([0-9]+) paragraphs and Show less has focus$/,
		run: async ({ world, match }) => {
			await expect(prompt(world.page)).toHaveAttribute("data-expanded", "true");
			await expect(promptText(world.page).locator("p")).toHaveCount(
				Number(match[1]),
			);
			await expect(
				prompt(world.page).getByTestId("task-prompt-less"),
			).toBeFocused();
		},
	},
	{
		name: "scroll the prompt",
		match:
			/^I scroll the prompt (to the top|halfway|to the end|([0-9]+)px down|to ([0-9]+)px from the end)$/,
		run: ({ world, match }) =>
			promptText(world.page).evaluate(
				(text, [where, down, fromEnd]) => {
					const end = text.scrollHeight - text.clientHeight;
					text.scrollTop =
						where === "halfway"
							? Math.round(end / 2)
							: where === "to the end"
								? end
								: down
									? Number(down)
									: fromEnd
										? end - Number(fromEnd)
										: 0;
				},
				[match[1], match[2], match[3]],
			),
	},
	{
		name: "assert the prompt's fades",
		match: /^the prompt's fades read top ([0-9]+)px and bottom ([0-9]+)px$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					promptText(world.page).evaluate(
						(text) =>
							`${text.style.getPropertyValue("--fade-top")} ${text.style.getPropertyValue("--fade-bottom")}`,
					),
				)
				.toBe(`${match[1]}px ${match[2]}px`);
		},
	},
	{
		name: "copy the prompt",
		match: /^I copy the prompt from the keyboard$/,
		run: async ({ world }) => {
			await world.page
				.context()
				.grantPermissions(["clipboard-read", "clipboard-write"]);
			await prompt(world.page).getByTestId("task-prompt-copy").focus();
			await world.page.keyboard.press("Enter");
		},
	},
	{
		name: "assert the copied prompt",
		match:
			/^Copy reads "Copied" and the clipboard holds the flaky-test agent's prompt$/,
		run: async ({ world }) => {
			await expect(
				prompt(world.page).getByTestId("task-prompt-copy"),
			).toHaveText("Copied");
			await expect
				.poll(() => world.page.evaluate(() => navigator.clipboard.readText()))
				.toBe(FLAKY_TEST_PROMPT);
		},
	},
	{
		name: "fold the prompt from the keyboard",
		match: /^I fold the prompt with Show less from the keyboard$/,
		run: async ({ world }) => {
			await prompt(world.page).getByTestId("task-prompt-less").focus();
			await world.page.keyboard.press("Enter");
		},
	},
];
