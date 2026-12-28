// Tests the full question/answer lifecycle via WS mock:
//   1. Agent asks one blocking question (an approvals-subscription upsert) →
//      it docks above the composer, which turns into the answer box
//   2. User picks an option and presses Answer, or types an answer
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
		providerId: "opencode",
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

	/** Asks the question and returns the dock once it is up. */
	async function askQuestion(page: Page) {
		await page.locator("#input").fill("Ask me about databases");
		await page.locator("#input").press("Enter");
		const dock = page.getByTestId("question-dock");
		await expect(dock).toBeVisible({ timeout: 10_000 });
		return dock;
	}

	test("a blocking question docks above the composer, which it takes over", async ({
		page,
		baseURL,
	}) => {
		await setupQuestionFlow(page, baseURL);
		const dock = await askQuestion(page);

		await expect(dock.getByTestId("question-dock-asker")).toHaveText(
			"OpenCode asks",
		);
		await expect(dock.getByTestId("question-dock-header")).toHaveText(
			"Database",
		);
		await expect(dock.getByTestId("question-dock-question")).toHaveText(
			"Which database should I use?",
		);
		await expect(dock.getByRole("radio")).toHaveCount(2);
		await expect(dock.getByTestId("question-dock-skip")).toBeVisible();
		await expect(
			page.getByRole("textbox", { name: "Your answer" }),
		).toBeVisible();
		// Answer mode hides the message composer, and the transcript keeps no
		// second form for the same question.
		await expect(page.locator("#input")).toHaveCount(0);
		await expect(page.locator("#send")).toHaveCount(0);
		await expect(page.locator(".question-submit-btn")).toHaveCount(0);
	});

	test("a pick can change and its text be highlighted before Answer sends it, and the composer comes back", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);
		const dock = await askQuestion(page);

		const option = (name: string) =>
			dock.locator(".question-dock-option", { hasText: name });
		await option("MongoDB").click();
		await option("PostgreSQL").click();
		await expect(dock.getByRole("radio", { name: /PostgreSQL/ })).toBeChecked();

		// Dragging across another option's text highlights it and keeps the pick.
		const text = option("MongoDB").getByText("MongoDB", { exact: true });
		const box = await text.boundingBox();
		if (!box) throw new Error("the option text has no box");
		await page.mouse.move(box.x + 1, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width, box.y + box.height / 2, {
			steps: 5,
		});
		await page.mouse.up();
		expect(await page.evaluate(() => getSelection()?.toString())).toContain(
			"MongoD",
		);
		await expect(dock.getByRole("radio", { name: /PostgreSQL/ })).toBeChecked();
		expect(
			control.rpc
				.getRequests()
				.filter((request) => request.tag === "AnswerQuestion"),
		).toHaveLength(0);

		await page.getByTestId("answer-primary").click();

		const answer = await control.rpc.waitForRequest(
			(request) => request.tag === "AnswerQuestion",
		);
		expect(answer.payload).toMatchObject({
			toolId: "que_question_001",
			answers: { "0": "PostgreSQL" },
		});
		// The answer holds until the server's row leaves; then the composer is back.
		await expect(page.getByTestId("answer-primary")).toHaveText("Submitting…");
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await expect(dock).toHaveCount(0);
		await expect(page.locator("#input")).toBeFocused();
	});

	test("a typed answer goes with Enter, and the parked draft comes back unchanged", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);
		await page.locator("#input").fill("half-written thought");
		// The question arrives with no tool in the transcript.
		control.rpc.sendChunk("SubscribeApprovals", [questionAsked]);
		const dock = page.getByTestId("question-dock");
		await expect(dock).toBeVisible();
		await expect(page.getByTestId("answer-parked-hint")).toHaveText(
			"Your draft is saved",
		);
		await expect(page.locator(".question-card")).toHaveCount(0);

		const answerBox = page.getByRole("textbox", { name: "Your answer" });
		await answerBox.fill("SQLite");
		await answerBox.press("Enter");

		const answer = await control.rpc.waitForRequest(
			(request) => request.tag === "AnswerQuestion",
		);
		expect(answer.payload).toMatchObject({ answers: { "0": "SQLite" } });
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await expect(dock).toHaveCount(0);
		await expect(page.locator("#input")).toHaveValue("half-written thought");
		await expect(page.locator("#input")).toBeFocused();
	});

	test("an answer stays settled after its approval leaves while the tool still runs", async ({
		page,
		baseURL,
	}) => {
		const control = await setupQuestionFlow(page, baseURL);
		const dock = await askQuestion(page);
		await dock
			.locator(".question-dock-option", { hasText: "PostgreSQL" })
			.click();
		await page.getByTestId("answer-primary").click();
		await control.rpc.waitForRequest(
			(request) => request.tag === "AnswerQuestion",
		);

		// The row leaves before the tool result: the dock goes, and the running
		// tool's hand-back reads the same answer from its input.
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await expect(dock).toHaveCount(0);
		await page.getByRole("button", { name: "Expand turn" }).click();
		await expect(page.getByTestId("turn-hand-back-row")).toContainText(
			"Asked Which database should I use? · Answered",
		);
		await expect(page.locator(".question-submit-btn")).toHaveCount(0);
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
		const dock = await askQuestion(page);
		await dock
			.locator(".question-dock-option", { hasText: "PostgreSQL" })
			.click();
		const primary = page.getByTestId("answer-primary");
		await primary.click();
		await expect(primary).toHaveText("Submitting…");

		await page.clock.fastForward(11_000);
		await expect(primary).toHaveText("Submitting…");
		await expect(dock.getByTestId("question-dock-error")).toHaveCount(0);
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
		const dock = await askQuestion(page);

		await dock
			.locator(".question-dock-option", { hasText: "PostgreSQL" })
			.click();
		await page.getByTestId("answer-primary").click();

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
		const dock = await askQuestion(page);

		await dock.getByTestId("question-dock-skip").click();

		const reject = await control.rpc.waitForRequest(
			(request) => request.tag === "RejectQuestion",
		);
		expect(reject.payload).toMatchObject({
			toolId: "que_question_001",
		});
		control.rpc.sendChunk("SubscribeApprovals", [
			{ _tag: "remove", id: "que_question_001", sequence: 2 },
		]);
		await expect(dock).toHaveCount(0);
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
				const dock = await askQuestion(page);
				const button =
					action === "answer"
						? dock.locator(".question-dock-option", { hasText: "PostgreSQL" })
						: dock.getByTestId("question-dock-skip");
				await button.click();
				if (action === "answer")
					await page.getByTestId("answer-primary").click();
				await expect(dock.getByTestId("question-dock-error")).toHaveText(
					withReason
						? "The question is no longer open."
						: action === "answer"
							? "No response from server. You can try again, or send a follow-up message to continue."
							: "Could not skip this question.",
				);
				await expect(
					action === "answer" ? dock.getByRole("radio").first() : button,
				).toBeEnabled();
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
