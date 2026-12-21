import { expect, type Page } from "@playwright/test";
import { Stream } from "effect";
import type { TurnRecap } from "../../../src/lib/contracts/turn-recap.js";
import type {
	HistoryMessagePartSchema,
	HistoryMessageSchema,
} from "../../../src/lib/contracts/ws-rpc.js";
import { detailRowsOf } from "../../../test/helpers/detail-rows.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	mockMessageSurfacing,
	openSessionRoute,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

type History = typeof HistoryMessageSchema.Type;
type Part = typeof HistoryMessagePartSchema.Type;
const SESSION = "sess-answer";
const START = PINNED_CLOCK_MS - 60_000;
const PROMPT = "Deploy the reviewed change.";
const EARLIER = "I need a target before deploying.";
const REPLY = "Deployed to staging.";
const AFTER = "Staging accepted the change.";
const SECRET = "hunter2";
const target = {
	header: "Target",
	question: "Which target?",
	options: [{ label: "Staging", description: "Use staging." }],
	multiSelect: false,
	custom: true,
};

type Result =
	| "Claude answered"
	| "OpenCode answered"
	| "unparsed answered"
	| "set answered"
	| "secret answered"
	| "declined"
	| "unanswered";

/** The AskUserQuestion state each provider leaves once the question closes. */
function questionState(result: Result): NonNullable<Part["state"]> {
	const input = (questions: object[]) => ({
		_tag: "whole" as const,
		value: { questions },
	});
	const output = (text: string) => ({ _tag: "whole" as const, text });
	switch (result) {
		case "Claude answered":
			return {
				status: "completed",
				input: input([target]),
				output: output(
					'User has answered your questions: "Which target?"="Staging". You can now continue with the user\'s answers in mind.',
				),
			};
		case "OpenCode answered":
			return {
				status: "completed",
				input: input([target]),
				output: output("The user answered."),
				metadata: { answers: [["Staging"]] },
			};
		case "unparsed answered":
			return {
				status: "completed",
				input: input([target]),
				output: output("Ship it to staging on Friday."),
			};
		case "set answered":
			return {
				status: "completed",
				input: input([
					target,
					{
						question: "Which region?",
						options: [{ label: "EU", description: "Frankfurt." }],
					},
				]),
				output: output("The user answered."),
				metadata: { answers: [["Staging"], ["EU"]] },
			};
		case "secret answered":
			return {
				status: "completed",
				input: input([{ ...target, isSecret: true }]),
				output: output(`"Which target?"="${SECRET}"`),
			};
		case "declined":
			return {
				status: "error",
				input: input([target]),
				error: "Question was dismissed",
			};
		case "unanswered":
			return {
				status: "error",
				input: input([target]),
				error: "The run ended before an answer.",
			};
	}
}

/** What follows the answer: a Read, nothing but the reply, a Read and a
 *  surfaced message (with the words before the question surfaced too), a
 *  Read with the Run still going, or a Read and a second question it waits on. */
type After =
	| "more work"
	| "only words"
	| "surfaced words"
	| "still running"
	| "asks again";

function history(result: Result, after: After): History[] {
	const surfaced = after === "surfaced words";
	const asking = after === "asks again";
	const running = after === "still running" || asking;
	const read = (id: string, offset: number): Part => ({
		id,
		type: "tool",
		tool: "Read",
		callID: id,
		time: { start: START + offset, end: START + offset + 1000 },
		state: {
			status: "completed",
			input: { _tag: "whole", value: { filePath: `src/${id}.ts` } },
			output: { _tag: "whole", text: "Read the file." },
		},
	});
	const text = (
		id: string,
		value: string,
		offset: number,
		ordinal?: number,
	): Part => ({
		id,
		type: "text",
		text: value,
		time: { start: START + offset, end: START + offset + 1000 },
		...(surfaced && ordinal !== undefined
			? {
					surfacingOrdinal: ordinal,
					surfacingProbabilities: { finding: 1 },
					surfacingSetVersion: 1,
					surfacingModel: "jev-test",
					surfacingRead: false,
				}
			: {}),
	});
	return [
		{
			id: "answer-user",
			role: "user",
			time: { created: START },
			parts: [{ id: "prompt", type: "text", text: PROMPT }],
		},
		{
			id: "answer-agent",
			role: "assistant",
			parentID: "answer-user",
			cost: 0.03,
			time: running
				? { created: START + 1000 }
				: { created: START + 1000, completed: START + 40_000 },
			parts: [
				read("first-read", 1000),
				text("earlier", EARLIER, 4000, 1),
				{
					id: "asked",
					type: "tool",
					tool: "AskUserQuestion",
					callID: "asked",
					time: { start: START + 8000, end: START + 20_000 },
					state: questionState(result),
				},
				...(after === "only words" ? [] : [read("later-read", 25_000)]),
				...(surfaced
					? [text("after", AFTER, 28_000, 2), read("final-read", 30_000)]
					: []),
				...(asking
					? [
							{
								id: "asked-again",
								type: "tool",
								tool: "AskUserQuestion",
								callID: "asked-again",
								time: { start: START + 30_000 },
								state: {
									status: "running",
									input: {
										_tag: "whole",
										value: {
											questions: [
												{
													question: "Which region?",
													header: "Region",
													options: [],
												},
											],
										},
									},
								},
							} satisfies Part,
						]
					: []),
				...(running ? [] : [text("reply", REPLY, 35_000)]),
			],
		},
	];
}

const FOLLOW_UP = "Which target?\nStaging";

/** A Codex Answer anytime question, then the follow-up permissions.ts sends
 *  when it's answered mid-turn: steered, its inputId naming `call`. */
function codexHistory(call: string): History[] {
	const codexTarget = { ...target, header: "" };
	return [
		{
			id: "answer-user",
			role: "user",
			time: { created: START },
			parts: [{ id: "prompt", type: "text", text: PROMPT }],
		},
		{
			id: "answer-agent",
			role: "assistant",
			parentID: "answer-user",
			time: { created: START + 1000 },
			parts: [
				{ id: "earlier", type: "text", text: EARLIER },
				{
					id: "asked",
					type: "tool",
					tool: "AskUserQuestion",
					callID: "asked",
					time: { start: START + 8000, end: START + 8000 },
					state: {
						status: "completed",
						input: {
							_tag: "whole",
							value: { delivery: "async", questions: [codexTarget] },
						},
						output: { _tag: "whole", text: JSON.stringify(FOLLOW_UP) },
					},
				},
			],
		},
		{
			id: "answer-follow-up",
			role: "user",
			inputId: `async-question:request-1:${call}`,
			steered: true,
			time: { created: START + 20_000 },
			parts: [{ id: "follow-up", type: "text", text: FOLLOW_UP }],
		},
		{
			id: "answer-agent-2",
			role: "assistant",
			parentID: "answer-follow-up",
			time: { created: START + 21_000, completed: START + 40_000 },
			parts: [{ id: "reply", type: "text", text: REPLY }],
		},
	];
}

const recap = (): TurnRecap => ({
	sessionId: SESSION,
	turnId: "answer-user",
	version: 1,
	scope: "whole",
	firstOrdinal: 1,
	lastOrdinal: 2,
	text: "The deploy reached staging. [#2]",
	model: "sonnet",
	durationMs: 1600,
	createdAt: PINNED_CLOCK_MS - 10_000,
});

const turnItems = (page: Page) => page.locator("#messages [data-turn-item]");
/** The Turn's strip and panel: everything before the Answer message. */
const strip = (page: Page) => turnItems(page).locator(".turn-activity");
const answerMessage = (page: Page) =>
	page.locator("#messages [data-answer-for]");
const continuation = (page: Page) => page.getByTestId("turn-continuation");
const continuationToggle = (page: Page) =>
	continuation(page).getByTestId("turn-continuation-toggle");

async function expand(page: Page) {
	const toggle = strip(page).getByTestId("surfacing-minimise-toggle");
	if ((await toggle.getAttribute("aria-expanded")) === "false")
		await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

/** Message surfacing is off here, so the Turn's footer is Log and Usage. */
async function openFullLog(page: Page) {
	await expand(page);
	await strip(page).getByRole("tab", { name: "Log", exact: true }).click();
}

/** The Turn item's strip, Answer message, Continuation row and reply, in order. */
const order = (page: Page) =>
	turnItems(page).evaluate((item) =>
		[
			...item.querySelectorAll(
				".turn-activity, [data-answer-for], [data-testid='turn-continuation'], .msg-assistant",
			),
		].map((node) =>
			node.matches(".turn-activity")
				? "strip"
				: node.matches("[data-answer-for]")
					? "answer"
					: node.matches(".msg-assistant")
						? "reply"
						: "continuation",
		),
	);

export const answerMessagesHandlers: StepHandler[] = [
	{
		name: "seed answer session",
		match:
			/^the answer session has a (Claude answered|OpenCode answered|unparsed answered|set answered|secret answered|declined|unanswered) question(?: with recaps and a pending diff, then (more work|only words)| and (surfaced words) on both sides( with a recap citing message 2)?| (still running)| then (asks again))?$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const rpc = requireRpcControl(page);
			const diff = match[2] !== undefined;
			const cited = match[4] !== undefined;
			const running = match[5] !== undefined || match[6] !== undefined;
			if (diff || cited) {
				const previous = mockMessageSurfacing.get(page);
				if (!previous) throw new Error("Surfacing must be seeded first");
				mockMessageSurfacing.set(page, {
					...previous,
					summariesEnabled: true,
					recap: { model: "sonnet", when: "on-request" },
				});
				const versions = cited ? [recap()] : [];
				rpc.setStubs({
					ListRecaps: () => [...versions],
					SubscribeRecaps: () =>
						Stream.concat(
							Stream.succeed({
								versions: [...versions],
								generating: false,
								error: null,
							}),
							Stream.never,
						),
				});
			}
			if (diff)
				rpc.setStubs({
					SessionDiffList: ({ scope }) =>
						scope.kind === "turn"
							? { revision: "pending", folders: [], pending: true }
							: { revision: "session", folders: [] },
					SubscribeSessionDiff: () =>
						Stream.concat(
							Stream.succeed({ revision: "pending" }),
							Stream.never,
						),
				});
			rpc.setDetailRows(
				SESSION,
				history(
					match[1] as Result,
					(match[2] ??
						match[3] ??
						match[5] ??
						match[6] ??
						"more work") as After,
				).flatMap(detailRowsOf),
			);
			setSessionRowStatus(page, SESSION, running ? "busy" : "idle", {
				title: "Answer message acceptance",
				accountId: "claude",
				updatedAt: PINNED_CLOCK_MS,
			});
			// The app read its settings before this step changed the recap ones.
			if (diff || cited) await page.reload();
			await openSessionRoute(page, SESSION);
			await expect(page.locator("#messages")).toContainText(
				running ? EARLIER : REPLY,
			);
		},
	},
	{
		name: "seed Codex follow-up answer session",
		match:
			/^the answer session has a Codex async question (answered by its follow-up|and a follow-up naming another)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			requireRpcControl(page).setDetailRows(
				SESSION,
				codexHistory(
					match[1] === "answered by its follow-up" ? "asked" : "elsewhere",
				).flatMap(detailRowsOf),
			);
			setSessionRowStatus(page, SESSION, "idle", {
				title: "Answer message acceptance",
				accountId: "claude",
				updatedAt: PINNED_CLOCK_MS,
			});
			await openSessionRoute(page, SESSION);
			await expect(page.locator("#messages")).toContainText(REPLY);
		},
	},
	{
		name: "assert follow-up is the Answer message",
		match: /^the follow-up is the one Answer message, leading the second Turn$/,
		run: async ({ world }) => {
			const page = world.page;
			const followUpTurn = turnItems(page).nth(1);
			await expect(turnItems(page)).toHaveCount(2);
			await expect(answerMessage(page)).toHaveCount(1);
			await expect(followUpTurn.locator("[data-answer-for]")).toHaveCount(1);
			// It replaces the follow-up's user message, Steered badge and all.
			await expect(followUpTurn.locator(".msg-user")).toHaveCount(0);
			await expect(page.getByTestId("user-message-steered")).toHaveCount(0);
			// Not the raw follow-up: a bare question line above its answer.
			await expect(page.locator("#messages")).not.toHaveText(
				/(^|\n)Which target\?\nStaging/,
				{ useInnerText: true },
			);
			await expect(followUpTurn).toContainText(REPLY);
		},
	},
	{
		name: "assert follow-up stays a user message",
		match:
			/^the follow-up is a user message leading the second Turn, with no Answer message$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(turnItems(page)).toHaveCount(2);
			await expect(answerMessage(page)).toHaveCount(0);
			await expect(turnItems(page).nth(1).locator(".msg-user")).toContainText(
				FOLLOW_UP,
				{ useInnerText: true },
			);
		},
	},
	{
		name: "settle answer session",
		match: /^the answer session settles$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).setDetailRows(
				SESSION,
				history("Claude answered", "more work").flatMap(detailRowsOf),
			);
			setSessionRowStatus(world.page, SESSION, "idle");
			await expect(world.page.locator("#messages")).toContainText(REPLY);
		},
	},
	{
		name: "reload answer session",
		match: /^I reload the answer session$/,
		run: async ({ world }) => {
			await world.page.reload();
			await expect(world.page.locator("#messages")).toContainText(REPLY);
		},
	},
	{
		name: "assert work before the answer folded",
		match: /^the work before the answer is folded$/,
		run: async ({ world }) => {
			await expect(turnItems(world.page)).toHaveCount(1);
			await expect(
				strip(world.page).getByTestId("surfacing-minimise-toggle"),
			).toHaveAttribute("aria-expanded", "false");
		},
	},
	{
		name: "assert Answer message item",
		match: /^the Answer message (?:item (\d) )?reads "(.+)" above "(.+)"$/,
		run: async ({ world, match }) => {
			const message = answerMessage(world.page);
			await expect(message).toHaveCount(1);
			await expect(message).toContainText("You");
			const item = message
				.getByTestId("answer-item")
				.nth(Number(match[1] ?? "1") - 1);
			await expect(item.getByTestId("answer-quote")).toHaveText(match[2] ?? "");
			await expect(item.getByTestId("answer-text")).toHaveText(match[3] ?? "");
		},
	},
	{
		name: "assert Answer message continues the Turn",
		match: /^the Answer message continues the Turn up to the reply$/,
		run: async ({ world }) => {
			const page = world.page;
			const replies = page.locator("#messages .msg-assistant");
			await expect(turnItems(page)).toHaveCount(1);
			await expect(turnItems(page)).toContainText(PROMPT);
			// The words before the question stay in the work before the answer.
			await expect(replies).toHaveCount(1);
			await expect(replies).toContainText(REPLY);
			expect(await order(page)).toEqual([
				"strip",
				"answer",
				"continuation",
				"reply",
			]);
		},
	},
	{
		name: "assert Continuation row",
		match:
			/^the Continuation row (?:reads "(.+)" and )?is (folded|open|absent and the reply follows)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			if (match[2] === "absent and the reply follows") {
				await expect(continuation(page)).toHaveCount(0);
				expect(await order(page)).toEqual(["strip", "answer", "reply"]);
				return;
			}
			const open = match[2] === "open";
			await expect(continuation(page)).toHaveCount(1);
			if (match[1]) await expect(continuationToggle(page)).toHaveText(match[1]);
			await expect(continuationToggle(page)).toHaveAttribute(
				"aria-expanded",
				String(open),
			);
			// Only the strip names the phase, so the Turn has one live label.
			await expect(continuation(page)).not.toContainText("Working");
			await expect(
				continuation(page).locator('[data-log-part$="/later-read"]'),
			).toHaveCount(open ? 1 : 0);
		},
	},
	{
		name: "assert Continuation row text",
		match: /^the Continuation row reads "(.+)"$/,
		run: async ({ world, match }) => {
			await expect(continuationToggle(world.page)).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "open the Turn full log",
		match: /^I open the Turn's full log$/,
		run: async ({ world }) => {
			await openFullLog(world.page);
		},
	},
	{
		name: "assert Turn question row",
		match: /^the Turn's question row reads "(.+)"$/,
		run: async ({ world, match }) => {
			const row = strip(world.page).getByTestId("turn-hand-back-row");
			await expect(row).toHaveCount(1);
			await expect(row.getByTestId("turn-hand-back-label")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert secret never shown",
		match: /^the transcript never shows the secret answer$/,
		run: async ({ world }) => {
			await openFullLog(world.page);
			await continuationToggle(world.page).click();
			await expect(continuationToggle(world.page)).toHaveAttribute(
				"aria-expanded",
				"true",
			);
			await expect(world.page.locator("#messages")).not.toContainText(SECRET);
		},
	},
	{
		name: "assert no Answer message",
		match:
			/^the transcript has one Turn and no Answer message or Continuation$/,
		run: async ({ world }) => {
			await expect(turnItems(world.page)).toHaveCount(1);
			await expect(answerMessage(world.page)).toHaveCount(0);
			await expect(continuation(world.page)).toHaveCount(0);
			await expect(turnItems(world.page)).toContainText(REPLY);
		},
	},
	{
		name: "expand the Turn",
		match: /^I expand the Turn$/,
		run: async ({ world }) => {
			await expect(turnItems(world.page)).toHaveCount(1);
			await expand(world.page);
		},
	},
	{
		name: "assert Turn strip holds the whole Turn's facts",
		match:
			/^the Turn strip offers the recap, its pending diff and the bill (\$[\d.]+)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await expect(
				strip(page)
					.getByTestId("surfacing-summary-generate")
					.filter({ visible: true }),
			).toHaveCount(1);
			await expect(strip(page).getByTestId("turn-diff-pending")).toBeVisible();
			await expect(strip(page).locator(".turn-meta")).toHaveText(
				match[1] ?? "",
			);
			const scopes = requireRpcControl(page)
				.getRequests()
				.filter(({ tag }) => tag === "SessionDiffList")
				.map(({ payload }) => JSON.stringify(payload["scope"]));
			expect(new Set(scopes).size).toBe(1);
		},
	},
	{
		name: "assert nothing below the Answer message is Turn-wide",
		match: /^nothing below the Answer message has a bill, recap or diff$/,
		run: async ({ world }) => {
			const page = world.page;
			await expect(answerMessage(page)).toHaveCount(1);
			expect(
				await turnItems(page).evaluate((item) => {
					const answer = item.querySelector("[data-answer-for]");
					return [
						...item.querySelectorAll(
							".turn-meta, [data-testid^='turn-diff'], [data-testid='surfacing-summary-generate']",
						),
					].filter(
						(node) =>
							answer !== null &&
							(answer.compareDocumentPosition(node) &
								Node.DOCUMENT_POSITION_FOLLOWING) !==
								0,
					).length;
				}),
			).toBe(0);
		},
	},
	{
		name: "assert Turn bulk read count",
		match: /^the Turn offers Mark (\d+) read$/,
		run: async ({ world, match }) => {
			await expect(
				strip(world.page).getByTestId("surfacing-mark-read"),
			).toHaveText(`✓ Mark ${match[1]} read`);
		},
	},
	{
		name: "bulk read the Turn",
		match: /^I mark the Turn's messages read$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).setStubs({
				SetMessagesRead: () => ({ ok: true }),
			});
			await strip(world.page).getByTestId("surfacing-mark-read").click();
		},
	},
	{
		name: "assert bulk read request",
		match: /^the read request marks ([\w,-]+) read$/,
		run: async ({ world, match }) => {
			const page = world.page;
			const reads = () =>
				requireRpcControl(page)
					.getRequests()
					.filter(({ tag }) => tag === "SetMessagesRead");
			await expect.poll(() => reads().length).toBe(1);
			expect(reads()[0]?.payload["partIds"]).toEqual(match[1]?.split(","));
		},
	},
	{
		name: "follow a recap citation into a Continuation",
		match: /^I follow the recap citation to message (\d+)$/,
		run: async ({ world, match }) => {
			await world.page
				.getByTestId("surfacing-summary")
				.filter({ visible: true })
				.getByTestId(`surfacing-recap-cite-${match[1]}`)
				.click();
		},
	},
	{
		name: "assert cited message in the Continuation",
		match: /^the cited message (\w+) is in view in the Continuation's log$/,
		run: async ({ world, match }) => {
			await expect(
				continuation(world.page).locator(`[data-log-part$="/${match[1]}"]`),
			).toBeInViewport();
		},
	},
	{
		name: "assert Turn strip says Working",
		match: /^the Turn strip says Working$/,
		run: async ({ world }) => {
			await expect(turnItems(world.page)).toHaveCount(1);
			await expect(
				strip(world.page).getByTestId("surfacing-minimise-toggle"),
			).toContainText("Working");
		},
	},
	{
		name: "activate Turn question",
		match: /^I activate the Turn's question by (pin|row)$/,
		run: async ({ world, match }) => {
			const page = world.page;
			await page.locator("#messages").evaluate((root) => {
				root.scrollTop = 0;
			});
			if (match[1] === "row") {
				await openFullLog(page);
				await strip(page).getByTestId("turn-hand-back-row").click();
				return;
			}
			const pin = strip(page).getByTestId("turn-hand-back-pin");
			await expect(pin).toHaveCount(1);
			await pin.click();
		},
	},
	{
		name: "assert Answer message focused",
		match: /^the Answer message has focus in view$/,
		run: async ({ world }) => {
			const message = answerMessage(world.page);
			await expect(message).toBeFocused();
			await expect(message).toBeInViewport();
		},
	},
	{
		name: "assert Turn has no Q&A",
		match: /^the Turn has no Q&A$/,
		run: async ({ world }) => {
			const turn = strip(world.page);
			await expect(
				turn.getByRole("region", { name: "Turn Q&A", exact: true }),
			).toHaveCount(0);
			await expect(
				turn.getByRole("tab", { name: "Q&A", exact: true }),
			).toHaveCount(0);
		},
	},
];
