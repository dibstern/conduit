// Tests the full question/answer lifecycle via WS mock:
//   1. Agent asks a question (an approvals-subscription upsert) → QuestionCard appears
//   2. User selects an option and submits
//   3. Frontend sends AnswerQuestion RPC back to the server
//   4. Agent continues processing after the answer → more deltas/done arrive
//
// Uses WS mock — no real OpenCode or daemon needed.
// Reproduces: "When I answer a question in a session, the agent doesn't respond."

import { expect, test } from "@playwright/test";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import { initMessages, type MockMessage } from "../fixtures/mockup-state.js";
import { mockWsRpc, type RpcMockControl } from "../helpers/rpc-mock.js";
import { mockDaemonWebSocket, type WsMockControl } from "../helpers/ws-mock.js";

type Page = import("@playwright/test").Page;
type QuestionFlowControl = WsMockControl & { rpc: RpcMockControl };

const PROJECT_URL = "/s/sess-mockup-001";

/** Wait for the chat page to be ready (WS connected, input visible). */
async function waitForChatReady(page: Page): Promise<void> {
	await page.locator("#input").waitFor({ state: "visible", timeout: 10_000 });
	await page.locator(".connect-overlay").waitFor({
		state: "hidden",
		timeout: 10_000,
	});
}

/** Messages that simulate the agent asking a question */
const questionResponseMessages: MockMessage[] = [
	{ type: "status", status: "processing" },
	{
		type: "tool_start",
		id: "toolu_question_001",
		name: "AskUserQuestion",
	},
	{
		type: "tool_executing",
		id: "toolu_question_001",
		name: "AskUserQuestion",
		input: {
			questions: [
				{
					question: "Which database should I use?",
					header: "Database",
					options: [
						{
							label: "PostgreSQL",
							description: "Relational database",
						},
						{ label: "MongoDB", description: "Document database" },
					],
				},
			],
		},
	},
];

/** The question as the approvals subscription announces it. */
const questionAsked = {
	_tag: "upsert",
	sequence: 1,
	item: {
		_tag: "question",
		sessionId: "sess-mockup-001",
		toolId: "que_question_001",
		toolUseId: "toolu_question_001",
		questions: [
			{
				question: "Which database should I use?",
				header: "Database",
				options: [
					{
						label: "PostgreSQL",
						description: "Relational database",
					},
					{ label: "MongoDB", description: "Document database" },
				],
				multiSelect: false,
				custom: true,
			},
		],
	},
};

/** Messages that simulate the agent continuing after the answer */
const postAnswerMessages: MockMessage[] = [
	{
		type: "tool_result",
		id: "toolu_question_001",
		content: "User selected: PostgreSQL",
		is_error: false,
	},
	{
		type: "delta",
		text: "Great choice! I'll set up PostgreSQL for your project.",
	},
	{ type: "done", code: 0 },
	{ type: "status", status: "idle" },
];

test.describe("Question/Answer Flow", () => {
	async function setupQuestionFlow(
		page: Page,
		baseURL?: string,
		{ clock = false }: { clock?: boolean } = {},
	): Promise<QuestionFlowControl> {
		if (clock) await page.clock.install();
		let project: WsMockControl | null = null;
		const rpc = await mockWsRpc(page, {
			stubs: {
				"input.submit": async ({ sessionId }) => {
					await project?.sendMessages(questionResponseMessages);
					rpc.sendChunk("SubscribeApprovals", [questionAsked]);
					return { ok: true, sessionId, handedOff: true };
				},
				AnswerQuestion: () => ({ ok: true }),
				RejectQuestion: () => ({ ok: true }),
			},
			streams: {
				SubscribeApprovals: () => [
					{ _tag: "snapshot", rows: [], sequence: 0 },
					{ _tag: "synchronized" },
				],
			},
		});
		project = await mockDaemonWebSocket(page, {
			initMessages: [...initMessages],
			responses: new Map(),
		});

		await page.goto(`${baseURL ?? "http://localhost:4173"}${PROJECT_URL}`);
		await waitForChatReady(page);
		return Object.assign(project, { rpc });
	}

	test("question card appears when agent asks a question", async ({
		page,
		baseURL,
	}) => {
		await setupQuestionFlow(page, baseURL);

		// Send a user message that triggers the question
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");

		// Wait for the question card to appear
		const questionCard = page.locator(".question-card");
		await expect(questionCard).toBeVisible({ timeout: 10_000 });

		// Verify question content is rendered
		await expect(questionCard).toContainText("Database");
		await expect(questionCard).toContainText("Which database should I use?");
		await expect(questionCard).toContainText("PostgreSQL");
		await expect(questionCard).toContainText("MongoDB");

		// Verify Submit and Skip buttons exist
		await expect(questionCard.locator(".question-submit-btn")).toBeVisible();
		await expect(questionCard.locator(".question-skip-btn")).toBeVisible();
	});

	test("user can select an option and submit an answer", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);

		// Send a user message
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");

		// Wait for question card
		const questionCard = page.locator(".question-card");
		await expect(questionCard).toBeVisible({ timeout: 10_000 });

		// Submit button should be disabled initially (no selection)
		const submitBtn = questionCard.locator(".question-submit-btn");
		await expect(submitBtn).toBeDisabled();

		// Select PostgreSQL
		await questionCard
			.locator(".question-option-label", { hasText: "PostgreSQL" })
			.click();

		// Submit button should now be enabled
		await expect(submitBtn).toBeEnabled();

		// Click submit
		await submitBtn.click();

		const answer = await control.rpc.waitForRequest(
			(request) => request.tag === "AnswerQuestion",
		);

		expect(answer.payload).toMatchObject({
			toolId: "que_question_001",
			answers: { "0": "PostgreSQL" },
		});

		// The successful AnswerQuestion RPC clears the pending question. The tool
		// is still running with its input, so the card stays in the transcript,
		// settled as answered with nothing left to submit, until the result lands.
		await expect(questionCard).toContainText("Answered ✓");
		await expect(submitBtn).toHaveCount(0);
	});

	test("an answer stays settled after its approval leaves while the tool still runs", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");
		const questionCard = page.locator(".question-card");
		await questionCard
			.locator(".question-option-label", { hasText: "PostgreSQL" })
			.click();
		await questionCard.locator(".question-submit-btn").click();
		await expect(questionCard).toContainText("Answered ✓");

		// The row leaves before the tool result: the running tool falls back to
		// a card built from its input, which must read the same answer.
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await expect(questionCard).toContainText("Answered ✓");
		await expect(questionCard.locator(".question-submit-btn")).toHaveCount(0);
		await expect(page.locator(".question-synthetic-warning")).toHaveCount(0);
	});

	test("an unanswered answer RPC stays Submitting with no timer reverting it", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL, { clock: true });
		control.rpc.setStubs({
			AnswerQuestion: () => new Promise<never>(() => {}),
		});
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");
		const questionCard = page.locator(".question-card");
		await questionCard
			.locator(".question-option-label", { hasText: "PostgreSQL" })
			.click();
		await questionCard.locator(".question-submit-btn").click();
		await expect(questionCard).toContainText("Submitting…");

		await page.clock.fastForward(11_000);
		await expect(questionCard).toContainText("Submitting…");
		await expect(questionCard.locator(".question-error")).toHaveCount(0);
	});

	test("a permission answer settles its card until the request leaves, and a refusal reopens it", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);
		let refuse = true;
		control.rpc.setStubs({
			RespondPermission: () => {
				if (refuse)
					throw new WsRpcError({ message: "The request is no longer open." });
				return { ok: true };
			},
		});
		control.rpc.sendChunk("SubscribeApprovals", [
			{
				_tag: "upsert",
				sequence: 1,
				item: {
					_tag: "permission",
					sessionId: "sess-mockup-001",
					requestId: "per_001",
					toolName: "Bash",
					toolInput: { command: "ls" },
				},
			},
		]);
		const card = page.locator('[data-request-id="per_001"]');
		const allow = card.getByRole("button", { name: "Allow", exact: true });

		await allow.click();
		await expect(allow).toBeVisible();
		await expect(card.locator(".perm-resolved")).toHaveCount(0);

		refuse = false;
		await allow.click();
		await expect(card).toContainText("Approved ✓");
		await expect(allow).toHaveCount(0);

		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "per_001", sequence: 2 },
		]);
		await expect(card).toHaveCount(0);
	});

	test("agent continues responding after user answers a question", async ({
		page,
		baseURL,
	}) => {
		// This test reproduces the bug: "When I answer a question, the agent
		// doesn't respond." The ws-mock is set up so that when the frontend
		// sends AnswerQuestion, we inject the post-answer messages
		// (simulating the agent continuing).

		const control = await setupQuestionFlow(page, baseURL);

		// Send a user message
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");

		// Wait for question card
		const questionCard = page.locator(".question-card");
		await expect(questionCard).toBeVisible({ timeout: 10_000 });

		// Select PostgreSQL and submit
		await questionCard
			.locator(".question-option-label", { hasText: "PostgreSQL" })
			.click();
		await questionCard.locator(".question-submit-btn").click();

		// Wait for the frontend to send the answer.
		await control.rpc.waitForRequest(
			(request) => request.tag === "AnswerQuestion",
		);

		// NOW simulate the agent continuing after the answer
		// (in the real system, the server receives OpenCode SSE events
		// and forwards them to the browser). The resolved question leaves the
		// approvals subscription first.
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await control.sendMessages(postAnswerMessages, 50);

		// The assistant should show the post-answer response text
		const assistantMessage = page.locator(".md-content").last();
		await expect(assistantMessage).toContainText(
			"Great choice! I'll set up PostgreSQL",
			{ timeout: 10_000 },
		);

		// The processing indicator should be cleared (done received)
		// Verify the stop button is NOT visible (processing ended)
		await expect(page.locator("#stop")).not.toBeVisible({ timeout: 5_000 });
	});

	test("user can skip a question", async ({ page, baseURL }) => {
		const control = await setupQuestionFlow(page, baseURL);

		// Send a user message
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");

		// Wait for question card
		const questionCard = page.locator(".question-card");
		await expect(questionCard).toBeVisible({ timeout: 10_000 });

		// Click Skip
		await questionCard.locator(".question-skip-btn").click();

		const reject = await control.rpc.waitForRequest(
			(request) => request.tag === "RejectQuestion",
		);
		expect(reject.payload).toMatchObject({
			toolId: "que_question_001",
		});

		// Card should show "Skipped ✗"
		await expect(questionCard.locator(".question-resolved-skip")).toBeVisible();
	});

	for (const action of ["answer", "skip"] as const) {
		for (const withReason of [true, false]) {
			test(`${action} refusal ${withReason ? "shows the server reason" : "uses the fallback"} and permits retry`, async ({
				page,
				baseURL,
			}, testInfo) => {
				const control = await setupQuestionFlow(page, baseURL);
				const refuse = () => {
					throw new WsRpcError({
						message: withReason ? "The question is no longer open." : "",
					});
				};
				control.rpc.setStubs(
					action === "answer"
						? { AnswerQuestion: refuse }
						: { RejectQuestion: refuse },
				);
				await page.locator("#input").fill("Ask me about databases");
				await page.locator("#input").press("Enter");
				const card = page.locator(".question-card");
				await expect(card).toBeVisible();
				if (action === "answer")
					await card
						.locator(".question-option-label", { hasText: "PostgreSQL" })
						.click();
				const button = card.locator(
					action === "answer" ? ".question-submit-btn" : ".question-skip-btn",
				);
				await button.click();
				await expect(card).toContainText(
					withReason
						? "The question is no longer open."
						: action === "answer"
							? "No response from server. You can try again, or send a follow-up message to continue."
							: "Could not skip this question.",
				);
				await expect(button).toBeEnabled();
				const path = testInfo.outputPath("question-refusal.png");
				await page.screenshot({ path });
				await testInfo.attach("question-refusal", {
					path,
					contentType: "image/png",
				});
			});
		}
	}
});
