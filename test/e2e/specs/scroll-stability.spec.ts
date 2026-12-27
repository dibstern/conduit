// Tests that scroll position remains stable on inactive sessions when
// background reactive state changes occur (permission resolves, session
// list updates, etc.). Regression test for mobile scroll snap-back bug.
//
// Uses the replay fixture for the daemon URL (handles auth, serves frontend),
// with page.routeWebSocket() intercepting the WS to inject controlled
// messages. This gives us both a working daemon endpoint and fine-grained
// control over when messages arrive.
//
// The tests create 40+ conversation turns with varied message sizes
// (short text, long paragraphs, code blocks, tool calls) so that many
// off-screen .msg-container elements sit at the 100px placeholder height
// from content-visibility:auto. Scrolling far up into these placeholder
// regions is where the snap-back bug manifests.

import type { Page } from "@playwright/test";
import type { MockMessage } from "../fixtures/mockup-state.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { mockWsRpc } from "../helpers/rpc-mock.js";
import {
	mockDaemonWebSocket,
	type WsMockControl,
	type WsMockOptions,
} from "../helpers/ws-mock.js";

test.use({ recording: "chat-simple" });

async function getScrollTop(page: Page): Promise<number> {
	return page.evaluate(() => {
		const el = document.getElementById("messages");
		return el ? el.scrollTop : 0;
	});
}

async function getScrollHeight(page: Page): Promise<number> {
	return page.evaluate(() => {
		const el = document.getElementById("messages");
		return el ? el.scrollHeight : 0;
	});
}

async function getClientHeight(page: Page): Promise<number> {
	return page.evaluate(() => {
		const el = document.getElementById("messages");
		return el ? el.clientHeight : 0;
	});
}

async function waitForStableScroll(page: Page): Promise<void> {
	let previous: number | undefined;
	await expect
		.poll(async () => {
			const current = await getScrollTop(page);
			const stable = previous !== undefined && current === previous;
			previous = current;
			return stable;
		})
		.toBe(true);
}

async function waitForInitialMessages(page: Page): Promise<void> {
	// Fixtures differ in size, so wait for a non-zero count that holds steady.
	let previous = -1;
	await expect
		.poll(async () => {
			const current = await page.locator(".msg-container").count();
			const stable = current > 0 && current === previous;
			previous = current;
			return stable;
		})
		.toBe(true);
	await waitForStableScroll(page);
}

async function scrollTo(page: Page, scrollTop: number): Promise<void> {
	await page.evaluate((st) => {
		const el = document.getElementById("messages");
		if (el) el.scrollTop = st;
	}, scrollTop);
	await waitForStableScroll(page);
}

async function mockDaemonWithViewSessionRpc(
	page: Page,
	options: WsMockOptions,
	viewResponses: ReadonlyMap<string, readonly MockMessage[]>,
): Promise<WsMockControl> {
	let control!: WsMockControl;
	await mockWsRpc(page, {
		stubs: {
			ViewSession: (params) => {
				const sessionId = String(params["sessionId"] ?? "");
				const messages = viewResponses.get(sessionId);
				if (messages) {
					for (const msg of messages) control.sendMessage(msg);
				}
				return { ok: true };
			},
		},
	});
	control = await mockDaemonWebSocket(page, options);
	return control;
}

/**
 * Scroll up incrementally in small steps, simulating real touch scrolling.
 * This exercises content-visibility:auto layout recalculations as each
 * off-screen element enters the viewport and changes from 100px placeholder
 * to its actual rendered height.
 */
async function scrollUpIncrementally(
	page: Page,
	totalPixels: number,
	stepPx = 120,
): Promise<void> {
	let remaining = totalPixels;
	while (remaining > 0) {
		const step = Math.min(stepPx, remaining);
		await page.evaluate((px) => {
			const el = document.getElementById("messages");
			if (el) el.scrollTop = Math.max(0, el.scrollTop - px);
		}, step);
		remaining -= step;
		await waitForStableScroll(page);
	}
}

const RESPONSE_TEMPLATES = [
	"Got it, I'll take a look at that file.",
	"I've analyzed the issue. The problem is in the authentication middleware where the token validation skips the expiry check. I'll fix the `validateToken` function to properly compare timestamps.",
	"After reviewing the codebase, I found several interconnected issues that need to be addressed together. The database connection pool is configured with a maximum of 5 connections, but the application spawns up to 20 concurrent workers during peak load. This causes connection timeouts that cascade into retry storms. Additionally, the retry logic doesn't implement exponential backoff.",
	"Here's the fix:\n\n```typescript\nexport async function handleRequest(req: Request): Promise<Response> {\n  const token = req.headers.get('Authorization');\n  if (!token) {\n    return new Response('Unauthorized', { status: 401 });\n  }\n  try {\n    const decoded = await verifyToken(token);\n    if (decoded.exp < Date.now() / 1000) {\n      return new Response('Token expired', { status: 401 });\n    }\n    const user = await getUserById(decoded.sub);\n    if (!user) return new Response('Not found', { status: 404 });\n    return new Response(JSON.stringify(user), {\n      status: 200,\n      headers: { 'Content-Type': 'application/json' },\n    });\n  } catch (err) {\n    console.error('Auth error:', err);\n    return new Response('Internal error', { status: 500 });\n  }\n}\n```\n\nThis adds proper expiry checking and error handling.",
	"I've completed the refactoring. Here's what changed:\n\n- **Connection pooling**: Increased max connections from 5 to 25\n- **Retry logic**: Added exponential backoff with jitter (base 100ms, max 30s)\n- **Health checks**: Added periodic connection validation every 60s\n- **Logging**: Added structured logging for all connection lifecycle events\n- **Tests**: Added integration tests for pool exhaustion and recovery scenarios\n\nThe changes are backward-compatible. The new pool configuration is loaded from environment variables with sensible defaults matching the previous behavior.",
	"Here's the complete implementation:\n\n```typescript\nimport { Pool, PoolConfig } from 'pg';\nimport { Logger } from './logger';\n\ninterface RetryOptions {\n  maxRetries: number;\n  baseDelay: number;\n  maxDelay: number;\n}\n\nexport class DatabaseClient {\n  private pool: Pool;\n  private logger: Logger;\n  private retryOpts: RetryOptions;\n\n  constructor(config: PoolConfig, logger: Logger, retry?: Partial<RetryOptions>) {\n    this.pool = new Pool({\n      ...config,\n      max: config.max ?? 25,\n      idleTimeoutMillis: config.idleTimeoutMillis ?? 30_000,\n    });\n    this.logger = logger;\n    this.retryOpts = { ...DEFAULT_RETRY, ...retry };\n  }\n\n  async query<T>(sql: string, params?: unknown[]): Promise<T[]> {\n    let lastError: Error | undefined;\n    for (let attempt = 0; attempt <= this.retryOpts.maxRetries; attempt++) {\n      try {\n        const result = await this.pool.query(sql, params);\n        return result.rows as T[];\n      } catch (err) {\n        lastError = err as Error;\n        const delay = Math.min(\n          this.retryOpts.baseDelay * Math.pow(2, attempt),\n          this.retryOpts.maxDelay\n        );\n        await new Promise(r => setTimeout(r, delay));\n      }\n    }\n    throw lastError;\n  }\n}\n```",
];

const USER_TEMPLATES = [
	"Can you fix the bug in the auth middleware?",
	"Show me the code for the connection pool",
	"I'm seeing timeout errors in production. Can you investigate?",
	"Now update the tests to cover the new retry logic.",
	"Refactor the error handling to use a centralized error class",
	"What's the performance impact of increasing the pool size?",
	"Add structured logging with correlation IDs.",
	"The CI is failing on the integration tests. Can you check?",
];

function generateConversationEvents(turnCount: number): MockMessage[] {
	const evts: MockMessage[] = [];
	for (let i = 0; i < turnCount; i++) {
		evts.push({
			type: "user_message",
			text: USER_TEMPLATES[i % USER_TEMPLATES.length] ?? "",
		});

		if (i % 4 === 2) {
			evts.push({ type: "tool_start", id: `call_read_${i}`, name: "Read" });
			evts.push({
				type: "tool_executing",
				id: `call_read_${i}`,
				name: "Read",
				input: { file_path: `src/lib/module-${i}.ts` },
			});
			evts.push({
				type: "tool_result",
				id: `call_read_${i}`,
				content: `// module-${i}.ts content`,
				is_error: false,
			});
		}

		if (i % 5 === 3) {
			evts.push({ type: "tool_start", id: `call_write_${i}`, name: "Write" });
			evts.push({
				type: "tool_executing",
				id: `call_write_${i}`,
				name: "Write",
				input: { file_path: `src/lib/handler-${i}.ts` },
			});
			evts.push({
				type: "tool_result",
				id: `call_write_${i}`,
				content: "File written successfully",
				is_error: false,
			});
		}

		evts.push({
			type: "delta",
			text: RESPONSE_TEMPLATES[i % RESPONSE_TEMPLATES.length] ?? "",
		});
		evts.push({ type: "done", code: 0 });
	}
	return evts;
}

function createInitMessages(turnCount: number): MockMessage[] {
	const events = generateConversationEvents(turnCount);
	return [
		{
			type: "mock_transcript_snapshot",
			id: "sess-scroll-001",
			events,
		},
		{ type: "status", status: "idle" },
		{
			type: "model_info",
			model: "claude-sonnet-4",
			provider: "anthropic",
		},
		{ type: "client_count", count: 1 },
		{
			type: "shell_snapshot",
			roots: true,
			sessions: [
				{
					id: "sess-scroll-001",
					title: "Scroll stability test",
					status: "idle",
					updatedAt: Date.now(),
					messageCount: turnCount * 2,
				},
			],
		},
		{
			type: "mock_model_catalog",
			providers: [
				{
					id: "anthropic",
					name: "Anthropic",
					configured: true,
					models: [
						{
							id: "claude-sonnet-4",
							name: "claude-sonnet-4",
							provider: "anthropic",
						},
					],
				},
			],
		},
		{
			type: "mock_agent_catalog",
			providerScope: { id: "opencode", name: "OpenCode" },
			agents: [
				{
					id: "code",
					name: "Code",
					description: "General coding assistant",
				},
			],
		},
	];
}

const TURN_COUNT = 40;
const SCROLL_UP_PX = 2000;
const MAX_DRIFT_PX = 5;

test("revealing a trailing reply inside the follow hysteresis band holds position during growth", async ({
	page,
	appUrl,
}, testInfo) => {
	await mockWsRpc(page, {
		stubs: {
			GetSessionSkills: () => ({
				loads: [
					{
						name: "scroll-proof",
						invokedBy: "agent",
						turnOrdinal: TURN_COUNT + 1,
						at: Date.now(),
						running: false,
						anchor: { messageId: "reveal-reply", partId: "reply-text" },
					},
				],
			}),
		},
	});
	const initMessages = createInitMessages(TURN_COUNT);
	const snapshot = initMessages.find(
		(message) => message.type === "mock_transcript_snapshot",
	);
	if (!snapshot || !Array.isArray(snapshot["events"]))
		throw new Error("Missing transcript fixture");
	snapshot["events"].push(
		{ type: "user_message", text: "Check the scroll position" },
		{
			type: "delta",
			messageId: "reveal-reply",
			partId: "reply-text",
			text: "Scroll proof reply",
		},
		{ type: "done", code: 0 },
	);
	await mockDaemonWebSocket(page, { initMessages, responses: new Map() });
	await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
	await waitForInitialMessages(page);
	await page.addStyleTag({
		content:
			"#messages .msg-container { content-visibility: visible !important; }",
	});
	const reply = page.locator('[data-uuid="reveal-reply/reply-text"]');
	await expect(reply).toBeVisible();
	await reply.evaluate((node) => {
		const root = document.getElementById("messages");
		if (!root) throw new Error("Missing transcript");
		root.style.scrollPadding = "0px";
		node.style.scrollMargin = "0px";
		const spacer = document.createElement("div");
		spacer.id = "reveal-growth";
		spacer.style.height = "500px";
		root.append(spacer);
		root.scrollTop = root.scrollHeight;
		const box = node.getBoundingClientRect();
		const viewport = root.getBoundingClientRect();
		spacer.style.height = `${500 + (box.top + box.bottom - viewport.top - viewport.bottom) / 2 + 30}px`;
	});
	await waitForStableScroll(page);
	await expect(page.locator("#scroll-btn")).toBeHidden();
	await page.getByTestId("session-skills-chip").click();
	await page.getByTestId("session-skills-row").click();
	await waitForStableScroll(page);
	const gap = await page
		.locator("#messages")
		.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop);
	expect(gap).toBeGreaterThan(5);
	expect(gap).toBeLessThan(50);
	await expect(page.locator("#scroll-btn")).toBeVisible();
	const before = await getScrollTop(page);
	await page.locator("#reveal-growth").evaluate((spacer) => {
		spacer.style.height = `${spacer.getBoundingClientRect().height + 200}px`;
	});
	await waitForStableScroll(page);
	expect(await getScrollTop(page)).toBe(before);
	await testInfo.attach("trailing-reply-reveal.png", {
		body: await page.screenshot(),
		contentType: "image/png",
	});
});

test("Tab exposes a log row beneath the sticky head before any reveal or dwell", async ({
	page,
	appUrl,
}, testInfo) => {
	const initMessages = createInitMessages(4);
	const snapshot = initMessages.find(
		(message) => message.type === "mock_transcript_snapshot",
	);
	if (!snapshot || !Array.isArray(snapshot["events"]))
		throw new Error("Missing transcript fixture");
	snapshot["events"].push({
		type: "user_message",
		text: "Check every log row",
	});
	for (let index = 0; index < 30; index++) {
		const id = `focus-check-${index}`;
		snapshot["events"].push(
			{ type: "tool_start", id, name: "Bash" },
			{
				type: "tool_executing",
				id,
				name: "Bash",
				input: { command: `check ${index}` },
			},
			{ type: "tool_result", id, content: "ok", is_error: false },
		);
	}
	snapshot["events"].push({ type: "done", code: 0 });
	await mockDaemonWebSocket(page, { initMessages, responses: new Map() });
	await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
	await waitForInitialMessages(page);
	const turn = page.locator("#messages .turn-activity").last();
	await turn.getByRole("button", { name: "Expand turn", exact: true }).click();
	const rows = turn.locator("[data-log-part]");
	await expect(rows).toHaveCount(30);
	const row = rows.nth(4);
	await row.evaluate((node) => {
		const root = document.getElementById("messages");
		if (!root) throw new Error("Missing transcript");
		root.scrollTop +=
			node.getBoundingClientRect().top - root.getBoundingClientRect().top - 10;
	});
	await waitForStableScroll(page);
	const head = turn.locator(".turn-activity-sticky");
	const headBottom = await head.evaluate(
		(node) => node.getBoundingClientRect().bottom,
	);
	expect(
		await row.evaluate((node) => node.getBoundingClientRect().top),
	).toBeLessThan(headBottom);
	await rows
		.nth(3)
		.getByRole("button")
		.last()
		.evaluate((node) => node.focus({ preventScroll: true }));
	await page.keyboard.press("Tab");
	await expect(row.getByRole("button").first()).toBeFocused();
	await waitForStableScroll(page);
	const rowTop = await row.evaluate((node) => node.getBoundingClientRect().top);
	const afterHeadBottom = await head.evaluate(
		(node) => node.getBoundingClientRect().bottom,
	);
	await testInfo.attach("sticky-tab-focus.json", {
		body: JSON.stringify({ rowTop, headBottom: afterHeadBottom }),
		contentType: "application/json",
	});
	await testInfo.attach("sticky-tab-focus.png", {
		body: await page.screenshot({
			path: testInfo.outputPath("sticky-tab-focus.png"),
		}),
		contentType: "image/png",
	});
	expect(rowTop).toBeGreaterThanOrEqual(afterHeadBottom);
});

test.describe("Scroll Stability — Mobile", () => {
	test.describe.configure({ timeout: 45_000 });
	test.use({ viewport: { width: 393, height: 852 } });

	test("Tab exposes a log row beneath the sticky head after the phone bar expands", async ({
		page,
		appUrl,
	}, testInfo) => {
		const initMessages = createInitMessages(4);
		const snapshot = initMessages.find(
			(message) => message.type === "mock_transcript_snapshot",
		);
		if (!snapshot || !Array.isArray(snapshot["events"]))
			throw new Error("Missing transcript fixture");
		snapshot["events"].push({
			type: "user_message",
			text: "Check every log row after expanding the phone bar",
		});
		for (let index = 0; index < 30; index++) {
			const id = `phone-focus-check-${index}`;
			snapshot["events"].push(
				{ type: "tool_start", id, name: "Bash" },
				{
					type: "tool_executing",
					id,
					name: "Bash",
					input: { command: `check ${index}` },
				},
				{ type: "tool_result", id, content: "ok", is_error: false },
			);
		}
		snapshot["events"].push({ type: "done", code: 0 });
		await mockDaemonWebSocket(page, { initMessages, responses: new Map() });
		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await waitForInitialMessages(page);
		await page.locator("#messages").dispatchEvent("wheel", { deltaY: 120 });
		const bar = page.getByTestId("session-bar");
		await expect(bar).toHaveAttribute("data-collapsed", "true");
		const turn = page.locator("#messages .turn-activity").last();
		await turn
			.getByRole("button", { name: "Expand turn", exact: true })
			.click();
		const rows = turn.locator("[data-log-part]");
		await expect(rows).toHaveCount(30);
		await expect(bar).toHaveAttribute("data-collapsed", "true");
		await waitForStableScroll(page);
		const head = turn.locator(".turn-activity-sticky");
		const collapsedHead = await head.evaluate((node) => ({
			height: node.getBoundingClientRect().height,
			top: Number.parseFloat(getComputedStyle(node).top),
		}));
		const row = rows.nth(4);
		const focused = row.getByRole("button").first();
		const collapsedHeadBottom = await head.evaluate(
			(node) => node.getBoundingClientRect().bottom,
		);
		await focused.evaluate((node, headBottom) => {
			const root = document.getElementById("messages");
			if (!root) throw new Error("Missing transcript");
			root.scrollTop += node.getBoundingClientRect().top - headBottom - 12;
		}, collapsedHeadBottom);
		await waitForStableScroll(page);
		await page.getByTestId("session-bar-expand").click();
		await expect(bar).toHaveAttribute("data-collapsed", "false");
		// The head moves once the open bar has been measured, a frame or more later.
		await expect
			.poll(() =>
				head.evaluate((node) => Number.parseFloat(getComputedStyle(node).top)),
			)
			.toBeGreaterThan(collapsedHead.top);
		await waitForStableScroll(page);
		const expandedHead = await head.evaluate((node) => ({
			height: node.getBoundingClientRect().height,
			top: Number.parseFloat(getComputedStyle(node).top),
		}));
		expect(expandedHead.height).toBe(collapsedHead.height);
		const headBottom = await head.evaluate(
			(node) => node.getBoundingClientRect().bottom,
		);
		expect(
			await focused.evaluate((node) => node.getBoundingClientRect().top),
		).toBeLessThan(headBottom);
		await rows
			.nth(3)
			.getByRole("button")
			.last()
			.evaluate((node) => node.focus({ preventScroll: true }));
		await page.keyboard.press("Tab");
		await expect(focused).toBeFocused();
		await waitForStableScroll(page);
		const focusedTop = await focused.evaluate(
			(node) => node.getBoundingClientRect().top,
		);
		const afterHeadBottom = await head.evaluate(
			(node) => node.getBoundingClientRect().bottom,
		);
		await testInfo.attach("phone-expanded-bar-tab-focus.json", {
			body: JSON.stringify({
				collapsedHead,
				expandedHead,
				focusedTop,
				headBottom: afterHeadBottom,
			}),
			contentType: "application/json",
		});
		await testInfo.attach("phone-expanded-bar-tab-focus.png", {
			body: await page.screenshot({
				path: testInfo.outputPath("phone-expanded-bar-tab-focus.png"),
			}),
			contentType: "image/png",
		});
		expect(focusedTop).toBeGreaterThanOrEqual(afterHeadBottom);
	});

	test("scroll position stays stable when background events arrive on inactive session", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		// Intercept WebSocket BEFORE navigating — this replaces the daemon's WS
		// with our controlled mock that sends a large conversation history.
		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		// Navigate to the daemon URL (the daemon serves the built frontend)
		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		// Wait for all messages to render + initial scroll to bottom
		await waitForInitialMessages(page);

		// Verify enough scrollable content exists
		const scrollHeight = await getScrollHeight(page);
		const clientHeight = await getClientHeight(page);
		expect(scrollHeight).toBeGreaterThan(clientHeight * 3);

		// On real mobile browsers, viewport changes (address bar show/hide)
		// and content-visibility layout shifts can cause the user to appear
		// "near bottom" (within the detach threshold) even while they are
		// actually reading content above. When this happens, the scroll
		// controller hasn't detached, so auto-scroll would fire.
		//
		// We simulate this by scrolling to just within the threshold (90px
		// from bottom), then injecting a user_message that changes
		// chatState.messages.length — the primary $effect trigger.
		//
		// With the buggy code: the $effect fires, scrollCtrl.isDetached is
		//   false (we're within the threshold), scrollToBottom() fires →
		//   snaps to exact bottom → scroll position changes.
		// With the fix: the scroll controller only auto-scrolls when
		//   actively streaming/processing, not on idle background events.

		// Position ourselves 90px from bottom (within the 100px threshold)
		const nearBottom = scrollHeight - clientHeight - 90;
		await scrollTo(page, nearBottom);

		const scrollBefore = await getScrollTop(page);

		// Inject a user_message — changes chatState.messages.length
		wsMock.sendMessage({
			type: "user_message",
			text: "A message from another browser tab",
		});

		await expect(page.locator("#messages")).toContainText(
			"A message from another browser tab",
		);
		await waitForStableScroll(page);

		// Assert: scroll should NOT have snapped to exact bottom.
		// A new message was appended, but on an inactive session the
		// auto-scroll should not fire — position stays stable.
		const scrollAfter = await getScrollTop(page);
		const drift = Math.abs(scrollAfter - scrollBefore);
		expect(drift).toBeLessThan(MAX_DRIFT_PX);
	});

	test("scroll position stable after rapid burst of WS events near top of conversation", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		// Scroll very far up — near the top of the conversation
		const scrollHeight = await getScrollHeight(page);
		const targetScroll = Math.max(0, Math.floor(scrollHeight * 0.1));
		await scrollTo(page, targetScroll);

		const scrollBefore = await getScrollTop(page);

		// Rapid burst of events that change tracked reactive deps
		// user_message changes chatState.messages.length
		wsMock.sendMessage({
			type: "user_message",
			text: "Burst message from another tab",
		});
		wsMock.sendMessage({ type: "client_count", count: 4 });

		await expect(page.locator("#messages")).toContainText(
			"Burst message from another tab",
		);
		await waitForStableScroll(page);

		const scrollAfter = await getScrollTop(page);
		const drift = Math.abs(scrollAfter - scrollBefore);
		expect(drift).toBeLessThan(MAX_DRIFT_PX);
	});

	test("scroll-to-bottom button appears when scrolled up and restores position", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		// First, force scroll to bottom to establish baseline
		await page.evaluate(() => {
			const el = document.getElementById("messages");
			if (el) el.scrollTop = el.scrollHeight;
		});
		await waitForStableScroll(page);

		const scrollBtn = page.locator("#scroll-btn");

		// Scroll up far
		await scrollUpIncrementally(page, SCROLL_UP_PX);

		// Button should appear (we're scrolled up past the threshold)
		await expect(scrollBtn).toBeVisible({ timeout: 3000 });

		// Click it — should return to bottom
		await scrollBtn.click();

		// After clicking, button should be hidden (we're at bottom)
		await expect(scrollBtn).toBeHidden({ timeout: 3000 });
	});
});

test.describe("Scroll Controller — History Load", () => {
	test.describe.configure({ timeout: 45_000 });
	test.use({ viewport: { width: 1440, height: 900 } });

	test("history replay renders at bottom without visible scroll animation", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		// Capture scroll positions over time during page load
		const scrollPositions: number[] = [];

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		// Sample until the rendered transcript settles at bottom. An animated
		// replay would produce many intermediate scroll positions.
		let previousPosition: number | undefined;
		await expect
			.poll(
				async () => {
					const { position, height, viewport } = await page
						.locator("#messages")
						.evaluate((el) => ({
							position: el.scrollTop,
							height: el.scrollHeight,
							viewport: el.clientHeight,
						}));
					scrollPositions.push(position);
					const settled = previousPosition === position;
					previousPosition = position;
					return (
						settled &&
						height > viewport * 2 &&
						height - position - viewport < 50
					);
				},
				{ intervals: [100], timeout: 5000 },
			)
			.toBe(true);

		// The final position should be near the bottom
		const finalScrollTop = await getScrollTop(page);
		const scrollHeight = await getScrollHeight(page);
		const clientHeight = await getClientHeight(page);
		const distFromBottom = scrollHeight - finalScrollTop - clientHeight;

		// Should be at or near the bottom after load
		expect(distFromBottom).toBeLessThan(50);

		// Count the number of DISTINCT scroll positions observed.
		// With the old code: many intermediate positions (scrolling from 0 to bottom).
		// With the fix: at most 2-3 distinct positions (0/loading, then final position).
		const uniquePositions = new Set(scrollPositions);
		// Allow some tolerance — DOM rendering may cause a few intermediate states.
		// But it should NOT be a smooth gradient of 10+ positions.
		expect(uniquePositions.size).toBeLessThan(8);
	});

	test("large session only renders last ~50 messages initially", async ({
		page,
		appUrl,
	}) => {
		// Create a session with 60 turns (120+ messages after processing)
		const initMessages = createInitMessages(60);

		await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		// Count rendered message containers
		const msgContainerCount = await page.evaluate(() => {
			return document.querySelectorAll(".msg-container").length;
		});

		// With 60 turns and a 50-message page size, the initial render
		// should have approximately 50 messages, not all 120+.
		// Allow some tolerance for tool messages and grouping.
		expect(msgContainerCount).toBeLessThan(80);
		expect(msgContainerCount).toBeGreaterThan(20);
	});
});

test.describe("Scroll Controller — Streaming", () => {
	test.describe.configure({ timeout: 45_000 });
	test.use({ viewport: { width: 1440, height: 900 } });

	test("auto-scroll follows streaming content to bottom", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		// Simulate streaming: status:processing, then deltas
		wsMock.sendMessage({ type: "status", status: "processing" });

		// Send streaming deltas
		for (let i = 0; i < 10; i++) {
			wsMock.sendMessage({
				type: "delta",
				text: `Streaming content line ${i}. This is a fairly long line to ensure the scroll height changes meaningfully with each delta. `,
			});
			await expect(page.locator("#messages")).toContainText(
				`Streaming content line ${i}.`,
			);
		}
		await waitForStableScroll(page);

		// While streaming, scroll should be near the bottom (auto-following)
		const scrollTop = await getScrollTop(page);
		const scrollHeight = await getScrollHeight(page);
		const clientHeight = await getClientHeight(page);
		const distFromBottom = scrollHeight - scrollTop - clientHeight;

		expect(distFromBottom).toBeLessThan(100);

		// Clean up streaming
		wsMock.sendMessage({ type: "done", code: 0 });
	});

	test("showing and hiding a live step log keeps the newest steps on screen", async ({
		page,
		appUrl,
	}, testInfo) => {
		const wsMock = await mockDaemonWebSocket(page, {
			initMessages: createInitMessages(TURN_COUNT),
			responses: new Map(),
		});
		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page
			.locator("#connect-overlay")
			.waitFor({ state: "hidden", timeout: 15_000 });
		await waitForInitialMessages(page);

		// Jev-off turns start collapsed. Once opened, a live turn shows only
		// its newest steps until the reader opens the earlier steps.
		wsMock.sendMessage({ type: "user_message", text: "Run every check" });
		wsMock.sendMessage({ type: "status", status: "processing" });
		const steps = 30;
		for (let i = 0; i < steps; i++) {
			const id = `call_check_${i}`;
			wsMock.sendMessage({ type: "tool_start", id, name: "Bash" });
			wsMock.sendMessage({
				type: "tool_executing",
				id,
				name: "Bash",
				input: { command: `check ${i}` },
			});
			wsMock.sendMessage({
				type: "tool_result",
				id,
				content: `check ${i} ok`,
				is_error: false,
			});
		}
		const turn = page.locator("#messages .turn-activity").last();
		await expect(turn.getByRole("slider")).toHaveAccessibleName(
			`Activity timeline — ${steps} steps`,
		);
		await turn
			.getByRole("button", { name: "Expand turn", exact: true })
			.click();
		const newest = turn.locator("[data-log-part]").last();
		await expect(newest).toContainText(`check ${steps - 1}`);
		await expect(turn.locator("[data-log-part]")).toHaveCount(3);
		await waitForStableScroll(page);
		await expect(newest).toBeInViewport();

		const toggle = turn.getByRole("button", { name: /earlier steps/ });
		for (const expanded of ["true", "false", "true"]) {
			await toggle.click();
			await expect(toggle).toHaveAttribute("aria-expanded", expanded);
			await waitForStableScroll(page);
			await expect(
				newest,
				`newest step on screen after aria-expanded=${expanded}`,
			).toBeInViewport();
		}
		await expect(turn.locator("[data-log-part]")).toHaveCount(steps);
		await page.screenshot({
			path: testInfo.outputPath("step-log-shown-again.png"),
		});

		wsMock.sendMessage({ type: "done", code: 0 });
	});

	test("wheel-up detaches during streaming, button appears, no snap-back", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		// Start streaming
		wsMock.sendMessage({ type: "status", status: "processing" });
		wsMock.sendMessage({ type: "delta", text: "Starting response..." });
		await expect(page.locator("#messages")).toContainText(
			"Starting response...",
		);

		// Scroll up while streaming using mouse wheel
		const messagesEl = page.locator("#messages");
		await messagesEl.hover();
		await page.mouse.wheel(0, -500);
		await expect(page.locator("#scroll-btn")).toBeVisible();
		await waitForStableScroll(page);

		const scrollAfterWheel = await getScrollTop(page);

		// Scroll-to-bottom button should be visible (we detached)
		const scrollBtn = page.locator("#scroll-btn");
		await expect(scrollBtn).toBeVisible({ timeout: 3000 });

		// Continue streaming — should NOT snap back to bottom
		for (let i = 0; i < 5; i++) {
			wsMock.sendMessage({
				type: "delta",
				text: `More streaming content ${i}. `,
			});
			await expect(page.locator("#messages")).toContainText(
				`More streaming content ${i}.`,
			);
		}
		await waitForStableScroll(page);

		// Scroll position should NOT have been forced to bottom
		const scrollAfterMoreStreaming = await getScrollTop(page);
		const _drift = Math.abs(scrollAfterMoreStreaming - scrollAfterWheel);

		// Allow small drift for rendering but NOT a full snap to bottom
		const scrollHeight = await getScrollHeight(page);
		const clientHeight = await getClientHeight(page);
		const distFromBottom =
			scrollHeight - scrollAfterMoreStreaming - clientHeight;

		// We should still be significantly away from bottom (detached)
		expect(distFromBottom).toBeGreaterThan(200);

		// Button should still be visible
		await expect(scrollBtn).toBeVisible();

		// Click button to re-follow
		await scrollBtn.click();
		await expect
			.poll(
				async () => scrollHeight - (await getScrollTop(page)) - clientHeight,
			)
			.toBeLessThan(150);

		// Now we should be at the bottom
		const scrollAfterFollow = await getScrollTop(page);
		const finalDist = scrollHeight - scrollAfterFollow - clientHeight;
		// May not be exactly 0 due to timing, but should be close
		expect(finalDist).toBeLessThan(150);

		// Button should be hidden
		await expect(scrollBtn).toBeHidden({ timeout: 3000 });

		// Clean up
		wsMock.sendMessage({ type: "done", code: 0 });
	});
});

test.describe("Scroll Stability — Desktop", () => {
	test.describe.configure({ timeout: 45_000 });
	test.use({ viewport: { width: 1440, height: 900 } });

	test("scroll position stays stable on desktop with background WS events", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(TURN_COUNT);

		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});

		await waitForInitialMessages(page);

		const scrollHeight = await getScrollHeight(page);
		const clientHeight = await getClientHeight(page);
		expect(scrollHeight).toBeGreaterThan(clientHeight * 2);

		await scrollUpIncrementally(page, SCROLL_UP_PX);
		const scrollBefore = await getScrollTop(page);

		// Inject events that change the tracked reactive deps
		wsMock.sendMessage({
			type: "user_message",
			text: "Desktop burst message",
		});

		await expect(page.locator("#messages")).toContainText(
			"Desktop burst message",
		);
		await waitForStableScroll(page);

		const scrollAfter = await getScrollTop(page);
		const drift = Math.abs(scrollAfter - scrollBefore);
		expect(drift).toBeLessThan(MAX_DRIFT_PX);
	});
});

// Tests that cover session switching, infinite scroll, empty sessions, and
// multi-turn streaming — the most common user interactions that exercise
// the scroll controller's lifecycle state machine.

test.describe("Scroll Controller — Session Lifecycle", () => {
	test.describe.configure({ timeout: 60_000 });
	test.use({ viewport: { width: 1440, height: 900 } });

	test("switching sessions scrolls new session to bottom", async ({
		page,
		appUrl,
	}) => {
		// Session A: 40-turn conversation (starts loaded)
		const sessionAEvents = generateConversationEvents(TURN_COUNT);
		// Session B: 20-turn conversation (loaded on switch)
		const sessionBEvents = generateConversationEvents(20);

		const _wsMock = await mockDaemonWithViewSessionRpc(
			page,
			{
				initMessages: [
					{
						type: "mock_transcript_snapshot",
						id: "sess-switch-A",
						events: sessionAEvents,
					},
					{ type: "status", status: "idle" },
					{
						type: "model_info",
						model: "claude-sonnet-4",
						provider: "anthropic",
					},
					{ type: "client_count", count: 1 },
					{
						type: "shell_snapshot",
						roots: true,
						sessions: [
							{
								id: "sess-switch-A",
								title: "Session A",
								status: "idle",
								updatedAt: Date.now(),
								messageCount: TURN_COUNT * 2,
							},
							{
								id: "sess-switch-B",
								title: "Session B",
								status: "idle",
								updatedAt: Date.now() - 3600_000,
								messageCount: 40,
							},
						],
					},
					{
						type: "mock_model_catalog",
						providers: [
							{
								id: "anthropic",
								name: "Anthropic",
								configured: true,
								models: [
									{
										id: "claude-sonnet-4",
										name: "claude-sonnet-4",
										provider: "anthropic",
									},
								],
							},
						],
					},
					{
						type: "mock_agent_catalog",
						providerScope: { id: "opencode", name: "OpenCode" },
						agents: [
							{
								id: "code",
								name: "Code",
								description: "General coding assistant",
							},
						],
					},
				],
				responses: new Map(),
			},
			new Map([
				[
					"sess-switch-B",
					[
						{
							type: "mock_transcript_snapshot",
							id: "sess-switch-B",
							events: sessionBEvents,
						},
						{ type: "status", status: "idle" },
					],
				],
			]),
		);

		await page.goto(new URL("/s/sess-switch-A", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await waitForInitialMessages(page);

		// Session A should be at the bottom
		const distA = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(distA).toBeLessThan(50);

		// Click on Session B in the sidebar
		const sessionACount = await page.locator(".msg-container").count();
		await page.locator('text="Session B"').click();
		await expect(
			page.locator(
				'#session-list .session-item[data-session-id="sess-switch-B"]',
			),
		).toHaveClass(/active/);
		await expect
			.poll(() => page.locator(".msg-container").count())
			.not.toBe(sessionACount);
		await waitForStableScroll(page);

		// Session B should also be scrolled to the bottom
		const distB = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(distB).toBeLessThan(50);

		// Verify Session B actually has content (not empty)
		const msgCount = await page.evaluate(() => {
			return document.querySelectorAll(".msg-container").length;
		});
		expect(msgCount).toBeGreaterThan(5);
	});

	test("empty session shows content when first message streams in", async ({
		page,
		appUrl,
	}) => {
		// Start with an empty session (no events, no history)
		const wsMock = await mockDaemonWebSocket(page, {
			initMessages: [
				{
					type: "mock_transcript_snapshot",
					id: "sess-empty-001",
					// No events — empty session
				},
				{ type: "status", status: "idle" },
				{ type: "model_info", model: "claude-sonnet-4", provider: "anthropic" },
				{ type: "client_count", count: 1 },
				{
					type: "shell_snapshot",
					roots: true,
					sessions: [
						{
							id: "sess-empty-001",
							title: "New session",
							status: "idle",
							updatedAt: Date.now(),
							messageCount: 0,
						},
					],
				},
				{
					type: "mock_model_catalog",
					providers: [
						{
							id: "anthropic",
							name: "Anthropic",
							configured: true,
							models: [
								{
									id: "claude-sonnet-4",
									name: "claude-sonnet-4",
									provider: "anthropic",
								},
							],
						},
					],
				},
				{
					type: "mock_agent_catalog",
					providerScope: { id: "opencode", name: "OpenCode" },
					agents: [
						{
							id: "code",
							name: "Code",
							description: "General coding assistant",
						},
					],
				},
			],
			responses: new Map(),
		});

		// Open the empty session's own address. appUrl names the recording's
		// session, and a switch to a different session that brings no replay
		// is treated as stale and ignored.
		await page.goto(new URL("/s/sess-empty-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await expect(page.locator("#messages")).toBeVisible();

		// Simulate: user sent a message, server starts processing
		wsMock.sendMessage({
			type: "user_message",
			sessionId: "sess-empty-001",
			text: "Hello, can you help me?",
		});
		wsMock.sendMessage({
			type: "status",
			sessionId: "sess-empty-001",
			status: "processing",
		});

		// Stream response
		for (let i = 0; i < 8; i++) {
			wsMock.sendMessage({
				type: "delta",
				sessionId: "sess-empty-001",
				text: `This is line ${i} of the response. It contains enough text to create vertical height in the scroll container for testing purposes. `,
			});
			await expect(page.locator("#messages")).toContainText(
				`This is line ${i} of the response.`,
			);
		}

		await expect
			.poll(async () =>
				page.evaluate(() => {
					const el = document.getElementById("messages");
					return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
				}),
			)
			.toBeLessThan(100);

		// Should be near the bottom — auto-scroll working for empty session
		const distFromBottom = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(distFromBottom).toBeLessThan(100);

		// Should have rendered messages
		const msgCount = await page.evaluate(() => {
			return document.querySelectorAll(".msg-container").length;
		});
		expect(msgCount).toBeGreaterThan(0);

		// Complete the turn
		wsMock.sendMessage({ type: "done", sessionId: "sess-empty-001", code: 0 });
		wsMock.sendMessage({
			type: "status",
			sessionId: "sess-empty-001",
			status: "idle",
		});
	});

	test("multi-turn streaming: auto-scroll works across done→new message→streaming cycles", async ({
		page,
		appUrl,
	}) => {
		const initMessages = createInitMessages(10);

		const wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await waitForInitialMessages(page);

		wsMock.sendMessage({ type: "status", status: "processing" });

		for (let i = 0; i < 5; i++) {
			wsMock.sendMessage({
				type: "delta",
				text: `Turn 1 content line ${i}. Adding enough text to grow the scroll height meaningfully. `,
			});
			await expect(page.locator("#messages")).toContainText(
				`Turn 1 content line ${i}.`,
			);
		}
		wsMock.sendMessage({ type: "done", code: 0 });
		wsMock.sendMessage({ type: "status", status: "idle" });
		await waitForStableScroll(page);

		// Should be at bottom after turn 1
		let dist = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(dist).toBeLessThan(100);

		wsMock.sendMessage({ type: "status", status: "processing" });
		wsMock.sendMessage({
			type: "user_message",
			text: "Follow-up question for turn 2",
		});
		wsMock.sendMessage({ type: "status", status: "processing" });
		await expect(page.locator("#messages")).toContainText(
			"Follow-up question for turn 2",
		);

		for (let i = 0; i < 5; i++) {
			wsMock.sendMessage({
				type: "delta",
				text: `Turn 2 content line ${i}. More text to ensure scrolling continues to work on subsequent turns. `,
			});
			await expect(page.locator("#messages")).toContainText(
				`Turn 2 content line ${i}.`,
			);
		}
		wsMock.sendMessage({ type: "done", code: 0 });
		wsMock.sendMessage({ type: "status", status: "idle" });
		await waitForStableScroll(page);

		// Should still be at bottom after turn 2
		dist = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(dist).toBeLessThan(100);
	});

	test("large session loads an older page on scroll-up", async ({
		page,
		appUrl,
	}) => {
		// 80 turns = ~160+ messages. Only the newest 50 render initially.
		const initMessages = createInitMessages(80);

		const _wsMock = await mockDaemonWebSocket(page, {
			initMessages,
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await waitForInitialMessages(page);

		// Count initial messages (should be ~50 due to paging)
		const initialCount = await page.evaluate(() => {
			return document.querySelectorAll(".msg-container").length;
		});
		expect(initialCount).toBeLessThan(100);
		expect(initialCount).toBeGreaterThan(20);

		// Sample the existing anchor before the history RPC can prepend rows.
		const anchorBefore = await page.evaluate(() => {
			const el = document.getElementById("messages");
			const anchor = el?.querySelector(".msg-user[data-uuid]");
			const uuid = anchor?.getAttribute("data-uuid");
			if (!el || !anchor || !uuid) throw new Error("Missing history anchor");
			el.scrollTop = 0;
			return { uuid, top: anchor.getBoundingClientRect().top };
		});
		await expect
			.poll(
				async () =>
					(await page.locator(".msg-container").count()) > initialCount ||
					(await page.locator(".history-beginning").isVisible()),
			)
			.toBe(true);

		// More messages should have loaded through LoadMoreHistory.
		const afterCount = await page.evaluate(() => {
			return document.querySelectorAll(".msg-container").length;
		});

		expect(afterCount).toBeGreaterThan(initialCount);
		await waitForStableScroll(page);
		const anchorAfter = await page
			.locator(`.msg-user[data-uuid="${anchorBefore.uuid}"]`)
			.evaluate((el) => el.getBoundingClientRect().top);
		expect(Math.abs(anchorAfter - anchorBefore.top)).toBeLessThan(200);
	});

	test("a first page shorter than the pane keeps loading older pages", async ({
		page,
		appUrl,
	}) => {
		// The whole first page fits, so the history sentinel is on screen from
		// the start and never scrolls in. Older pages must load anyway.
		// The 50-row first page renders about 13,000px tall.
		await page.setViewportSize({ width: 1280, height: 20_000 });
		await mockDaemonWebSocket(page, {
			initMessages: createInitMessages(30),
			responses: new Map(),
		});

		await page.goto(new URL("/s/sess-scroll-001", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await waitForInitialMessages(page);

		// 30 turns exceed the 50-row first page, so the start is only reached by paging.
		await expect(page.locator(".history-beginning")).toBeAttached();
	});

	test("a fork with collapsed prior conversation does not page its inherited history", async ({
		page,
		appUrl,
	}) => {
		// A side thread of a long session: every older page is inherited and
		// lands inside the collapsed "Prior conversation" block, so the history
		// sentinel never leaves view. Paging it all flashed "Loading history..."
		// once per page and bounced the chat up and down.
		const start = Date.parse("2026-10-27T10:00:00Z");
		const forkId = "fork-paging";
		const at = (i: number) => start + i * 60_000;
		const history = (i: number) =>
			[
				{
					id: `user-${i}`,
					role: "user",
					time: { created: at(i) },
					parts: [{ id: `prompt-${i}`, type: "text", text: `Prompt ${i}` }],
				},
				{
					id: `assistant-${i}`,
					role: "assistant",
					parentID: `user-${i}`,
					time: { created: at(i) + 1000, completed: at(i) + 2000 },
					parts: [{ id: `response-${i}`, type: "text", text: `Response ${i}` }],
				},
			] as const;
		const rows = [28, 29, 30, 31].flatMap((i) =>
			history(i).flatMap(({ parts, ...message }) => [
				{ _tag: "message", message },
				...parts.map((part) => ({
					_tag: "part",
					messageId: message.id,
					sortOrder: 0,
					part,
				})),
			]),
		);
		let pages = 0;
		await mockWsRpc(page, {
			stubs: {
				ResolveSession: () => ({ projectSlug: "e2e-replay" }),
				ViewSession: () => ({ ok: true }),
				// Endless inherited history, always older than the last page.
				LoadMoreHistory: ({ sessionId }) => {
					pages += 1;
					const first = 28 - pages * 2;
					return {
						projectSlug: "e2e-replay",
						sessionId,
						messages: [first, first + 1].flatMap(history),
						hasMore: true,
					};
				},
			},
			streams: {
				SubscribeSessionDetail: () => [
					{ _tag: "snapshot", rows, sequence: 1, hasMore: true },
					{ _tag: "synchronized" },
				],
			},
		});
		await mockDaemonWebSocket(page, {
			initMessages: [
				{
					type: "shell_snapshot",
					roots: true,
					sessions: [
						{
							id: forkId,
							title: "Side question",
							status: "idle",
							updatedAt: at(31),
							messageCount: 8,
							forkedFrom: "fork-source",
							forkPointMessageId: "assistant-30",
							forkPointTimestamp: at(30) + 1500,
						},
					],
				},
			],
			responses: new Map(),
		});

		await page.goto(new URL(`/s/${forkId}`, appUrl).href);
		await expect(page.locator(".msg-assistant").last()).toContainText(
			"Response 31",
		);
		await expect(page.locator(".fork-context-toggle")).toBeVisible();
		// test-waits-allow real-wait: proving no page loads needs a window; unpaused it loads dozens in this time.
		await page.waitForTimeout(1000);
		expect(pages).toBe(0);

		// Expanded, the inherited history is on screen and pages as usual.
		await page.locator(".fork-context-toggle").click();
		await page.locator("#messages").evaluate((el) => {
			el.scrollTop = 0;
		});
		await expect.poll(() => pages).toBeGreaterThan(0);
	});

	test("session switch while scrolled up resets to bottom on new session", async ({
		page,
		appUrl,
	}) => {
		const sessionAEvents = generateConversationEvents(TURN_COUNT);
		const sessionBEvents = generateConversationEvents(15);

		const _wsMock = await mockDaemonWithViewSessionRpc(
			page,
			{
				initMessages: [
					{
						type: "mock_transcript_snapshot",
						id: "sess-scrollup-A",
						events: sessionAEvents,
					},
					{ type: "status", status: "idle" },
					{
						type: "model_info",
						model: "claude-sonnet-4",
						provider: "anthropic",
					},
					{ type: "client_count", count: 1 },
					{
						type: "shell_snapshot",
						roots: true,
						sessions: [
							{
								id: "sess-scrollup-A",
								title: "Session A (long)",
								status: "idle",
								updatedAt: Date.now(),
								messageCount: TURN_COUNT * 2,
							},
							{
								id: "sess-scrollup-B",
								title: "Session B (short)",
								status: "idle",
								updatedAt: Date.now() - 3600_000,
								messageCount: 30,
							},
						],
					},
					{
						type: "mock_model_catalog",
						providers: [
							{
								id: "anthropic",
								name: "Anthropic",
								configured: true,
								models: [
									{
										id: "claude-sonnet-4",
										name: "claude-sonnet-4",
										provider: "anthropic",
									},
								],
							},
						],
					},
					{
						type: "mock_agent_catalog",
						providerScope: { id: "opencode", name: "OpenCode" },
						agents: [
							{
								id: "code",
								name: "Code",
								description: "General coding assistant",
							},
						],
					},
				],
				responses: new Map(),
			},
			new Map([
				[
					"sess-scrollup-B",
					[
						{
							type: "mock_transcript_snapshot",
							id: "sess-scrollup-B",
							events: sessionBEvents,
						},
						{ type: "status", status: "idle" },
					],
				],
			]),
		);

		await page.goto(new URL("/s/sess-scrollup-A", appUrl).href);
		await page.locator("#connect-overlay").waitFor({
			state: "hidden",
			timeout: 15_000,
		});
		await waitForInitialMessages(page);

		// Verify Session A is at bottom
		let dist = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(dist).toBeLessThan(50);

		// Scroll way up in Session A
		await scrollUpIncrementally(page, SCROLL_UP_PX);

		// Verify we're NOT at the bottom (detached)
		const scrollBtn = page.locator("#scroll-btn");
		await expect(scrollBtn).toBeVisible({ timeout: 3000 });

		// Switch to Session B
		const sessionACount = await page.locator(".msg-container").count();
		await page.locator('text="Session B (short)"').click();
		await expect(
			page.locator(
				'#session-list .session-item[data-session-id="sess-scrollup-B"]',
			),
		).toHaveClass(/active/);
		await expect
			.poll(() => page.locator(".msg-container").count())
			.not.toBe(sessionACount);
		await waitForStableScroll(page);

		// Session B should be at the bottom, regardless of A's scroll state
		dist = await page.evaluate(() => {
			const el = document.getElementById("messages");
			return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
		});
		expect(dist).toBeLessThan(50);

		// Scroll-to-bottom button should NOT be visible on new session
		await expect(scrollBtn).toBeHidden({ timeout: 3000 });
	});
});
