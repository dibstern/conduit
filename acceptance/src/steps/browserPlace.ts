import { expect, type Page } from "@playwright/test";
import type { StepHandler } from "../runtime.js";
import { CHECKOUT, listTabs } from "./browserView.js";
import { setSessionRowStatus } from "./shared.js";

/** The project tree fixture's sessions: "Atlas session 1" is `myapp-1`, "Beacon session 1" is `beacon-1`. */
const sessionIdOf = (title: string) => {
	const [project, , index] = title.split(" ");
	return `${project === "Atlas" ? "myapp" : project?.toLowerCase()}-${index}`;
};

const tab = (sessionId: string, fields: Record<string, unknown>) => ({
	projectSlug: sessionId.split("-")[0],
	sessionId,
	loading: false,
	crashed: false,
	appearance: "page",
	viewport: { _tag: "fill" },
	yours: null,
	frameable: false,
	driverEpoch: 0,
	...fields,
});

/** Atlas session 1's agent drives the checkout beside an API docs tab; you drive Beacon session 1's status page. */
const tabsBySession: Record<string, Record<string, unknown>[]> = {
	"myapp-1": [
		tab("myapp-1", {
			tabId: CHECKOUT,
			visitId: "visit-checkout",
			url: "http://localhost:5173/checkout",
			title: "Checkout · harbor",
			driver: "agent",
			driverEpoch: 3,
		}),
		tab("myapp-1", {
			tabId: "tab-docs",
			visitId: null,
			url: "http://localhost:5173/docs/api",
			title: "API docs",
			driver: "user",
		}),
	],
	"beacon-1": [
		tab("beacon-1", {
			tabId: "tab-beacon-status",
			visitId: null,
			url: "http://localhost:4000/status",
			title: "Status · beacon",
			driver: "user",
		}),
	],
};

const placeSession = (page: Page, sessionId: string) =>
	page.locator(
		`[data-testid="browser-place-session"][data-session-id="${sessionId}"]`,
	);

export const browserPlaceHandlers: StepHandler[] = [
	{
		name: "seed Browser Tabs across the project tree's sessions",
		match: /^Browser Tabs are open in (.+)$/,
		run: ({ world, match }) => {
			const page = world.page;
			const ids = (match[1] ?? "").split(" and ").map(sessionIdOf);
			// Claude runs these sessions, so the pinned row names it.
			for (const id of ids)
				setSessionRowStatus(page, id, "idle", { accountId: "claude" });
			listTabs(
				page,
				ids.flatMap((id) => tabsBySession[id] ?? []),
			);
		},
	},
	{
		name: "start a fixture session's Run",
		match: /^(Atlas session \d+)'s Run is in progress$/,
		run: ({ world, match }) => {
			setSessionRowStatus(world.page, sessionIdOf(match[1] ?? ""), "busy", {
				accountId: "claude",
			});
		},
	},
	{
		name: "assert the Browser place's tab count",
		match: /^the Browser place reads (\d+ tabs?)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-place-count")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert the Browser place's sessions",
		match: /^the Browser place lists (.+)$/,
		run: async ({ world, match }) => {
			// "Atlas session 1 (2)" is the session's title, then its tab count.
			const expected = (match[1] ?? "")
				.split(", ")
				.map((entry) => entry.replace(/ \((\d+)\)$/, " $1"));
			await expect
				.poll(async () =>
					(
						await world.page
							.getByTestId("browser-place-session")
							.allInnerTexts()
					).map((text) => text.replace(/\s+/g, " ").trim()),
				)
				.toEqual(expected);
		},
	},
	{
		name: "choose a session in the Browser place",
		match: /^I choose (.+) in the Browser place$/,
		run: async ({ world, match }) => {
			await placeSession(world.page, sessionIdOf(match[1] ?? "")).click();
			// Park the pointer so the row's hover cannot leak into a shot.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the current session's row in the Browser place",
		match: /^(.+) is the current session in the Browser place$/,
		run: async ({ world, match }) => {
			const id = sessionIdOf(match[1] ?? "");
			await expect(world.page).toHaveURL(new RegExp(`/s/${id}(?:[/?]|$)`));
			await expect(world.page.getByTestId("browser-address")).toBeVisible();
			await expect(placeSession(world.page, id)).toHaveAttribute(
				"aria-current",
				"page",
			);
		},
	},
	{
		name: "assert the phone's full Browser view for a session",
		match: /^(.+) shows its Browser full screen$/,
		run: async ({ world, match }) => {
			const id = sessionIdOf(match[1] ?? "");
			await expect(world.page).toHaveURL(new RegExp(`/s/${id}(?:[/?]|$)`));
			await expect(world.page.getByTestId("browser-address")).toBeVisible();
			await expect(world.page.getByTestId("browser-close")).toBeVisible();
		},
	},
	{
		name: "assert the pinned Browser row's status",
		match: /^the pinned Browser row reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("browser-pinned-status")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "tap the pinned Browser row",
		match: /^I tap the pinned Browser row$/,
		run: async ({ world }) => {
			await world.page.getByTestId("browser-pinned-row").click();
		},
	},
	{
		name: "close every Browser Tab",
		match: /^every Browser Tab closes$/,
		run: ({ world }) => {
			listTabs(world.page, []);
		},
	},
	{
		name: "assert the Browser place is gone",
		match: /^the (pinned Browser row|Browser place) is gone$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId(
					match[1] === "Browser place" ? "browser-place" : "browser-pinned-row",
				),
			).toHaveCount(0);
		},
	},
];
