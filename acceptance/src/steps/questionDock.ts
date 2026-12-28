import { expect, type Page } from "@playwright/test";
import type { Approval } from "../../../src/lib/shared-types.js";
import type { StepHandler } from "../runtime.js";
import { requireRpcControl, sentInput } from "./shared.js";

type Question = Extract<Approval, { _tag: "question" }>["questions"][number];

const sequences = new WeakMap<Page, number>();
export const nextSequence = (page: Page): number => {
	const sequence = (sequences.get(page) ?? 0) + 1;
	sequences.set(page, sequence);
	return sequence;
};

const database: Question = {
	question: "Which database should I use?",
	header: "database",
	options: [
		{ label: "PostgreSQL", description: "Relational database" },
		{ label: "MongoDB", description: "Document database" },
	],
	multiSelect: false,
	custom: true,
};

/** Taller than a phone, in paragraphs, steps and a command, with a tag to keep as text. */
const long: Question = {
	question: [
		"Native pages are on main. The last thing I can't do is check the stream on your real iPhone, and the epic waits on that.",
		"1. Update the server. This restarts conduit and interrupts running sessions, including this one. Run in a terminal:",
		"```\nnode ~/conduit/cli.js service install --port 2633 --host 127.0.0.1 --config ~/.conduit\n```",
		"2. On the iPhone, reload conduit and open <session>'s Browser tab.\nTurn on Stream stats in the tab menu.",
		"3. Send me the frames per second and the lag, on Wi-Fi and on cellular if you can.",
		"On a simulated slow link the lag was about 123 to 168ms, which misses the 100ms target.",
		"What do you want to do about the iPhone check?",
	].join("\n\n"),
	header: "iPhone check",
	options: [
		{
			label: "I'll test it",
			description: "Best sent as a custom answer with your numbers.",
		},
		{
			label: "Close without it",
			description:
				"I close the tickets and record that no real iPhone was checked.",
		},
		{
			label: "Leave it open",
			description: "Everything stays shipped. The epic stays open.",
		},
	],
	multiSelect: false,
	custom: true,
};

const shapes: Record<string, Question> = {
	"": database,
	" secret": {
		question: "What is the deploy token?",
		header: "token",
		options: [],
		multiSelect: false,
		custom: false,
		isSecret: true,
	},
	" multi-select": {
		question: "Which checks should run?",
		header: "checks",
		options: [
			{ label: "Alpha", description: "" },
			{ label: "Beta", description: "" },
			{ label: "Gamma", description: "" },
		],
		multiSelect: true,
		custom: true,
	},
	" options-only": { ...database, custom: false },
	" long": long,
};

/** A set: Database, Migrations, then Seed data, each with options and typed text. */
const questionSet: Question[] = [
	database,
	{
		question: "Should I add migrations now?",
		header: "migrations",
		options: [
			{ label: "Yes, now", description: "Write the first migration" },
			{ label: "Later", description: "Use db push until then" },
		],
		multiSelect: false,
		custom: true,
	},
	{
		question: "Where should seed data come from?",
		header: "seed data",
		options: [
			{ label: "The fixtures", description: "Same data as the tests" },
			{ label: "Generate it", description: "Faker, 500 orders" },
		],
		multiSelect: false,
		custom: true,
	},
];

/** Upserts blocking requests, each asking its questions, with no tool part,
 *  as when the ask beats its tool event. */
function ask(
	page: Page,
	provider: "claude" | "opencode",
	requests: readonly (readonly Question[])[],
): void {
	const sessionId =
		provider === "claude" ? "sess-bound-claude" : "sess-bound-opencode";
	requireRpcControl(page).sendChunk(
		"SubscribeApprovals",
		requests.map((questions, index) => ({
			_tag: "upsert",
			sequence: nextSequence(page),
			item: {
				_tag: "question",
				sessionId,
				toolId: `dock-question-${index}`,
				toolUseId: `dock-question-${index}-call`,
				providerId: provider,
				questions: [...questions],
			} satisfies Approval,
		})),
	);
}

const dock = (page: Page) => page.getByTestId("question-dock");
const dockBody = (page: Page) => page.getByTestId("question-dock-body");
const primary = (page: Page) => page.getByTestId("answer-primary");

export const questionDockHandlers: StepHandler[] = [
	{
		name: "stub docked question answers",
		match: /^the docked question answers are stubbed$/,
		run: ({ world }) => {
			const rpc = requireRpcControl(world.page);
			// The daemon takes an answered or rejected row out of the approvals feed.
			const settle = ({ toolId }: { toolId: string }): { ok: true } => {
				rpc.sendChunk("SubscribeApprovals", [
					{ _tag: "remove", id: toolId, sequence: nextSequence(world.page) },
				]);
				return { ok: true };
			};
			rpc.setStubs({ AnswerQuestion: settle, RejectQuestion: settle });
		},
	},
	{
		name: "ask a blocking question",
		match:
			/^(Claude|OpenCode) asks a blocking( secret| multi-select| options-only| long)? question(?: that is not in the transcript)?$/,
		run: ({ world, match }) => {
			const shape = shapes[match[2] ?? ""];
			if (!shape) throw new Error(`Unknown question shape: ${match[2]}`);
			ask(world.page, match[1] === "Claude" ? "claude" : "opencode", [[shape]]);
		},
	},
	{
		name: "ask two blocking questions",
		match: /^Claude asks two blocking questions$/,
		run: ({ world }) => {
			ask(world.page, "claude", [
				[database],
				[shapes[" multi-select"] ?? database],
			]);
		},
	},
	{
		name: "ask a blocking set of three questions",
		match: /^Claude asks a blocking set of three questions$/,
		run: ({ world }) => {
			ask(world.page, "claude", [questionSet]);
		},
	},
	{
		name: "ask a blocking set of two long questions",
		match: /^Claude asks a blocking set of two long questions$/,
		run: ({ world }) => {
			ask(world.page, "claude", [[long, { ...long, header: "Again" }]]);
		},
	},
	{
		name: "ask an overflowing blocking set behind one more",
		match:
			/^OpenCode asks a blocking set of seven questions and one more question$/,
		run: ({ world }) => {
			const more = ["Connection pool", "Backups", "Monitoring", "Access"].map(
				(header) => ({ ...database, header }),
			);
			ask(world.page, "opencode", [[...questionSet, ...more], [database]]);
		},
	},
	{
		name: "assert the dock tabs",
		match: /^the dock tabs are (.+) with (.+) current$/,
		run: async ({ world, match }) => {
			const tabs = (match[1] ?? "").split(", ").map((tab) => {
				const name = tab.replace(/ answered$/, "");
				return { name, answered: name !== tab };
			});
			const list = dock(world.page).getByRole("tablist", { name: "Questions" });
			await expect(list.getByRole("tab")).toHaveCount(tabs.length);
			for (const [index, { name, answered }] of tabs.entries()) {
				const tab = list.getByRole("tab").nth(index);
				await expect(tab).toHaveAccessibleName(
					answered ? `${name}, answered` : name,
				);
				await expect(tab).toHaveText(answered ? `✓${name}` : name);
				await expect(tab).toHaveAttribute(
					"aria-selected",
					String(name === match[2]),
				);
			}
		},
	},
	{
		name: "assert no question card",
		match: /^no question card is in the transcript$/,
		run: async ({ world }) => {
			await expect(world.page.locator(".question-card")).toHaveCount(0);
		},
	},
	{
		name: "choose a dock option",
		match: /^I choose (.+) in the dock$/,
		run: async ({ world, match }) => {
			// A click, not check(): the dock moves on, so the radio is gone after it.
			await dock(world.page)
				.getByRole("radio", { name: match[1] ?? "" })
				.click();
			// The next question's option now sits under the pointer; move off it.
			await world.page.mouse.move(0, 0);
		},
	},
	{
		name: "assert the primary action",
		match: /^the primary action reads (Next|Submit) and is (disabled|enabled)$/,
		run: async ({ world, match }) => {
			await expect(primary(world.page)).toHaveText(match[1] ?? "");
			if (match[2] === "disabled")
				await expect(primary(world.page)).toBeDisabled();
			else await expect(primary(world.page)).toBeEnabled();
		},
	},
	{
		name: "choose a question tab",
		match: /^I choose the (.+) question tab$/,
		run: async ({ world, match }) => {
			await dock(world.page)
				.getByRole("tab", { name: new RegExp(`^${match[1]}(, answered)?$`) })
				.click();
		},
	},
	{
		name: "assert the shown question and its pick",
		match: /^the dock asks (.+) with (.+) picked$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("question-dock-question")).toHaveText(
				match[1] ?? "",
			);
			await expect(
				dock(world.page).getByRole("radio", { name: match[2] ?? "" }),
			).toBeChecked();
		},
	},
	{
		name: "assert the docked set",
		match: /^the docked set is sent as (.+)$/,
		run: async ({ world, match }) => {
			const rpc = requireRpcControl(world.page);
			const request = await rpc.waitForRequest(
				(candidate) => candidate.tag === "AnswerQuestion",
			);
			expect(request.payload["toolId"]).toBe("dock-question-0");
			expect(request.payload["answers"]).toEqual(
				Object.fromEntries(
					(match[1] ?? "").split(", ").map((answer, i) => [String(i), answer]),
				),
			);
			expect(
				rpc.getRequests().filter((sent) => sent.tag === "AnswerQuestion"),
			).toHaveLength(1);
			await expect(dock(world.page)).toHaveCount(0);
		},
	},
	{
		name: "assert the Answer box text",
		match: /^the Answer box reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#answer-input")).toHaveValue(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert overflowing tabs scroll",
		match:
			/^the dock tabs scroll while \+(\d+) more, Collapse and Skip stay in view$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const list = dock(page).getByRole("tablist", { name: "Questions" });
			await expect(list.getByRole("tab")).toHaveCount(7);
			const fits = await list.evaluate((el) => ({
				overflows: el.scrollWidth > el.clientWidth,
				scrolls: getComputedStyle(el).overflowX === "auto",
			}));
			expect(fits).toEqual({ overflows: true, scrolls: true });
			await expect(page.getByTestId("question-dock-more")).toHaveText(
				`+${match[1]} more`,
			);
			const listBox = await list.boundingBox();
			for (const id of [
				"question-dock-more",
				"question-dock-toggle",
				"question-dock-skip",
			]) {
				const control = page.getByTestId(id);
				await expect(control).toBeInViewport({ ratio: 1 });
				const box = await control.boundingBox();
				if (!listBox || !box) throw new Error(`${id} has no bounds`);
				expect(box.x).toBeGreaterThanOrEqual(listBox.x + listBox.width);
			}
			await list.getByRole("tab").last().click();
			await expect(list.getByRole("tab").last()).toBeInViewport({ ratio: 1 });
			await expect(page.getByTestId("question-dock-question")).toHaveText(
				database.question,
			);
		},
	},
	{
		name: "assert Answer mode over a parked draft",
		match: /^the question docks in Answer mode with the draft parked$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(dock(page)).toHaveCount(1);
			// The tool isn't in the transcript yet, and still no orphan card shows.
			await expect(page.locator(".question-card")).toHaveCount(0);
			await expect(page.getByTestId("question-dock-asker")).toHaveText(
				"Claude asks",
			);
			await expect(page.getByTestId("question-dock-header")).toHaveText(
				"Database",
			);
			await expect(
				page
					.getByRole("radiogroup", { name: "Which database should I use?" })
					.getByRole("radio"),
			).toHaveCount(2);
			await expect(page.locator("#answer-input")).toBeFocused();
			await expect(page.getByTestId("answer-primary")).toHaveText("Answer");
			await expect(page.getByTestId("answer-primary")).toBeDisabled();
			await expect(page.getByTestId("answer-parked-hint")).toHaveText(
				"Your draft is saved",
			);
			const composer = page.locator("#input-area");
			for (const hidden of [
				"#input",
				"#send",
				'[data-testid="composer-words-row"]',
				'[data-testid="model-picker-trigger"]',
				'[data-testid="file-attachment-chip"]',
			]) {
				await expect(composer.locator(hidden)).toHaveCount(0);
			}
			// The Add Files click left the pointer over an option; move it off for the shot.
			await page.mouse.move(0, 0);
		},
	},
	{
		name: "type into the Answer box",
		match: /^I type (.+) into the Answer box$/,
		run: async ({ world, match }) => {
			await world.page.locator("#answer-input").fill(match[1] ?? "");
		},
	},
	{
		name: "press the primary action",
		match: /^I press (Answer|Next|Submit)$/,
		run: async ({ world, match }) => {
			await expect(primary(world.page)).toHaveText(match[1] ?? "");
			await primary(world.page).click();
		},
	},
	{
		name: "assert the docked answer",
		match: /^the docked answer is sent as (.+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "AnswerQuestion",
			);
			expect(request.payload["toolId"]).toBe("dock-question-0");
			expect(request.payload["answers"]).toEqual({ "0": match[1] });
		},
	},
	{
		name: "assert the parked draft returns",
		match: /^the composer returns with (.+) and both files$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(dock(page)).toHaveCount(0);
			await expect(page.locator("#input")).toHaveValue(match[1] ?? "");
			await expect(page.getByTestId("file-attachment-chip")).toHaveCount(2);
			await expect(page.locator("#input")).toBeFocused();
			await expect(page.locator("#send")).toBeVisible();
		},
	},
	{
		name: "assert a masked secret",
		match: /^the Answer box masks (.+) and keeps it out of every draft$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const secret = match[1] ?? "";
			const box = page.locator("#answer-input");
			await expect(box).toHaveAttribute("type", "password");
			await expect(box).toHaveAttribute(
				"placeholder",
				"Type the secret answer",
			);
			await expect(box).toHaveValue(secret);
			const stored = await page.evaluate(() =>
				[sessionStorage, localStorage]
					.flatMap((storage) =>
						Object.keys(storage).map((key) => storage.getItem(key) ?? ""),
					)
					.join("\n"),
			);
			expect(stored).not.toContain(secret);
			const synced = requireRpcControl(page)
				.getRequests()
				.filter(
					(request) =>
						request.tag === "SyncInputDraft" &&
						JSON.stringify(request.payload).includes(secret),
				);
			expect(synced).toHaveLength(0);
		},
	},
	{
		name: "tick dock options",
		match: /^I tick (.+) and (.+) in the dock$/,
		run: async ({ world, match }) => {
			for (const label of [match[1], match[2]]) {
				await dock(world.page)
					.getByRole("checkbox", { name: label ?? "" })
					.check();
			}
		},
	},
	{
		name: "assert an options-only Answer box",
		match: /^the Answer box is disabled with (.+)$/,
		run: async ({ world, match }) => {
			const box = world.page.locator("#answer-input");
			await expect(box).toBeDisabled();
			await expect(box).toHaveAttribute("placeholder", match[1] ?? "");
		},
	},
	{
		name: "skip the docked question",
		match: /^I skip the docked question$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("question-dock-asker")).toHaveText(
				"OpenCode asks",
			);
			await world.page.getByTestId("question-dock-skip").click();
		},
	},
	{
		name: "assert the docked question is rejected",
		match: /^the docked question is rejected$/,
		run: async ({ world }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "RejectQuestion",
			);
			expect(request.payload["toolId"]).toBe("dock-question-0");
			await expect(dock(world.page)).toHaveCount(0);
		},
	},
	{
		name: "open Answer options from the keyboard",
		match: /^I open the Answer options from the keyboard$/,
		run: async ({ world }) => {
			const trigger = world.page.getByRole("button", {
				name: "Answer options",
			});
			await trigger.focus();
			await world.page.keyboard.press("Enter");
		},
	},
	{
		name: "assert the Answer options",
		match:
			/^the Answer options offer only Send as a message instead, which interrupts the agent$/,
		run: async ({ world }) => {
			const menu = world.page.getByRole("menu", { name: "Answer options" });
			const items = menu.getByRole("menuitem");
			await expect(items).toHaveCount(1);
			await expect(items).toContainText("Send as a message instead");
			await expect(items).toContainText(
				"Interrupts the agent; the question stays unanswered",
			);
			await expect(items).toBeFocused();
		},
	},
	{
		name: "choose Send as a message instead",
		match: /^I choose Send as a message instead from the keyboard$/,
		run: async ({ world }) => {
			await world.page.keyboard.press("Enter");
		},
	},
	{
		name: "assert the answer went as a message",
		match:
			/^(.+) is sent as a message and the question stays docked over the parked draft$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const rpc = requireRpcControl(page);
			const request = await rpc.waitForRequest(
				(candidate) => candidate.tag === "input.submit",
			);
			expect(sentInput(request)?.["text"]).toBe(match[1]);
			expect(
				rpc
					.getRequests()
					.filter((candidate) => candidate.tag === "AnswerQuestion"),
			).toHaveLength(0);
			await expect(dock(page)).toHaveCount(1);
			await expect(page.locator("#answer-input")).toHaveValue("");
			await expect(page.getByTestId("answer-parked-hint")).toHaveText(
				"Your draft is saved",
			);
		},
	},
	{
		name: "assert one question at a time",
		match: /^the dock shows the first question with (\d+) more$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(page.getByTestId("question-dock-question")).toHaveText(
				database.question,
			);
			await expect(page.getByTestId("question-dock-more")).toHaveText(
				`+${match[1]} more`,
			);
		},
	},
	{
		name: "collapse the dock",
		match: /^I collapse the dock$/,
		run: async ({ world }) => {
			const toggle = world.page.getByTestId("question-dock-toggle");
			await expect(toggle).toHaveAttribute("aria-expanded", "true");
			await toggle.click();
		},
	},
	{
		name: "assert a collapsed dock",
		match: /^the dock is collapsed to its question line$/,
		run: async ({ world }) => {
			const page = world.page;
			const toggle = page.getByRole("button", { name: "Expand question" });
			await expect(toggle).toHaveAttribute("aria-expanded", "false");
			await expect(dock(page)).toContainText(database.question);
			await expect(dock(page).getByRole("radio")).toHaveCount(0);
		},
	},
	{
		name: "assert an Answer anytime strip over the normal composer",
		match: /^(.+) waits on an Answer anytime strip$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(dock(page)).toHaveAttribute("data-form", "strip");
			await expect(dock(page)).toContainText("Answer anytime");
			await expect(page.getByTestId("question-strip-question")).toHaveText(
				match[1] ?? "",
			);
			await expect(dock(page).getByRole("radio")).toHaveCount(0);
			await expect(page.locator(".question-card")).toHaveCount(0);
			await expect(page.locator("#input")).toBeVisible();
			await expect(page.locator("#answer-input")).toHaveCount(0);
		},
	},
	{
		name: "assert the open Asked row",
		match: /^the Asked row reads (.+) with Open$/,
		run: async ({ world, match }) => {
			// An answered question reads "Asked" too, so find the row by its Open.
			const row = world.page
				.locator("#messages .turn-activity")
				.getByTestId("turn-hand-back-row")
				.filter({ has: world.page.getByTestId("question-open") });
			await expect(row).toHaveCount(1);
			await expect(row).toContainText(`Asked ${match[1]}`);
			await expect(row.getByTestId("question-open")).toHaveText("Open");
		},
	},
	{
		// A phone short enough that the open keyboard leaves no room for the whole dock.
		name: "set a short phone viewport",
		match: /^the viewport is a short phone$/,
		run: async ({ world }) => {
			await world.driver.setViewport(world.page, {
				name: "390x667",
				width: 390,
				height: 667,
			});
		},
	},
	{
		name: "assert a full-width dock",
		match: /^the dock and its options run the composer's full width$/,
		run: async ({ world }) => {
			const page = world.page;
			const docked = await dock(page).boundingBox();
			const composer = await page.getByTestId("answer-composer").boundingBox();
			const viewport = page.viewportSize();
			if (!docked || !composer || !viewport)
				throw new Error("The dock or the Answer composer has no bounds");
			expect(Math.abs(docked.x - composer.x)).toBeLessThanOrEqual(1);
			expect(Math.abs(docked.width - composer.width)).toBeLessThanOrEqual(1);
			// Only the composer's own inset is left at the edges.
			expect(docked.width).toBeGreaterThanOrEqual(viewport.width - 24);
			const options = page.locator(".question-dock-option");
			await expect(options).toHaveCount(2);
			for (const option of await options.all()) {
				const box = await option.boundingBox();
				if (!box) throw new Error("A dock option has no bounds");
				expect(box.x - docked.x).toBeLessThanOrEqual(12);
				expect(
					docked.x + docked.width - (box.x + box.width),
				).toBeLessThanOrEqual(12);
			}
		},
	},
	{
		name: "assert the expanded Answer composer",
		match: /^the composer stays expanded in Answer mode with no controls row$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(page.locator("#answer-input")).toBeVisible();
			// The primary keeps its text label on the phone.
			await expect(primary(page)).toHaveText(/^\s*(Answer|Next|Submit)$/);
			const composer = page.locator("#input-area");
			for (const hidden of [
				"#input",
				"#attach-btn",
				'[data-testid="composer-layout"]',
				'[data-testid="model-picker-trigger"]',
			]) {
				await expect(composer.locator(hidden)).toHaveCount(0);
			}
		},
	},
	{
		name: "assert the controls row is back",
		match: /^the composer's controls row is back$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(dock(page)).toHaveCount(0);
			await expect(page.locator("#answer-input")).toHaveCount(0);
			await expect(page.locator("#input")).toBeVisible();
			await expect(page.locator("#input-area #attach-btn")).toBeVisible();
			await expect(page.getByTestId("composer-layout")).not.toHaveAttribute(
				"data-collapsed",
			);
		},
	},
	{
		// Display only: the dock's form stays expanded, so Answer mode holds.
		name: "assert the keyboard-folded dock",
		match: /^the dock folds to a strip of (\w+) asks and (.+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(dock(page)).toHaveAttribute("data-form", "expanded");
			await expect(dock(page)).toHaveAttribute("data-collapsed", "true");
			await expect(page.getByTestId("question-dock-asker")).toHaveText(
				`${match[1]} asks`,
			);
			await expect(page.getByTestId("question-strip-question")).toHaveText(
				match[2] ?? "",
			);
			await expect(dock(page)).not.toContainText("Answer anytime");
			await expect(dock(page).getByRole("radio")).toHaveCount(0);
			await expect(page.getByTestId("question-strip-chip")).toHaveCount(0);
			const expand = dock(page).getByRole("button", {
				name: "Expand question",
			});
			await expect(expand).toHaveAttribute("aria-expanded", "false");
			await expect(expand).toBeInViewport({ ratio: 1 });
		},
	},
	{
		name: "tap the folded strip",
		match: /^I tap the folded strip's (chevron|question)$/,
		run: async ({ world, match }) => {
			await (match[1] === "chevron"
				? dock(world.page).getByRole("button", { name: "Expand question" })
				: world.page.getByTestId("question-strip-question")
			).click();
		},
	},
	{
		name: "assert the expanded dock in Answer mode",
		match: /^the dock is expanded in Answer mode$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(dock(page)).toHaveAttribute("data-form", "expanded");
			await expect(dock(page)).not.toHaveAttribute("data-collapsed");
			await expect(
				dock(page).getByRole("button", { name: "Collapse question" }),
			).toHaveAttribute("aria-expanded", "true");
			await expect(dock(page).getByRole("radio")).toHaveCount(2);
			await expect(page.locator("#answer-input")).toBeVisible();
			await expect(page.locator("#input")).toHaveCount(0);
		},
	},
	{
		name: "assert the long question's formatting",
		match: /^the question reads as paragraphs, numbered steps and a command$/,
		run: async ({ world }) => {
			const question = world.page.getByTestId("question-dock-question");
			await expect(question.locator("ol")).not.toHaveCount(0);
			await expect(question.locator("pre code")).toContainText(
				"service install",
			);
			await expect(question.locator("br")).toHaveCount(1);
			// A tag in the text is text, not HTML to drop.
			await expect(question).toContainText("open <session>'s Browser tab");
		},
	},
	{
		name: "assert the dock's controls on screen",
		match: /^the dock's controls and the Answer box are on screen$/,
		run: async ({ world }) => {
			const page = world.page;
			for (const shown of [
				page.getByTestId("question-dock-asker"),
				page.getByTestId("question-dock-toggle"),
				page.locator("#answer-input"),
				primary(page),
			]) {
				await expect(shown).toBeInViewport({ ratio: 1 });
			}
		},
	},
	{
		name: "scroll the dock to its end",
		match: /^I scroll the dock to its end$/,
		run: async ({ world }) => {
			const body = dockBody(world.page);
			await body.hover();
			await world.page.mouse.wheel(0, 5000);
			await expect
				.poll(() =>
					body.evaluate(
						(el) =>
							el.scrollTop > 0 &&
							el.scrollHeight - el.clientHeight - el.scrollTop <= 1,
					),
				)
				.toBe(true);
		},
	},
	{
		name: "assert a dock option in view",
		match: /^the option (.+) is in view$/,
		run: async ({ world, match }) => {
			await expect(
				dock(world.page).getByRole("radio", { name: match[1] ?? "" }),
			).toBeInViewport({ ratio: 1 });
		},
	},
	{
		// Chromium has no on-screen keyboard; iOS shrinks only the visual viewport.
		name: "shrink the visual viewport",
		match: /^the keyboard leaves (\d+)px of the screen in view$/,
		run: async ({ world, match }) => {
			await world.page.evaluate((height) => {
				const viewport = window.visualViewport;
				if (!viewport) throw new Error("No visual viewport");
				Object.defineProperty(viewport, "height", { value: height });
				viewport.dispatchEvent(new Event("resize"));
			}, Number(match[1]));
		},
	},
	{
		// iOS pans the page to its bottom above the keyboard, so what stays in view is
		// whatever sits within the visible height of the page's bottom edge.
		name: "assert the dock is above the keyboard",
		match:
			/^the dock and the Answer box fit in the bottom (\d+)px of the page$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect
				.poll(async () => {
					const top = (await dock(page).boundingBox())?.y ?? Number.NaN;
					return (page.viewportSize()?.height ?? Number.NaN) - top;
				})
				.toBeLessThanOrEqual(Number(match[1]));
			await expect(primary(page)).toBeInViewport({ ratio: 1 });
			// Still room to read, not squeezed away.
			expect((await dockBody(page).boundingBox())?.height).toBeGreaterThan(100);
		},
	},
	{
		name: "assert the next question starts at its top",
		match: /^the next question starts at its top$/,
		run: async ({ world }) => {
			await expect(
				dock(world.page).getByRole("tab", { name: "Again" }),
			).toHaveAttribute("aria-selected", "true");
			await expect
				.poll(() => dockBody(world.page).evaluate((el) => el.scrollTop))
				.toBe(0);
		},
	},
	{
		name: "assert a dock option holds focus",
		match: /^the option (.+) keeps the keyboard focus$/,
		run: async ({ world, match }) => {
			await expect(
				dock(world.page).getByRole("radio", { name: match[1] ?? "" }),
			).toBeFocused();
		},
	},
];
