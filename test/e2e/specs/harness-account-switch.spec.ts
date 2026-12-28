import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { Effect, Fiber, Schema, Stream } from "effect";
import type { SessionInfo } from "../../../src/lib/contracts/ws-rpc.js";
import {
	handoffMessagesLine,
	usageForecastTime,
} from "../../../src/lib/frontend/utils/continuation.js";
import { formatSnoozeTime } from "../../../src/lib/frontend/utils/format.js";
import type { ProcessMark } from "../../helpers/fake-claude-process-sdk.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { openPickerAccounts, openPickerRoot } from "../helpers/model-picker.js";
import { expect, test } from "../helpers/process-harness-fixture.js";
import { closeSettings } from "../helpers/settings.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";
import { PermissionPage } from "../page-objects/permission.page.js";

// Failures: the agent reuses the old native session, receives unbounded history
// or general tool results, loses the first request, or exposes hidden context.
const firstPrompt = "approval-account-switch-history";
const recentPrompt = "Keep the established plan in mind.";
const currentPrompt =
	"Continue with the next step.\nKeep this request verbatim.";
const omittedAssistantMarker = "OMIT-THIS-ASSISTANT-CONTEXT";
const generalToolResult = "ACCOUNT-SWITCH-GENERAL-TOOL-RESULT";
const handoffMarker = "[Conduit context handoff]";

test.use({
	locale: new Intl.DateTimeFormat().resolvedOptions().locale,
	harnessOptions: {
		// The fake SDK writes limit transcripts and gates beside the proof file.
		restartProof: true,
		continuationSweepIntervalMs: 1000,
		// Turns are rejected unless their model is in the provider's catalog.
		capabilityModels: [
			{ id: "harness", name: "Harness", providerId: "claude" },
		],
		capabilityAgents: [
			{ id: "default", name: "Default" },
			{ id: "reviewer", name: "Reviewer" },
		],
	},
});

/**
 * Main keeps a resume divider in its turn's log, which opens collapsed
 * (755079a0, 4ee235af): open every turn until the divider shows.
 */
const openDivider = async (page: Page) => {
	const divider = page.getByTestId("transcript-divider");
	const collapsed = page.locator(
		'.turn-activity-toggle[aria-expanded="false"]',
	);
	await expect(async () => {
		while (await collapsed.count()) await collapsed.first().click();
		expect(await divider.count()).toBeGreaterThan(0);
	}).toPass();
	return divider;
};

/** A runner that outlived a restart reports to the old server, so read its marks from the proof file. */
const readProofMarks = (root: string): ProcessMark[] =>
	existsSync(join(root, "sdk-proof.ndjson"))
		? readAppendedText(join(root, "sdk-proof.ndjson"))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as ProcessMark)
		: [];

// Failures: an acknowledged account is absent from disk, session creation falls
// back to OpenCode, or the Claude runner uses a different account directory.
test("a just-added Claude account can run a session immediately", async ({
	harness,
}, testInfo) => {
	const browser = await harness.connect();
	const configDir = mkdtempSync(join(harness.root, "immediate-account-"));
	const { addedInstanceId } = await Effect.runPromise(
		browser.rpc.AddInstance({
			name: "Immediate account",
			driver: "claude",
			configDir,
		}),
	);
	if (!addedInstanceId) throw new Error("No immediate account ID");
	const { sessionId } = await Effect.runPromise(
		browser.rpc.CreateSession({
			permissionMode: "ask",
			projectSlug: "process-test",
			instanceId: Schema.decodeUnknownSync(
				Schema.String.pipe(Schema.brand("AccountId")),
			)(addedInstanceId),
			model: { modelId: "harness", providerId: "claude" },
			originId: browser.originId,
		}),
	);
	const prompt = "immediate-account-session";
	await Effect.runPromise(
		browser.rpc["input.submit"]({
			sessionId,
			text: prompt,
			inputId: "immediate-account-send",
			originId: browser.originId,
			delivery: "queue",
		}),
	);
	await expect
		.poll(() => harness.claudeOptions().find((call) => call.prompt === prompt))
		.toMatchObject({ configDir });
	await expect
		.poll(() => JSON.stringify(readProofMarks(harness.root)))
		.toContain(`done(${prompt})`);
	const history = await Effect.runPromise(
		browser.rpc.LoadMoreHistory({ sessionId }),
	);
	expect(history.messages.some((message) => message.role === "assistant")).toBe(
		true,
	);
	await testInfo.attach("immediate-account-session", {
		body: JSON.stringify({
			addedInstanceId,
			sessionId,
			configDir,
			calls: harness.claudeOptions(),
			history,
		}),
		contentType: "application/json",
	});
});

// Failures: a later instance snapshot erases a setting, a getter returns stale
// memory, or a successful settings RPC replies before daemon.json is written.
test("usage limits and auto-settle survive another config save", async ({
	harness,
}, testInfo) => {
	const browser = await harness.connect();
	const usageLimits = {
		autoResume: true,
		autoSwitch: true,
		warnAt: 80 as const,
		order: ["config-save-account", "claude"],
	};
	const autoSettleAfterDays = null;
	await Effect.runPromise(browser.rpc.SetUsageLimitsSetting({ usageLimits }));
	await Effect.runPromise(
		browser.rpc.SetAutoSettleSetting({ autoSettleAfterDays }),
	);
	const beforeSave = JSON.parse(
		readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
	) as Record<string, unknown>;
	expect(beforeSave).toMatchObject({ usageLimits, autoSettleAfterDays });
	const { addedInstanceId } = await Effect.runPromise(
		browser.rpc.AddInstance({
			name: "Config save account",
			driver: "claude",
			configDir: mkdtempSync(join(harness.root, "config-save-account-")),
		}),
	);
	expect(addedInstanceId).toBe("config-save-account");
	expect(
		await Effect.runPromise(browser.rpc.GetUsageLimitsSetting({})),
	).toEqual({ usageLimits });
	expect(await Effect.runPromise(browser.rpc.GetAutoSettleSetting({}))).toEqual(
		{ autoSettleAfterDays },
	);
	const afterSave = JSON.parse(
		readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
	) as Record<string, unknown>;
	expect(afterSave).toMatchObject({
		usageLimits,
		autoSettleAfterDays,
		instances: expect.arrayContaining([
			expect.objectContaining({ id: addedInstanceId }),
		]),
	});
	await testInfo.attach("settings-config-save", {
		body: JSON.stringify({ beforeSave, afterSave }),
		contentType: "application/json",
	});
});

// Failures: returning to an account drops its native cursor, repeats delivered
// history, loses the cut-off, previews full history, or loops on a stale cursor.
for (const stale of [false, true]) {
	test(
		stale
			? "scenario 8: switching 1→2→1 with a stale resume ID falls back to a full handoff exactly once"
			: "returning 1→2→1 resumes account 1 with only its undelivered catch-up",
		async ({ page, harness }, testInfo) => {
			test.setTimeout(120_000);
			const artifacts = resolve(
				"test-results/account-switch",
				`${testInfo.project.name}-return-${stale ? "stale" : "valid"}-${testInfo.retry}`,
			);
			mkdirSync(artifacts, { recursive: true });
			const browser = await harness.connect();
			const accounts: { id: string; configDir: string }[] = [];
			for (const name of ["Account 1", "Account 2"]) {
				const configDir = mkdtempSync(join(harness.root, "return-account-"));
				const { addedInstanceId } = await Effect.runPromise(
					browser.rpc.AddInstance({ name, driver: "claude", configDir }),
				);
				if (!addedInstanceId) throw new Error(`No instance ID for ${name}`);
				accounts.push({ id: addedInstanceId, configDir });
			}
			const [account1, account2] = accounts;
			if (!account1 || !account2) throw new Error("Two accounts are required");
			const { savedSlug: projectSlug } = await Effect.runPromise(
				browser.rpc.SaveProject({
					folders: [mkdtempSync(join(harness.root, "return-project-"))],
				}),
			);
			if (!projectSlug) throw new Error("No return project slug");
			await expect
				.poll(() => {
					const file = join(harness.configDir, "daemon.json");
					if (!existsSync(file)) return false;
					const config: { instances?: { id: string }[] } = JSON.parse(
						readFileSync(file, "utf8"),
					);
					return accounts.every((account) =>
						config.instances?.some((instance) => instance.id === account.id),
					);
				})
				.toBe(true);
			const { sessionId } = await Effect.runPromise(
				browser.rpc.CreateSession({
					permissionMode: "ask",
					projectSlug,
					instanceId: Schema.decodeUnknownSync(
						Schema.String.pipe(Schema.brand("AccountId")),
					)(account1.id),
					model: { modelId: "harness", providerId: "claude" },
					originId: browser.originId,
				}),
			);
			const observed: SessionInfo[] = [];
			const subscription = Effect.runFork(
				Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
					Effect.sync(() => {
						if (envelope._tag === "snapshot") observed.push(...envelope.rows);
						if (envelope._tag === "upsert") observed.push(envelope.item);
					}),
				),
			);
			const latest = () =>
				observed.filter((row) => row.id === sessionId).at(-1);
			const proofMarks = () => readProofMarks(harness.root);
			const send = (text: string, commandId: string) =>
				Effect.runPromise(
					browser.rpc["input.submit"]({
						sessionId,
						text,
						inputId: commandId,
						originId: browser.originId,
						delivery: "queue",
					}),
				);
			const switchTo = (instanceId: string, expectedInstanceId: string) =>
				Effect.runPromise(
					browser.rpc.ContinueSession({
						sessionId,
						instanceId,
						expectedInstanceId,
						originId: browser.originId,
					}),
				);
			const previewForAccount = (instanceId: string) =>
				Effect.runPromise(
					browser.rpc.PreviewContinuation({
						sessionId,
						instanceId,
						originId: browser.originId,
					}),
				);
			const first = "return-account-1-already-delivered";
			const elsewhere = "return-account-2-undelivered-history";
			const cutOff =
				"usage-limit-account-1-no-reset: return to finish this request";
			const evidence: Record<string, unknown> = {};
			try {
				writeFileSync(join(harness.root, "release-limit-repeats"), "release");
				await send(first, "return-first");
				await expect
					.poll(() => JSON.stringify(proofMarks()))
					.toContain(`done(${first})`);
				await expect.poll(() => latest()?.status).toBe("idle");
				// Idle output precedes the completion receipt. Wait through the
				// public planner before switching away or sending another turn.
				await expect
					.poll(() => previewForAccount(account1.id))
					.toMatchObject({ included: 0, omitted: 0 });
				const initialEnqueue = proofMarks().find(
					(mark) => mark.kind === "enqueue" && mark.prompt === first,
				);
				if (initialEnqueue?.kind !== "enqueue")
					throw new Error("No initial enqueue");
				const native = proofMarks().find(
					(mark) =>
						mark.kind === "query" && mark.queryId === initialEnqueue.queryId,
				);
				if (native?.kind !== "query")
					throw new Error("No account 1 native session");
				const delivered = await Effect.runPromise(
					browser.rpc.LoadMoreHistory({ sessionId }),
				);
				await switchTo(account2.id, account1.id);
				await send(elsewhere, "return-elsewhere");
				await expect
					.poll(() => JSON.stringify(proofMarks()))
					.toContain(`done(${elsewhere})`);
				await expect.poll(() => latest()?.status).toBe("idle");
				await send(cutOff, "return-cut-off");
				await expect
					.poll(() => latest()?.limitRecovery?.cutOffMessageId)
					.toBeTruthy();
				await expect.poll(() => latest()?.status).toBe("idle");
				const history = await Effect.runPromise(
					browser.rpc.LoadMoreHistory({ sessionId }),
				);
				const preview = await previewForAccount(account1.id);
				expect(preview.included + preview.omitted).toBe(
					history.messages.length - delivered.messages.length - 1,
				);
				expect(preview.included).toBeGreaterThanOrEqual(2);
				expect(preview.firstMessageIncluded).toBe(false);
				evidence["preview"] = preview;
				writeFileSync(
					join(account1.configDir, "conduit-test-switch-turn"),
					"hold",
				);
				writeFileSync(join(harness.root, "release-switch-turn"), "release");
				if (stale)
					writeFileSync(
						join(harness.root, "rejected-resume-session-id"),
						native.sessionId,
					);
				const beforeReturn = harness.claudeOptions().length;
				await switchTo(account1.id, account2.id);
				const returnedCalls = () => harness.claudeOptions().slice(beforeReturn);
				await expect.poll(returnedCalls).toHaveLength(stale ? 2 : 1);
				const [resumed, fresh] = returnedCalls();
				expect(resumed).toMatchObject({
					configDir: account1.configDir,
					resumeId: native.sessionId,
				});
				expect(resumed?.prompt).toContain(handoffMarker);
				expect(resumed?.prompt).toContain(elsewhere);
				expect(resumed?.prompt).not.toContain(first);
				expect(resumed?.prompt?.endsWith(cutOff)).toBe(true);
				expect(resumed?.prompt?.split(cutOff)).toHaveLength(2);
				if (stale) {
					expect(fresh).toMatchObject({
						configDir: account1.configDir,
						resumeId: null,
					});
					expect(fresh?.prompt).toContain(first);
					expect(fresh?.prompt).toContain(elsewhere);
					expect(fresh?.prompt?.endsWith(cutOff)).toBe(true);
				}
				await expect.poll(() => latest()?.limitRecovery).toBeNull();
				await expect.poll(() => latest()?.status).toBe("idle");
				expect(
					proofMarks().filter((mark) => mark.kind === "resume-rejected"),
				).toHaveLength(stale ? 1 : 0);
				expect(returnedCalls()).toHaveLength(stale ? 2 : 1);
				// A later send proves the successful receipt consumed the catch-up.
				await expect
					.poll(() => previewForAccount(account1.id))
					.toMatchObject({ included: 0, omitted: 0 });
				const next = "return-account-1-after-catch-up";
				await send(next, "return-next");
				await expect
					.poll(() => JSON.stringify(proofMarks()))
					.toContain(`done(${next})`);
				expect(harness.claudeOptions().at(-1)?.prompt).toBe(next);
				const app = new AppPage(page);
				await app.goto(
					`${harness.baseUrl}/s/${sessionId}?p=${encodeURIComponent(projectSlug)}`,
				);
				await expect(page.locator(".msg-user .whitespace-pre-wrap")).toHaveText(
					[first, elsewhere, cutOff, next],
				);
				await expect(new ChatPage(page).messagesContainer).not.toContainText(
					handoffMarker,
				);
				await page.screenshot({ path: join(artifacts, "returned.png") });
			} finally {
				evidence["sdkCalls"] = harness.claudeOptions();
				evidence["sdkMarks"] = proofMarks();
				evidence["sessionRows"] = observed;
				writeFileSync(
					join(artifacts, "return.json"),
					JSON.stringify(evidence, null, 2),
				);
				await Effect.runPromise(Fiber.interrupt(subscription));
				await browser.close();
			}
		},
	);
}

for (const dismiss of [false, true]) {
	test(
		dismiss
			? "scenario 7: DismissCutOff removes the hidden note from the next send"
			: "scenarios 1 and 6: a mid-turn limit is projected once and typing continues on account 1 with a hidden note",
		async ({ page, harness }, testInfo) => {
			test.setTimeout(120_000);
			const artifacts = resolve(
				"test-results/account-switch",
				`${testInfo.project.name}-${dismiss ? "dismiss" : "limited"}-${testInfo.retry}`,
			);
			mkdirSync(artifacts, { recursive: true });
			const app = new AppPage(page);
			const chat = new ChatPage(page);
			const browser = await harness.connect();
			const accounts: { id: string; configDir: string }[] = [];
			for (const name of ["Account 1", "Account 2"]) {
				const configDir = mkdtempSync(join(harness.root, "limited-account-"));
				const added = await Effect.runPromise(
					browser.rpc.AddInstance({ name, driver: "claude", configDir }),
				);
				if (!added.addedInstanceId)
					throw new Error(`No instance ID for ${name}`);
				accounts.push({ id: added.addedInstanceId, configDir });
			}
			const account = accounts[0];
			if (!account) throw new Error("Account 1 was not registered");
			const directory = mkdtempSync(join(harness.root, "limited-project-"));
			const { savedSlug: slug } = await Effect.runPromise(
				browser.rpc.SaveProject({
					folders: [directory],
				}),
			);
			if (!slug) throw new Error("No project slug");
			const observed: { sequence: number; session: SessionInfo }[] = [];
			const subscription = Effect.runFork(
				Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
					Effect.sync(() => {
						if (envelope._tag === "snapshot")
							for (const session of envelope.rows)
								observed.push({ sequence: envelope.sequence, session });
						if (envelope._tag === "upsert")
							observed.push({
								sequence: envelope.sequence,
								session: envelope.item,
							});
					}),
				),
			);
			const snapshot = () =>
				Effect.runPromise(
					browser.rpc.SubscribeShell({}).pipe(
						Stream.filter((frame) => frame._tag !== "projects"),
						Stream.take(1),
						Stream.runCollect,
						Effect.map((envelopes) => Array.from(envelopes)[0]),
					),
				);
			try {
				await app.goto(`${harness.baseUrl}/?p=${encodeURIComponent(slug)}`);
				await page.locator("#new-session-btn:visible").click();
				const picker = page.locator(
					'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
				);
				await openPickerRoot(page, picker);
				await page.getByTestId("picker-harness-claude").click();
				await openPickerAccounts(page);
				await page.getByTestId(`picker-account-${account.id}`).click();
				await page.getByTestId("picker-row-model").click();
				await page
					.getByTestId("model-picker-list")
					.locator('[data-provider-id="claude"][data-model-id="harness"]')
					.click();
				await page.keyboard.press("Escape");
				const cutOffText =
					"usage-limit-account-1: keep working on the original request";
				await app.sendMessage(cutOffText);
				await expect(page).toHaveURL(/\/s\/[^/?]+/);
				const sessionId = new URL(page.url()).pathname.split("/").at(-1);
				if (!sessionId) throw new Error("No session ID in browser URL");
				await expect
					.poll(
						() =>
							observed.filter((row) => row.session.id === sessionId).at(-1)
								?.session.limitRecovery,
					)
					.toEqual({
						instanceId: account.id,
						rateLimitType: "seven_day",
						limitedAt: expect.any(Number),
						resetsAt: 1791370800,
						cutOffMessageId: expect.any(String),
						rearms: 0,
						continued: false,
					});
				await chat.waitForStreamingComplete();
				await expect
					.poll(() =>
						harness.marks.some(
							(mark) => mark.kind === "usage-limit" && mark.phase === "limited",
						),
					)
					.toBe(true);
				await chat.expandTurnActivity();
				await expect(chat.toolBlocks.last()).toHaveAttribute(
					"data-tool-status",
					"completed",
				);
				await expect(chat.messagesContainer).not.toContainText(
					"You've hit your limit",
				);
				await expect(
					chat.userMessages.last().locator(".whitespace-pre-wrap"),
				).toHaveText(cutOffText);
				const strip = page.getByTestId("usage-limit-strip");
				const cutOffTag = page.getByTestId("cut-off-tag");
				await test.step("limited-session strip and cut-off tag", async () => {
					const phone = testInfo.project.name === "mobile";
					// The fixture's reset has passed, so the strip offers to continue.
					await expect(strip.getByTestId("usage-limit-title")).toHaveText(
						"Limit looks reset · Continue now",
					);
					await expect(strip.getByTestId("usage-limit-detail")).toHaveCount(0);
					await expect(cutOffTag).toHaveCount(1);
					await expect(
						chat.userMessages.last().getByTestId("cut-off-tag"),
					).toHaveText(
						phone ? "Cut off · Dismiss" : "Cut off by usage limit · Dismiss",
					);
					await page.screenshot({ path: join(artifacts, "01-limited.png") });
				});
				// The run's file capture lands after its turn settles (f02e9.8), and
				// would move the snapshot taken here.
				await expect.poll(() => harness.uncapturedRuns(sessionId)).toEqual([]);
				const before = await snapshot();
				writeFileSync(join(harness.root, "release-limit-repeats"), "release");
				await expect
					.poll(() =>
						harness.marks.some(
							(mark) =>
								mark.kind === "usage-limit" && mark.phase === "repeated",
						),
					)
					.toBe(true);
				const after = await snapshot();
				// These isolated rejected background notices must not advance the
				// client read-model cursor at all, proving they appended no new limit.
				expect(before?._tag).toBe("snapshot");
				expect(after).toEqual(before);
				writeFileSync(
					join(artifacts, "duplicate-limit-client-snapshots.json"),
					JSON.stringify({ before, after }, null, 2),
				);
				if (dismiss) {
					await page.getByTestId("cut-off-dismiss").click();
					await expect(cutOffTag).toHaveCount(0);
					await expect(strip).toBeVisible();
					const dismissed = await snapshot();
					if (dismissed?._tag !== "snapshot")
						throw new Error("No session snapshot after Dismiss");
					expect(
						dismissed.rows.find((row) => row.id === sessionId)?.limitRecovery,
					).toEqual({
						instanceId: account.id,
						rateLimitType: "seven_day",
						limitedAt: expect.any(Number),
						resetsAt: 1791370800,
						rearms: 0,
						continued: false,
					});
					// Repeated Dismiss is an error-free no-op through the same RPC.
					await Effect.runPromise(browser.rpc.DismissCutOff({ sessionId }));
				}
				const typedText = dismiss
					? "Continue after Dismiss."
					: "Continue while limited.";
				await app.sendMessage(typedText);
				await expect
					.poll(
						() =>
							harness
								.claudeOptions()
								.find((call) => call.prompt?.endsWith(typedText)),
						{ timeout: 5000 },
					)
					.toBeDefined();
				const sent = harness
					.claudeOptions()
					.find((call) => call.prompt?.endsWith(typedText));
				expect(sent?.configDir).toBe(account.configDir);
				expect(sent?.prompt?.startsWith("[Conduit still-open note]")).toBe(
					!dismiss,
				);
				if (dismiss) expect(sent?.prompt).toBe(typedText);
				await expect(
					chat.userMessages.last().locator(".whitespace-pre-wrap"),
				).toHaveText(typedText);
				await expect(chat.messagesContainer).not.toContainText(
					"[Conduit still-open note]",
				);
				await expect(chat.assistantMessages.last()).toContainText(
					`done(${typedText})`,
				);
				await chat.waitForStreamingComplete();
				await expect
					.poll(
						() =>
							observed.filter((row) => row.session.id === sessionId).at(-1)
								?.session.limitRecovery,
					)
					.toBeNull();
				await expect(strip).toHaveCount(0);
				await expect(cutOffTag).toHaveCount(0);
				await page.screenshot({ path: join(artifacts, "02-replied.png") });
				const mark = harness.marks.find(
					(mark) => mark.kind === "usage-limit" && mark.phase === "limited",
				);
				if (mark?.kind !== "usage-limit")
					throw new Error("No native limit transcript mark");
				const native: unknown = JSON.parse(
					readFileSync(
						join(
							harness.root,
							`provisional-limit-native-${mark.sessionId}.json`,
						),
						"utf8",
					),
				);
				expect(native).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							type: "user",
							message: {
								role: "user",
								content: [{ type: "text", text: cutOffText }],
							},
						}),
					]),
				);
				writeFileSync(
					join(artifacts, "provisional-native-transcript.json"),
					JSON.stringify(native, null, 2),
				);
				await page.reload();
				await app.connectOverlay.waitFor({ state: "detached" });
				await expect(chat.messagesContainer).not.toContainText(
					"You've hit your limit",
				);
				await expect(
					chat.userMessages.locator(".whitespace-pre-wrap"),
				).toHaveText([cutOffText, typedText]);
			} finally {
				writeFileSync(
					join(artifacts, "sdk-calls.json"),
					JSON.stringify(harness.claudeOptions(), null, 2),
				);
				writeFileSync(
					join(artifacts, "client-session-rows.json"),
					JSON.stringify(observed, null, 2),
				);
				await Effect.runPromise(Fiber.interrupt(subscription));
			}
		},
	);
}

// Failures: retry adds a user bubble, loses the native resume ID, caches a
// refusal, blocks on an inconclusive probe, appends events before a gate, or
// ignores a fresh limit before the resumed turn produces a reply.
for (const decision of [
	"available",
	"relapsed",
	"fail",
	"hang",
	"limited",
	"unavailable",
	"busy",
	"stale",
] as const) {
	test(`Try again through RPC: ${decision}`, async ({
		page,
		harness,
	}, testInfo) => {
		test.setTimeout(120_000);
		const app = new AppPage(page);
		const strip = page.getByTestId("usage-limit-strip");
		const tryAgain = page.getByTestId("usage-limit-used-reset");
		const artifacts = resolve(
			"test-results/account-switch",
			`${testInfo.project.name}-continue-${decision}-${testInfo.retry}`,
		);
		mkdirSync(artifacts, { recursive: true });
		const browser = await harness.connect();
		const configDir = mkdtempSync(join(harness.root, "retry-account-"));
		// Keep the initial strip limited until the user's fresh retry probe.
		writeFileSync(join(configDir, "conduit-test-quota"), "limited");
		const { addedInstanceId } = await Effect.runPromise(
			browser.rpc.AddInstance({
				name: "Retry account",
				driver: "claude",
				configDir,
			}),
		);
		if (!addedInstanceId) throw new Error("No retry account ID");
		const instanceId = Schema.decodeUnknownSync(
			Schema.String.pipe(Schema.brand("AccountId")),
		)(addedInstanceId);
		const directory = mkdtempSync(join(harness.root, "retry-project-"));
		const { savedSlug: projectSlug } = await Effect.runPromise(
			browser.rpc.SaveProject({ folders: [directory] }),
		);
		if (!projectSlug) throw new Error("No retry project slug");
		// Session creation resolves the account from daemon.json, which reaches
		// disk only after 500 ms without project RPCs (each one bumps lastUsed
		// and restarts that debounce), so wait without sending any.
		await expect
			.poll(
				() =>
					existsSync(join(harness.configDir, "daemon.json")) &&
					JSON.parse(
						readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
					).instances?.some(
						(instance: { id: string }) => instance.id === instanceId,
					),
			)
			.toBe(true);
		const { sessionId } = await Effect.runPromise(
			browser.rpc.CreateSession({
				permissionMode: "ask",
				projectSlug,
				originId: browser.originId,
				instanceId,
				model: { modelId: "harness", providerId: "claude" },
			}),
		);
		const observed: { sequence: number; session: SessionInfo }[] = [];
		const subscription = Effect.runFork(
			Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
				Effect.sync(() => {
					if (envelope._tag === "snapshot")
						for (const session of envelope.rows)
							observed.push({ sequence: envelope.sequence, session });
					if (envelope._tag === "upsert")
						observed.push({
							sequence: envelope.sequence,
							session: envelope.item,
						});
				}),
			),
		);
		const snapshot = () =>
			Effect.runPromise(
				browser.rpc.SubscribeShell({}).pipe(
					Stream.filter((frame) => frame._tag !== "projects"),
					Stream.take(1),
					Stream.runCollect,
					Effect.map((envelopes) => Array.from(envelopes)[0]),
				),
			);
		const latest = () =>
			observed.filter((row) => row.session.id === sessionId).at(-1)?.session;
		const cutOffText =
			"usage-limit-account-1-no-reset: finish the original request";
		const evidence: Record<string, unknown> = {};
		try {
			// Release background duplicates before taking stable gate snapshots.
			writeFileSync(join(harness.root, "release-limit-repeats"), "release");
			await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					text: cutOffText,
					inputId: `cut-off-${decision}`,
					originId: browser.originId,
					delivery: "queue",
				}),
			);
			await expect
				.poll(() => latest()?.limitRecovery)
				.toEqual({
					instanceId,
					rateLimitType: "seven_day",
					limitedAt: expect.any(Number),
					cutOffMessageId: expect.any(String),
					rearms: 0,
					continued: false,
				});
			await expect.poll(() => latest()?.status).toBe("idle");
			// The cut-off run's file capture lands after it settles (f02e9.8), and
			// would move the gate's before snapshot.
			await expect.poll(() => harness.uncapturedRuns(sessionId)).toEqual([]);
			const cutOffMessageId = latest()?.limitRecovery?.cutOffMessageId;
			if (!cutOffMessageId) throw new Error("No open cut-off");
			const usageProbes = () =>
				harness.marks.filter(
					(mark) => mark.kind === "usage-probe" && mark.configDir === configDir,
				);
			// Opening the page reads usage once for the usage meter; the
			// decision's own read is the one after it.
			let viewed = 0;
			// The success and the probe refusal are also driven from the strip.
			if (decision === "available" || decision === "limited") {
				await app.goto(
					`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
				);
				// That read waits until 10 s after the cut-off turn ended, which is
				// also how long a poll waits by default.
				await expect
					.poll(() => usageProbes().length, { timeout: 20_000 })
					.toBe(1);
				viewed = 1;
				await expect(page.getByTestId("usage-limit-detail")).toHaveText(
					"Reset time unavailable",
				);
				await expect(tryAgain).toHaveText("I used a reset");
				await page.screenshot({
					path: join(artifacts, "01-no-reset-strip.png"),
				});
			}
			await expect
				.poll(() =>
					harness.marks.some(
						(mark) => mark.kind === "usage-limit" && mark.phase === "repeated",
					),
				)
				.toBe(true);
			const native = harness.marks.find(
				(mark) => mark.kind === "usage-limit" && mark.phase === "limited",
			);
			if (native?.kind !== "usage-limit")
				throw new Error("No native cut-off session");
			if (decision === "busy") {
				await Effect.runPromise(
					browser.rpc["input.submit"]({
						sessionId,
						text: "upgrade-long-turn",
						inputId: "held-turn",
						originId: browser.originId,
						delivery: "queue",
					}),
				);
				await expect.poll(() => latest()?.status).toBe("busy");
				await expect
					.poll(() =>
						harness.marks.some(
							(mark) =>
								mark.kind === "emit" &&
								mark.prompt.endsWith("upgrade-long-turn"),
						),
					)
					.toBe(true);
				const heldDelta = harness.marks.find(
					(mark) =>
						mark.kind === "emit" && mark.prompt.endsWith("upgrade-long-turn"),
				);
				if (heldDelta?.kind !== "emit") throw new Error("No held turn delta");
				// Its first delta must be committed before comparing gate snapshots.
				await expect
					.poll(async () =>
						JSON.stringify(
							(
								await Effect.runPromise(
									browser.rpc.LoadMoreHistory({ sessionId }),
								)
							).messages,
						),
					)
					.toContain(heldDelta.text);
				// The reply cleared recovery; the same-account retry now loses silently.
				await expect.poll(() => latest()?.limitRecovery).toBeNull();
			}
			const resetAt = Math.floor(Date.now() / 1000) + 3600;
			if (decision === "limited")
				writeFileSync(
					join(configDir, "conduit-test-resets-at"),
					String(resetAt),
				);
			writeFileSync(
				join(configDir, "conduit-test-quota"),
				["fail", "hang", "limited", "unavailable"].includes(decision)
					? decision
					: "available",
			);
			writeFileSync(join(harness.root, "hold-continuation"), "hold");
			if (decision === "relapsed")
				writeFileSync(join(harness.root, "limit-continuation"), "limit");
			const before = await snapshot();
			const started = Date.now();
			if (decision === "available") await tryAgain.click();
			const result =
				decision === "available"
					? undefined
					: await Effect.runPromise(
							browser.rpc
								.ContinueSession({
									sessionId,
									instanceId,
									expectedInstanceId:
										decision === "stale" ? "stale-account" : instanceId,
									originId: browser.originId,
								})
								.pipe(Effect.result),
						);
			evidence["before"] = before;
			evidence["result"] = result;
			evidence["elapsedMs"] = Date.now() - started;
			if (!["busy", "stale"].includes(decision))
				await expect
					.poll(() => usageProbes()[viewed])
					.toMatchObject({
						behavior: ["fail", "hang", "limited", "unavailable"].includes(
							decision,
						)
							? decision
							: "available",
					});
			const refusal = {
				limited: "AccountStillLimited",
				unavailable: "AccountUnavailable",
				stale: "StaleSwitch",
			};
			if (decision === "busy" || decision in refusal) {
				if (decision === "busy") expect(result?._tag).toBe("Success");
				else {
					expect(result?._tag).toBe("Failure");
					if (result?._tag !== "Failure") throw new Error("Expected refusal");
					expect(result.failure._tag).toBe(
						refusal[decision as keyof typeof refusal],
					);
					if (decision === "limited") {
						expect(result.failure).toMatchObject({
							label: "weekly limit",
							until: resetAt * 1000,
						});
					}
				}
				const after = await snapshot();
				expect(after).toEqual(before);
				evidence["after"] = after;
				expect(latest()?.resumes ?? []).toEqual([]);
				expect(
					harness
						.claudeOptions()
						.some((call) => call.prompt === "Continue where you left off."),
				).toBe(false);
				if (decision === "limited") {
					await tryAgain.click();
					await expect(
						page.locator('[data-testid="toast"][data-variant="error"]'),
					).toContainText(
						`Claude still shows the weekly limit until ${usageForecastTime(resetAt * 1000, Date.now())}.`,
					);
					await expect(strip).toBeVisible();
					await expect(tryAgain).toBeEnabled();
					await page.screenshot({ path: join(artifacts, "02-refused.png") });
					expect(latest()?.resumes ?? []).toEqual([]);
					expect(
						harness
							.claudeOptions()
							.some((call) => call.prompt === "Continue where you left off."),
					).toBe(false);
				}
			} else {
				if (result) expect(result._tag).toBe("Success");
				if (decision === "hang")
					expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
				await expect.poll(() => latest()?.limitRecovery?.continued).toBe(true);
				expect(latest()?.limitRecovery?.cutOffMessageId).toBe(cutOffMessageId);
				if (decision === "available") {
					// The continuation runs: the strip stays, its button goes.
					await expect(tryAgain).toHaveCount(0);
					await expect(strip).toBeVisible();
				}
				await expect
					.poll(() =>
						harness
							.claudeOptions()
							.find((call) => call.prompt === "Continue where you left off."),
					)
					.toMatchObject({ configDir });
				await expect
					.poll(() =>
						harness.marks.find(
							(mark) =>
								mark.kind === "enqueue" &&
								mark.prompt === "Continue where you left off.",
						),
					)
					.toBeDefined();
				const resumed = harness.marks.find(
					(mark) =>
						mark.kind === "enqueue" &&
						mark.prompt === "Continue where you left off.",
				);
				if (resumed?.kind !== "enqueue")
					throw new Error("No continuation query enqueue");
				const query = harness.marks.find(
					(mark) => mark.kind === "query" && mark.queryId === resumed.queryId,
				);
				expect(query).toMatchObject({ sessionId: native.sessionId });
				const resumeId = harness
					.claudeOptions()
					.find(
						(call) => call.prompt === "Continue where you left off.",
					)?.resumeId;
				// A live query keeps its native ID without another SDK resume launch.
				if (resumeId != null) expect(resumeId).toBe(native.sessionId);
				evidence["nativeQuery"] = query;
				const history = await Effect.runPromise(
					browser.rpc.LoadMoreHistory({ sessionId }),
				);
				evidence["historyBeforeReply"] = history;
				expect(
					JSON.stringify(
						history.messages.filter((message) => message.role === "user"),
					),
				).not.toContain("Continue where you left off.");
				evidence["continued"] = await snapshot();
				writeFileSync(join(harness.root, "release-continuation"), "release");
				if (decision === "relapsed")
					await expect
						.poll(() => latest()?.limitRecovery)
						.toEqual({
							instanceId,
							rateLimitType: "seven_day",
							limitedAt: expect.any(Number),
							cutOffMessageId,
							rearms: 0,
							continued: false,
						});
				else await expect.poll(() => latest()?.limitRecovery).toBeNull();
				await expect.poll(() => latest()?.status).toBe("idle");
				evidence["afterReply"] = await snapshot();
				if (decision === "available") {
					const divider = page.getByTestId("transcript-divider");
					const reply = page
						.locator(".msg-assistant")
						.filter({ hasText: "done(Continue where you left off.)" });
					const dividerAboveReply = async (): Promise<void> => {
						await expect(strip).toHaveCount(0);
						await openDivider(page);
						await expect(divider).toHaveText(
							"↻ Resumed on Retry account · retried by you",
						);
						await expect(reply).toBeVisible();
						const [dividerBox, replyBox] = await Promise.all([
							divider.boundingBox(),
							reply.boundingBox(),
						]);
						if (!dividerBox || !replyBox)
							throw new Error("No divider or reply box");
						expect(replyBox.y).toBeGreaterThanOrEqual(
							dividerBox.y + dividerBox.height,
						);
					};
					await dividerAboveReply();
					await page.screenshot({ path: join(artifacts, "02-resumed.png") });
					await page.reload();
					await app.connectOverlay.waitFor({ state: "detached" });
					await dividerAboveReply();
					await page.screenshot({
						path: join(artifacts, "03-resumed-after-reload.png"),
					});
				}
			}
		} finally {
			writeFileSync(join(harness.root, "release-upgrade-turn"), "release");
			writeFileSync(join(harness.root, "release-continuation"), "release");
			writeFileSync(
				join(artifacts, "continuation-rpc.json"),
				JSON.stringify(evidence, null, 2),
			);
			writeFileSync(
				join(artifacts, "sdk-calls.json"),
				JSON.stringify(harness.claudeOptions(), null, 2),
			);
			writeFileSync(
				join(artifacts, "sdk-marks.json"),
				JSON.stringify(harness.marks, null, 2),
			);
			writeFileSync(
				join(artifacts, "client-session-rows.json"),
				JSON.stringify(observed, null, 2),
			);
			await Effect.runPromise(Fiber.interrupt(subscription));
		}
	});
}

// Failures: automatic recovery ignores the saved order or a fresh quota limit;
// a failed probe blocks a usable target; the target's real limit bounces back
// to the source; the continuation loses its automatic reason or cut-off request.
for (const scenario of ["limited", "probe-failed", "ordered"] as const) {
	const title = {
		limited:
			"scenario 5: auto-switch attempts once when the target's real turn is limited",
		"probe-failed":
			"scenario 13: auto-switch skips Unknown quota and continues on the next account that answers go",
		ordered:
			"auto-switch follows the saved account order, skips Limited quota, and records its reason",
	};
	test(title[scenario], async ({ page, harness }, testInfo) => {
		test.setTimeout(120_000);
		const artifacts = resolve(
			"test-results/account-switch",
			`${testInfo.project.name}-auto-switch-${scenario}-${testInfo.retry}`,
		);
		mkdirSync(artifacts, { recursive: true });
		const browser = await harness.connect();
		const accounts: { id: string; configDir: string }[] = [];
		for (const name of scenario === "limited"
			? ["Account 1", "Account 2"]
			: ["Account 1", "Account 2", "Account 3"]) {
			const configDir = mkdtempSync(join(harness.root, "auto-switch-account-"));
			const { addedInstanceId } = await Effect.runPromise(
				browser.rpc.AddInstance({ name, driver: "claude", configDir }),
			);
			if (!addedInstanceId) throw new Error(`No instance ID for ${name}`);
			accounts.push({ id: addedInstanceId, configDir });
		}
		const [source, firstTarget, third] = accounts;
		const target = scenario === "probe-failed" ? third : firstTarget;
		const preferred = scenario === "ordered" ? third : undefined;
		if (!source || !firstTarget || !target)
			throw new Error("Auto-switch accounts are missing");
		const { savedSlug: projectSlug } = await Effect.runPromise(
			browser.rpc.SaveProject({
				folders: [mkdtempSync(join(harness.root, "auto-switch-project-"))],
			}),
		);
		if (!projectSlug) throw new Error("No auto-switch project slug");
		// The ordered scenario turns auto-switch on and saves its order through Settings below.
		const usageLimits = preferred
			? {
					autoResume: false,
					autoSwitch: false,
					warnAt: 80 as const,
					order: [target.id, preferred.id],
				}
			: {
					autoResume: false,
					autoSwitch: true,
					warnAt: 80 as const,
					order:
						scenario === "probe-failed"
							? [firstTarget.id, target.id, source.id]
							: [target.id, source.id],
				};
		expect(
			await Effect.runPromise(
				browser.rpc.SetUsageLimitsSetting({ usageLimits }),
			),
		).toEqual({ usageLimits });
		// Wait for persistence without resetting its debounce or retrying creation.
		await expect
			.poll(() => {
				const file = join(harness.configDir, "daemon.json");
				if (!existsSync(file)) return undefined;
				const persisted: {
					instances?: { id: string }[];
					usageLimits?: typeof usageLimits;
				} = JSON.parse(readFileSync(file, "utf8"));
				return {
					listed: accounts.every((account) =>
						persisted.instances?.some((instance) => instance.id === account.id),
					),
					usageLimits: persisted.usageLimits,
				};
			})
			.toEqual({ listed: true, usageLimits });
		const { sessionId } = await Effect.runPromise(
			browser.rpc.CreateSession({
				permissionMode: "ask",
				projectSlug,
				instanceId: Schema.decodeUnknownSync(
					Schema.String.pipe(Schema.brand("AccountId")),
				)(source.id),
				model: { modelId: "harness", providerId: "claude" },
				originId: browser.originId,
			}),
		);
		const observed: SessionInfo[] = [];
		const subscription = Effect.runFork(
			Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
				Effect.sync(() => {
					if (envelope._tag === "snapshot") observed.push(...envelope.rows);
					if (envelope._tag === "upsert") observed.push(envelope.item);
				}),
			),
		);
		const latest = () => observed.filter((row) => row.id === sessionId).at(-1);
		const proofMarks = () => readProofMarks(harness.root);
		const sessionUrl = `${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`;
		const openUsageLimitSettings = async () => {
			await page.evaluate(() =>
				window.dispatchEvent(
					new CustomEvent("settings:open", { detail: { section: "usage" } }),
				),
			);
			const section = page.locator("#usage-settings");
			await expect(section.getByTestId("sortable-row").first()).toBeVisible();
			return section;
		};
		const first = `auto-switch-first-request-${scenario}`;
		const cutOff =
			"usage-limit-account-1-no-reset: finish the original request";
		const send = (text: string, commandId: string) =>
			Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					text,
					inputId: commandId,
					originId: browser.originId,
					delivery: "queue",
				}),
			);
		try {
			writeFileSync(join(harness.root, "release-limit-repeats"), "release");
			writeFileSync(
				join(firstTarget.configDir, "conduit-test-quota"),
				scenario === "probe-failed" ? "fail" : "available",
			);
			if (scenario === "probe-failed")
				writeFileSync(
					join(target.configDir, "conduit-test-quota"),
					"available",
				);
			writeFileSync(
				join(target.configDir, "conduit-test-switch-turn"),
				scenario === "ordered" ? "hold" : "limited",
			);
			if (preferred)
				writeFileSync(
					join(preferred.configDir, "conduit-test-quota"),
					"limited",
				);
			await send(first, `first-auto-${scenario}`);
			await expect
				.poll(() => JSON.stringify(proofMarks()))
				.toContain(`done(${first})`);
			await expect.poll(() => latest()?.status).toBe("idle");
			if (preferred) {
				await new AppPage(page).goto(sessionUrl);
				const settings = await openUsageLimitSettings();
				const autoSwitch = settings.getByRole("switch", {
					name: "Toggle auto-switch account when limited",
				});
				await expect(autoSwitch).toHaveAttribute("aria-checked", "false");
				await autoSwitch.click();
				await expect(autoSwitch).toHaveAttribute("aria-checked", "true");
				const names = settings.getByTestId("usage-limit-account-name");
				await expect(names.nth(0)).toHaveText("Account 2");
				await expect(names.nth(1)).toHaveText("Account 3");
				// Phones hide the drag handles until Edit order is pressed.
				if (testInfo.project.name === "mobile")
					await settings.getByTestId("usage-settings-reorder").click();
				// Drag Account 3 above Account 2 with the mouse. The rows slide into the
				// saved order as it loads, and hover's stability check can pass mid-slide,
				// so wait for the slide to finish before measuring the handles. The quota
				// probes settle first: they run on, and count, past the reload below.
				await expect(
					settings.locator(
						'[data-testid="quota-meter"][data-state="checking"]',
					),
				).toHaveCount(0);
				await expect
					.poll(() =>
						settings.evaluate(
							(element) => element.getAnimations({ subtree: true }).length,
						),
					)
					.toBe(0);
				// Hovering scrolls the panel, so measure after it. A row swaps once its
				// centre passes its neighbour's, and a limited card is taller.
				const handle = (name: string) =>
					settings.getByRole("button", { name: `Reorder ${name}` });
				await handle("Account 3").hover();
				const centreY = async (name: string) => {
					const box = await handle(name)
						.locator("xpath=ancestor::li[1]")
						.boundingBox();
					if (!box) throw new Error(`No row for ${name}`);
					return box.y + box.height / 2;
				};
				const grip = await handle("Account 3").boundingBox();
				if (!grip) throw new Error("No drag handle for Account 3");
				const start = {
					x: grip.x + grip.width / 2,
					y: grip.y + grip.height / 2,
				};
				const rise =
					(await centreY("Account 3")) - (await centreY("Account 2")) + 10;
				await page.mouse.move(start.x, start.y);
				await page.mouse.down();
				await page.mouse.move(start.x, start.y - rise, { steps: 12 });
				await page.mouse.up();
				await expect(names.nth(0)).toHaveText("Account 3");
				await expect(names.nth(1)).toHaveText("Account 2");
				const shown = await names.allTextContents();
				await expect
					.poll(() => {
						const persisted: { usageLimits?: typeof usageLimits } = JSON.parse(
							readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
						);
						const saved = persisted.usageLimits;
						return {
							autoSwitch: saved?.autoSwitch,
							first: saved?.order.slice(0, 2),
							length: saved?.order.length,
						};
					})
					.toEqual({
						autoSwitch: true,
						first: [preferred.id, target.id],
						length: shown.length,
					});
				await page.screenshot({
					path: join(artifacts, "settings-reordered.png"),
				});
				await page.reload();
				const reloaded = await openUsageLimitSettings();
				await expect(
					reloaded.getByTestId("usage-limit-account-name"),
				).toHaveText(shown);
				await expect(
					reloaded.getByRole("switch", {
						name: "Toggle auto-switch account when limited",
					}),
				).toHaveAttribute("aria-checked", "true");
				// Opening settings probes every account. Let those probes land before
				// `before` is taken, or they count as auto-switch probes below.
				await expect(
					reloaded.locator(
						'[data-testid="quota-meter"][data-state="checking"]',
					),
				).toHaveCount(0);
				await closeSettings(page);
				await expect(page.locator("#settings-panel")).toBeHidden();
			}
			const before = proofMarks().length;
			await send(cutOff, `cut-off-auto-switch-${scenario}`);
			await expect.poll(() => latest()?.resumes?.length).toBe(1);
			expect(latest()?.resumes?.[0]).toMatchObject({
				instanceId: target.id,
				reason: "auto-switch",
				at: expect.any(Number),
			});
			if (preferred) {
				// The toast lives seven seconds, so it is checked before anything slower.
				const toast = page
					.getByTestId("toast")
					.filter({ hasText: "Switched to Account 2" });
				await expect(toast).toBeVisible();
				await expect(toast).toContainText(
					/Account 1 reached its (weekly|5-hour|usage) limit\./,
				);
				await toast
					.getByTestId("toast-action")
					.filter({ hasText: "What carried over?" })
					.click();
				const review = page.getByTestId("handoff-dialog");
				await expect(review).toHaveAttribute("data-mode", "review");
				await page.screenshot({
					path: join(artifacts, "auto-switch-toast-review.png"),
				});
				await review.getByTestId("handoff-close").click();
				await expect(review).toHaveCount(0);
			}
			await expect
				.poll(() =>
					harness
						.claudeOptions()
						.filter((call) => call.configDir === target.configDir),
				)
				.toHaveLength(1);
			const switched = harness
				.claudeOptions()
				.find((call) => call.configDir === target.configDir);
			expect(switched?.prompt).toContain(handoffMarker);
			expect(switched?.prompt).toContain(first);
			expect(switched?.prompt).toContain("[Conduit still-open note]");
			expect(switched?.prompt?.endsWith(cutOff)).toBe(true);
			expect(switched?.resumeId).toBeNull();
			expect(
				await Effect.runPromise(browser.rpc.GetAgents({ sessionId })),
			).toMatchObject({ instanceId: target.id });
			const probes = () =>
				proofMarks()
					.slice(before)
					.filter((mark) => mark.kind === "usage-probe");
			// Ordered settings reads are shared with pickFailover for 30 seconds.
			// The selected account still gets the continuation's fresh user check.
			expect(
				probes().filter((mark) => mark.configDir === target.configDir),
			).toHaveLength(scenario === "ordered" ? 1 : 2);
			if (scenario === "probe-failed") {
				expect(
					probes().filter((mark) => mark.configDir === firstTarget.configDir),
				).toEqual([expect.objectContaining({ behavior: "fail" })]);
				expect(
					harness
						.claudeOptions()
						.some((call) => call.configDir === firstTarget.configDir),
				).toBe(false);
			}
			if (preferred) {
				expect(probes().map((mark) => mark.configDir)).toEqual([
					target.configDir,
				]);
				expect(
					harness
						.claudeOptions()
						.some((call) => call.configDir === preferred.configDir),
				).toBe(false);
				writeFileSync(join(harness.root, "release-switch-turn"), "release");
				await expect.poll(() => latest()?.limitRecovery).toBeNull();
				await expect(await openDivider(page)).toContainText(
					"Continued on Account 2 · auto-switch",
				);
				await page.screenshot({
					path: join(artifacts, "auto-switch-divider.png"),
				});
			} else {
				await expect
					.poll(() => latest()?.limitRecovery)
					.toMatchObject({
						instanceId: target.id,
						cutOffMessageId: expect.any(String),
						continued: false,
					});
				await expect.poll(() => latest()?.status).toBe("idle");
				const sourceProbes = () =>
					probes().filter((mark) => mark.configDir === source.configDir);
				// Auto-switch never probes the limited source account.
				expect(sourceProbes()).toHaveLength(0);
				await new AppPage(page).goto(sessionUrl);
				const strip = page.getByTestId("usage-limit-strip");
				await expect(strip).toBeVisible();
				await expect(strip).toHaveAttribute("data-state", "limited");
				const settled = Date.now() + 2000;
				await expect.poll(() => Date.now()).toBeGreaterThan(settled);
				await expect(strip).toHaveAttribute("data-state", "limited");
				expect(latest()?.limitRecovery?.scheduledAt).toBeUndefined();
				// The limit's live reading carried every window, so it counts as a
				// fresh read and opening the page reads nothing (main 6688191d, 4a005431).
				expect(sourceProbes()).toHaveLength(0);
				await page.screenshot({ path: join(artifacts, "target-limited.png") });
			}
			await expect.poll(() => latest()?.status).toBe("idle");
			expect(latest()?.resumes).toHaveLength(1);
			expect(
				harness
					.claudeOptions()
					.filter((call) => call.configDir === target.configDir),
			).toHaveLength(1);
			if (scenario === "limited") {
				let durableTargetJson = "null";
				await expect
					.poll(() => {
						const db = new DatabaseSync(harness.daemonStorePath(), {
							readOnly: true,
						});
						try {
							const rows = db
								.prepare(`
									SELECT command.command_id, command.run_id, command.session_id,
										command.provider_id, command.attempt_count, command.error_code,
										json_extract(command.payload_json, '$.inputId') AS input_id,
										run.status AS run_status, run.started_at
									FROM provider_command_outbox command JOIN provider_runs run
										ON run.id = command.run_id AND run.session_id = command.session_id
									WHERE command.session_id = ?
										AND command.project_key = (SELECT project_id FROM sessions WHERE id = ?)
										AND command.effect_type = 'send_turn'
										AND json_extract(command.payload_json, '$.inputId') NOT IN
											('first-auto-limited', 'cut-off-auto-switch-limited')
								`)
								.all(sessionId, sessionId);
							const row = rows.length === 1 ? rows[0] : null;
							durableTargetJson = JSON.stringify(row, null, 2) ?? "null";
							return row;
						} finally {
							db.close();
						}
					})
					.toMatchObject({
						session_id: sessionId,
						provider_id: target.id,
						attempt_count: 1,
						error_code: null,
						run_status: "completed",
						started_at: expect.any(Number),
					});
				writeFileSync(
					join(artifacts, "durable-continuation.json"),
					durableTargetJson,
				);
			}
		} finally {
			writeFileSync(join(harness.root, "release-switch-turn"), "release");
			writeFileSync(
				join(artifacts, "auto-switch.json"),
				JSON.stringify(
					{
						usageLimits,
						observed,
						sdkCalls: harness.claudeOptions(),
						sdkMarks: proofMarks(),
					},
					null,
					2,
				),
			);
			await Effect.runPromise(Fiber.interrupt(subscription));
			await browser.close();
		}
	});
}

// Failures: scheduling probes quota early; a restart loses the durable schedule;
// cancel or Dismiss loses to the sweep; a resume changes the native account/thread
// or adds a user bubble; a due resume with Auto-resume off probes usage or stalls.
for (const scenario of [
	"reset",
	"restart",
	"dismiss",
	"limited",
	"cancel",
] as const) {
	const title = {
		reset:
			"scenario 3: resume at reset keeps the config dir and native resume ID",
		restart:
			"scenario 4: a reset passing while the daemon is down resumes on startup",
		dismiss: "scenario 7: Dismiss cancels a scheduled resume",
		limited:
			"with Auto-resume off, a due resume fires on time without a usage read, even while usage reads limited",
		cancel:
			"CancelContinuation restores the plain limited state and is idempotent",
	};
	test(title[scenario], async ({ page, harness }, testInfo) => {
		test.setTimeout(120_000);
		// These drive Resume at reset and Cancel auto-resume from the strip.
		const ui =
			scenario === "reset" || scenario === "restart" || scenario === "cancel";
		const app = new AppPage(page);
		const strip = page.getByTestId("usage-limit-strip");
		const resumeAtReset = page.getByTestId("usage-limit-resume-at-reset");
		const cancelResume = page.getByTestId("usage-limit-cancel-resume");
		const mobile = testInfo.project.name === "mobile";
		const artifacts = resolve(
			"test-results/account-switch",
			`${testInfo.project.name}-scheduled-${scenario}-${testInfo.retry}`,
		);
		mkdirSync(artifacts, { recursive: true });
		let browser = await harness.connect();
		const configDir = mkdtempSync(join(harness.root, "reset-account-"));
		const { addedInstanceId } = await Effect.runPromise(
			browser.rpc.AddInstance({
				name: "Reset account",
				driver: "claude",
				configDir,
			}),
		);
		if (!addedInstanceId) throw new Error("No reset account ID");
		const instanceId = Schema.decodeUnknownSync(
			Schema.String.pipe(Schema.brand("AccountId")),
		)(addedInstanceId);
		const directory = mkdtempSync(join(harness.root, "reset-project-"));
		const { savedSlug: projectSlug } = await Effect.runPromise(
			browser.rpc.SaveProject({ folders: [directory] }),
		);
		if (!projectSlug) throw new Error("No reset project slug");
		// See the Try again setup: wait for daemon.json without sending RPCs.
		await expect
			.poll(
				() =>
					existsSync(join(harness.configDir, "daemon.json")) &&
					JSON.parse(
						readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
					).instances?.some(
						(instance: { id: string }) => instance.id === instanceId,
					),
			)
			.toBe(true);
		const { sessionId } = await Effect.runPromise(
			browser.rpc.CreateSession({
				permissionMode: "ask",
				projectSlug,
				originId: browser.originId,
				instanceId,
				model: { modelId: "harness", providerId: "claude" },
			}),
		);
		const observed: { sequence: number; session: SessionInfo }[] = [];
		const subscribe = () =>
			Effect.runFork(
				Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
					Effect.sync(() => {
						if (envelope._tag === "snapshot")
							for (const session of envelope.rows)
								observed.push({ sequence: envelope.sequence, session });
						if (envelope._tag === "upsert")
							observed.push({
								sequence: envelope.sequence,
								session: envelope.item,
							});
					}),
				),
			);
		let subscription = subscribe();
		const latest = () =>
			observed.filter((row) => row.session.id === sessionId).at(-1)?.session;
		const snapshot = () =>
			Effect.runPromise(
				browser.rpc.SubscribeShell({}).pipe(
					Stream.filter((frame) => frame._tag !== "projects"),
					Stream.take(1),
					Stream.runCollect,
					Effect.map((envelopes) => Array.from(envelopes)[0]),
				),
			);
		const continuations = () =>
			harness
				.claudeOptions()
				.filter((call) => call.prompt === "Continue where you left off.");
		// Opening the page reads usage once for the usage meter; only later
		// reads belong to the resume decisions.
		let viewed = 0;
		const probes = () =>
			harness.marks
				.filter(
					(mark) => mark.kind === "usage-probe" && mark.configDir === configDir,
				)
				.slice(viewed);
		const evidence: Record<string, unknown> = {};
		try {
			writeFileSync(join(harness.root, "release-limit-repeats"), "release");
			writeFileSync(join(harness.root, "hold-continuation"), "hold");
			// Loading the page and clicking needs a longer lead before the reset.
			const at = Math.floor(Date.now() / 1000) + (ui ? 20 : 10);
			writeFileSync(join(configDir, "conduit-test-resets-at"), String(at));
			await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					text: "usage-limit-account-1: finish the original request after reset",
					inputId: `cut-off-${scenario}`,
					originId: browser.originId,
					delivery: "queue",
				}),
			);
			await expect
				.poll(() => latest()?.limitRecovery)
				.toEqual({
					instanceId,
					rateLimitType: "seven_day",
					limitedAt: expect.any(Number),
					resetsAt: at,
					cutOffMessageId: expect.any(String),
					rearms: 0,
					continued: false,
				});
			await expect.poll(() => latest()?.status).toBe("idle");
			await expect
				.poll(() =>
					harness.marks.some(
						(mark) => mark.kind === "usage-limit" && mark.phase === "repeated",
					),
				)
				.toBe(true);
			const native = harness.marks.find(
				(mark) => mark.kind === "usage-limit" && mark.phase === "limited",
			);
			if (native?.kind !== "usage-limit")
				throw new Error("No native cut-off session");
			const limited = latest()?.limitRecovery;
			const historyBefore = await Effect.runPromise(
				browser.rpc.LoadMoreHistory({ sessionId }),
			);
			// Even a known Limited account must be schedulable without a quota probe.
			writeFileSync(join(configDir, "conduit-test-quota"), "limited");
			if (ui) {
				await app.goto(
					`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
				);
				await expect(strip).toHaveAttribute(
					"data-state",
					"can_resume_at_reset",
				);
				// As above, the read waits until 10 s after the cut-off turn ended.
				await expect.poll(() => probes().length, { timeout: 20_000 }).toBe(1);
				viewed = 1;
				await resumeAtReset.click();
			} else
				await Effect.runPromise(
					browser.rpc.ContinueSession({
						sessionId,
						instanceId,
						expectedInstanceId: instanceId,
						at,
						originId: browser.originId,
					}),
				);
			await expect
				.poll(() => latest()?.limitRecovery)
				.toEqual({ ...limited, scheduledAt: at });
			if (ui) {
				const resetLabel = usageForecastTime(at * 1000, Date.now());
				await expect(strip).toHaveAttribute("data-state", "waiting");
				await expect(page.getByTestId("usage-limit-title")).toHaveText(
					mobile
						? `Resumes ${resetLabel}`
						: `Resumes on Reset account at ${resetLabel}`,
				);
				const countdown = page.getByTestId("usage-limit-detail");
				await expect(countdown).toHaveText(
					mobile ? /^Reset account · in \d+s$/ : /^in \d+s$/,
				);
				// The countdown is derived from the local clock: it ticks with no
				// projection change from the server.
				const shown = await countdown.textContent();
				await expect(countdown).not.toHaveText(shown ?? "");
				expect(latest()?.limitRecovery).toEqual({
					...limited,
					scheduledAt: at,
				});
				await expect(resumeAtReset).toHaveCount(0);
				await expect(cancelResume).toHaveText("Cancel auto-resume");
				await page.screenshot({ path: join(artifacts, "01-waiting.png") });
			}
			expect(probes()).toHaveLength(0);
			expect(continuations()).toHaveLength(0);
			evidence["waiting"] = await snapshot();
			if (scenario !== "limited")
				writeFileSync(join(configDir, "conduit-test-quota"), "available");
			if (scenario === "dismiss" || scenario === "cancel") {
				const request = { projectSlug, sessionId, originId: browser.originId };
				if (scenario === "cancel") await cancelResume.click();
				else await Effect.runPromise(browser.rpc.DismissCutOff(request));
				const { cutOffMessageId: _cutOff, ...dismissed } = limited ?? {};
				await expect
					.poll(() => latest()?.limitRecovery)
					.toEqual(scenario === "dismiss" ? dismissed : limited);
				if (scenario === "cancel") {
					// Cancelling keeps the known reset and offers Resume at reset again.
					await expect(strip).toHaveAttribute(
						"data-state",
						"can_resume_at_reset",
					);
					await expect(resumeAtReset).toBeEnabled();
					await expect(cancelResume).toHaveCount(0);
					await page.screenshot({ path: join(artifacts, "02-cancelled.png") });
				}
				const cancelled = await snapshot();
				await Effect.runPromise(browser.rpc.CancelContinuation(request));
				expect(await snapshot()).toEqual(cancelled);
				await expect
					.poll(() => Date.now() / 1000, { timeout: 30_000 })
					.toBeGreaterThan(at + 2);
				expect(continuations()).toHaveLength(0);
				expect(probes()).toHaveLength(0);
			} else if (scenario === "limited") {
				// With Auto-resume off, the due schedule fires without checking usage.
				await expect
					.poll(() => latest()?.limitRecovery, { timeout: 30_000 })
					.toEqual({ ...limited, continued: true });
				expect(probes()).toHaveLength(0);
				await expect.poll(continuations).toHaveLength(1);
			} else {
				if (scenario === "restart") {
					await Effect.runPromise(Fiber.interrupt(subscription));
					await harness.terminate();
					expect(continuations()).toHaveLength(0);
					await expect
						.poll(() => Date.now() / 1000, { timeout: 30_000 })
						.toBeGreaterThan(at);
					// A 60-second recurring sweep cannot satisfy the 30-second
					// assertion below: this must be the pass at daemon startup.
					await harness.restart({ continuationSweepIntervalMs: 60_000 });
					browser = await harness.connect(sessionId, undefined, projectSlug);
					subscription = subscribe();
					await app.goto(
						`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
					);
				}
				await expect
					.poll(() => latest()?.limitRecovery, { timeout: 30_000 })
					.toEqual({ ...limited, continued: true });
				await expect.poll(continuations).toHaveLength(1);
				expect(continuations()[0]).toMatchObject({ configDir });
				// A runner that outlived a restart reports to the old server, so read
				// every mark from the restart-proof file rather than live IPC.
				const proofMarks = () => readProofMarks(harness.root);
				const continuationEnqueue = () =>
					proofMarks().find(
						(mark) =>
							mark.kind === "enqueue" &&
							mark.prompt === "Continue where you left off.",
					);
				await expect.poll(continuationEnqueue).toBeDefined();
				const resumed = continuationEnqueue();
				if (resumed?.kind !== "enqueue")
					throw new Error("No continuation query enqueue");
				expect(
					proofMarks().find(
						(mark) => mark.kind === "query" && mark.queryId === resumed.queryId,
					),
				).toMatchObject({ sessionId: native.sessionId });
				const resumeId = continuations()[0]?.resumeId;
				if (resumeId != null) expect(resumeId).toBe(native.sessionId);
				const history = await Effect.runPromise(
					browser.rpc.LoadMoreHistory({ sessionId }),
				);
				// The hidden prompt adds no user message; it reopens the cut-off
				// turn, so that turn is working again and has no end yet.
				const userMessages = (messages: typeof history.messages) =>
					messages
						.filter((message) => message.role === "user")
						.map(({ turnTiming, ...message }) => ({
							...message,
							turnTiming: turnTiming && { ...turnTiming, endedAt: undefined },
						}));
				expect(userMessages(history.messages)).toEqual(
					userMessages(historyBefore.messages),
				);
				expect(
					history.messages.filter((message) => message.role === "user").at(-1)
						?.turnTiming,
				).not.toHaveProperty("endedAt");
				evidence["continued"] = await snapshot();
				evidence["historyBeforeReply"] = history;
				writeFileSync(join(harness.root, "release-continuation"), "release");
				await expect.poll(() => latest()?.limitRecovery).toBeNull();
				await expect.poll(() => latest()?.status).toBe("idle");
				// Frame F: the strip is gone and a divider names the reset, above the reply.
				const resume = latest()?.resumes?.at(-1);
				expect(resume).toMatchObject({ instanceId, reason: "reset" });
				if (!resume) throw new Error("No reset resume");
				const divider = page.getByTestId("transcript-divider");
				const reply = page
					.locator(".msg-assistant")
					.filter({ hasText: "done(Continue where you left off.)" });
				const dividerAboveReply = async (): Promise<void> => {
					await expect(strip).toHaveCount(0);
					await openDivider(page);
					await expect(divider).toHaveText(
						`↻ Resumed on Reset account after reset · ${await page.evaluate<string>(`(${formatSnoozeTime})(${resume.at}, Date.now())`)}`,
					);
					await expect(reply).toBeVisible();
					const [dividerBox, replyBox] = await Promise.all([
						divider.boundingBox(),
						reply.boundingBox(),
					]);
					if (!dividerBox || !replyBox)
						throw new Error("No divider or reply box");
					expect(replyBox.y).toBeGreaterThanOrEqual(
						dividerBox.y + dividerBox.height,
					);
				};
				await dividerAboveReply();
				await page.screenshot({
					path: join(artifacts, "02-reset-divider.png"),
				});
				await page.reload();
				await app.connectOverlay.waitFor({ state: "detached" });
				await dividerAboveReply();
				await page.screenshot({
					path: join(artifacts, "03-reset-divider-after-reload.png"),
				});
			}
			evidence["after"] = await snapshot();
		} finally {
			writeFileSync(join(harness.root, "release-continuation"), "release");
			writeFileSync(
				join(artifacts, "scheduled-continuation-rpc.json"),
				JSON.stringify(evidence, null, 2),
			);
			writeFileSync(
				join(artifacts, "sdk-calls.json"),
				JSON.stringify(harness.claudeOptions(), null, 2),
			);
			writeFileSync(
				join(artifacts, "sdk-marks.json"),
				JSON.stringify(harness.marks, null, 2),
			);
			writeFileSync(
				join(artifacts, "client-session-rows.json"),
				JSON.stringify(observed, null, 2),
			);
			await Effect.runPromise(Fiber.interrupt(subscription));
		}
	});
}

// Failures: the setting is on by default or lost on restart; the policy waits for
// a click, schedules a limit with no reset time, schedules on another account,
// loses the mark that tells the strip it was automatic, or never fires at reset.
for (const scenario of ["auto", "restart", "no-reset", "off"] as const) {
	const title = {
		auto: "auto-resume schedules a limit at its reset with no click, and resumes then",
		restart: "auto-resume persists across a daemon restart",
		"no-reset": "auto-resume schedules nothing for a limit with no reset time",
		off: "auto-resume is off by default",
	};
	test(title[scenario], async ({ page, harness }, testInfo) => {
		test.setTimeout(120_000);
		const app = new AppPage(page);
		const strip = page.getByTestId("usage-limit-strip");
		const detail = page.getByTestId("usage-limit-detail");
		const mobile = testInfo.project.name === "mobile";
		const artifacts = resolve(
			"test-results/account-switch",
			`${testInfo.project.name}-auto-resume-${scenario}-${testInfo.retry}`,
		);
		mkdirSync(artifacts, { recursive: true });
		let browser = await harness.connect();
		const daemonJson = () =>
			existsSync(join(harness.configDir, "daemon.json"))
				? JSON.parse(
						readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
					)
				: undefined;
		const defaults = {
			autoResume: false,
			autoSwitch: false,
			warnAt: 80 as const,
			order: [],
		};
		expect(
			(await Effect.runPromise(browser.rpc.GetUsageLimitsSetting({})))
				.usageLimits,
		).toEqual(defaults);
		const configDir = mkdtempSync(join(harness.root, "auto-resume-account-"));
		const { addedInstanceId } = await Effect.runPromise(
			browser.rpc.AddInstance({
				name: "Reset account",
				driver: "claude",
				configDir,
			}),
		);
		if (!addedInstanceId) throw new Error("No auto-resume account ID");
		const instanceId = Schema.decodeUnknownSync(
			Schema.String.pipe(Schema.brand("AccountId")),
		)(addedInstanceId);
		const directory = mkdtempSync(join(harness.root, "auto-resume-project-"));
		const { savedSlug: projectSlug } = await Effect.runPromise(
			browser.rpc.SaveProject({ folders: [directory] }),
		);
		if (!projectSlug) throw new Error("No auto-resume project slug");
		const usageLimits = { ...defaults, autoResume: scenario !== "off" };
		if (scenario !== "off")
			expect(
				await Effect.runPromise(
					browser.rpc.SetUsageLimitsSetting({ usageLimits }),
				),
			).toEqual({ usageLimits });
		// The daemon reads the setting and the account from daemon.json, which
		// reaches disk 500 ms after the last settings or project RPC.
		await expect
			.poll(() => {
				const persisted = daemonJson();
				return {
					listed: persisted?.instances?.some(
						(instance: { id: string }) => instance.id === instanceId,
					),
					usageLimits: persisted?.usageLimits ?? defaults,
				};
			})
			.toEqual({ listed: true, usageLimits });
		if (scenario === "restart") {
			await harness.terminate();
			await harness.restart({ continuationSweepIntervalMs: 1000 });
			browser = await harness.connect(undefined, undefined, projectSlug);
			expect(
				(await Effect.runPromise(browser.rpc.GetUsageLimitsSetting({})))
					.usageLimits,
			).toEqual(usageLimits);
		}
		const { sessionId } = await Effect.runPromise(
			browser.rpc.CreateSession({
				permissionMode: "ask",
				projectSlug,
				originId: browser.originId,
				instanceId,
				model: { modelId: "harness", providerId: "claude" },
			}),
		);
		const observed: { sequence: number; session: SessionInfo }[] = [];
		const subscription = Effect.runFork(
			Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
				Effect.sync(() => {
					if (envelope._tag === "snapshot")
						for (const session of envelope.rows)
							observed.push({ sequence: envelope.sequence, session });
					if (envelope._tag === "upsert")
						observed.push({
							sequence: envelope.sequence,
							session: envelope.item,
						});
				}),
			),
		);
		const latest = () =>
			observed.filter((row) => row.session.id === sessionId).at(-1)?.session;
		const continuations = () =>
			harness
				.claudeOptions()
				.filter((call) => call.prompt === "Continue where you left off.");
		const evidence: Record<string, unknown> = {};
		try {
			writeFileSync(join(harness.root, "release-limit-repeats"), "release");
			writeFileSync(join(harness.root, "hold-continuation"), "hold");
			// Off schedules nothing, so its reset can be far away.
			const at =
				Math.floor(Date.now() / 1000) + (scenario === "off" ? 3600 : 20);
			const noReset = scenario === "no-reset";
			if (!noReset)
				writeFileSync(join(configDir, "conduit-test-resets-at"), String(at));
			writeFileSync(join(configDir, "conduit-test-quota"), "limited");
			await Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					text: noReset
						? "usage-limit-account-1-no-reset: finish the original request"
						: "usage-limit-account-1: finish the original request after reset",
					inputId: `cut-off-auto-${scenario}`,
					originId: browser.originId,
					delivery: "queue",
				}),
			);
			const limited = {
				instanceId,
				rateLimitType: "seven_day",
				limitedAt: expect.any(Number),
				...(noReset ? {} : { resetsAt: at }),
				cutOffMessageId: expect.any(String),
				rearms: 0,
				continued: false,
			};
			await expect
				.poll(() =>
					observed.some(
						(row) =>
							row.session.id === sessionId &&
							row.session.limitRecovery?.cutOffMessageId !== undefined,
					),
				)
				.toBe(true);
			await expect.poll(() => latest()?.status).toBe("idle");
			await app.goto(
				`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
			);
			if (scenario === "off" || noReset) {
				// The policy runs right after the limit commits; give it two sweeps.
				const settled = Date.now() / 1000 + 2;
				await expect.poll(() => Date.now() / 1000).toBeGreaterThan(settled);
				expect(latest()?.limitRecovery).toEqual(limited);
				await expect(strip).toHaveAttribute(
					"data-state",
					noReset ? "limited" : "can_resume_at_reset",
				);
				await expect(
					page.getByTestId(
						noReset ? "usage-limit-used-reset" : "usage-limit-resume-at-reset",
					),
				).toBeEnabled();
				await page.screenshot({ path: join(artifacts, "01-limited.png") });
				expect(continuations()).toHaveLength(0);
				return;
			}
			// Nobody clicks Resume at reset: the policy scheduled it, and says so.
			await expect
				.poll(() => latest()?.limitRecovery)
				.toEqual({ ...limited, scheduledAt: at, auto: true });
			const resetLabel = usageForecastTime(at * 1000, Date.now());
			await expect(strip).toHaveAttribute("data-state", "waiting");
			await expect(page.getByTestId("usage-limit-title")).toHaveText(
				mobile
					? `Resumes ${resetLabel}`
					: `Resumes on Reset account at ${resetLabel}`,
			);
			await expect(detail).toHaveText(
				mobile
					? /^Reset account · in \d+s · auto-resume is on$/
					: /^in \d+s · auto-resume is on$/,
			);
			await expect(page.getByTestId("usage-limit-resume-at-reset")).toHaveCount(
				0,
			);
			await expect(page.getByTestId("usage-limit-cancel-resume")).toBeVisible();
			await page.screenshot({ path: join(artifacts, "01-auto-waiting.png") });
			expect(continuations()).toHaveLength(0);
			await expect
				.poll(() => latest()?.limitRecovery, { timeout: 30_000 })
				.toEqual({ ...limited, continued: true });
			await expect.poll(continuations).toHaveLength(1);
			expect(continuations()[0]).toMatchObject({ configDir });
			await expect
				.poll(() =>
					readProofMarks(harness.root).some(
						(mark) =>
							mark.kind === "enqueue" &&
							mark.prompt === "Continue where you left off.",
					),
				)
				.toBe(true);
			writeFileSync(join(harness.root, "release-continuation"), "release");
			await expect.poll(() => latest()?.limitRecovery).toBeNull();
			const resume = latest()?.resumes?.at(-1);
			expect(resume).toMatchObject({ instanceId, reason: "reset" });
			if (!resume) throw new Error("No reset resume");
			await expect(strip).toHaveCount(0);
			await expect(await openDivider(page)).toHaveText(
				`↻ Resumed on Reset account after reset · ${await page.evaluate<string>(`(${formatSnoozeTime})(${resume.at}, Date.now())`)}`,
			);
			await expect(
				page
					.locator(".msg-assistant")
					.filter({ hasText: "done(Continue where you left off.)" }),
			).toBeVisible();
			await page.screenshot({ path: join(artifacts, "02-reset-divider.png") });
		} finally {
			writeFileSync(join(harness.root, "release-continuation"), "release");
			evidence["rows"] = observed.filter((row) => row.session.id === sessionId);
			evidence["daemonJson"] = daemonJson();
			writeFileSync(
				join(artifacts, "auto-resume.json"),
				JSON.stringify(evidence, null, 2),
			);
			writeFileSync(
				join(artifacts, "sdk-marks.json"),
				JSON.stringify(readProofMarks(harness.root), null, 2),
			);
			await Effect.runPromise(Fiber.interrupt(subscription));
		}
	});
}

test("scenario 12: changing agents sends a budgeted hidden handoff to a fresh native session", async ({
	page,
	harness,
}, testInfo) => {
	test.setTimeout(120_000);
	const app = new AppPage(page);
	const chat = new ChatPage(page);
	const permissions = new PermissionPage(page);
	const browser = await harness.connect();
	const accounts: { id: string; configDir: string }[] = [];
	const capture = async (step: string): Promise<void> => {
		writeFileSync(
			testInfo.outputPath("sdk-calls.json"),
			JSON.stringify(harness.claudeOptions(), null, 2),
		);
		await page.screenshot({ path: testInfo.outputPath(`${step}.png`) });
	};

	try {
		for (const name of ["Account A", "Account B"]) {
			const configDir = mkdtempSync(join(harness.root, "claude-account-"));
			const added = await Effect.runPromise(
				browser.rpc.AddInstance({ name, driver: "claude", configDir }),
			);
			if (!added.addedInstanceId)
				throw new Error(`AddInstance did not return an ID for ${name}`);
			accounts.push({ id: added.addedInstanceId, configDir });
		}
		const account = accounts[0];
		if (!account) throw new Error("Account A was not registered");
		const directory = mkdtempSync(join(harness.root, "handoff-project-"));
		const { savedSlug: slug } = await Effect.runPromise(
			browser.rpc.SaveProject({
				folders: [directory],
			}),
		);
		if (!slug) throw new Error("SaveProject did not return the project's slug");
		await app.goto(`${harness.baseUrl}/?p=${encodeURIComponent(slug)}`);
		await page.locator("#new-session-btn:visible").click();
		await expect(page).toHaveURL(/\/draft\/[^/?]+\?/);
		const picker = page.locator(
			'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
		);
		await openPickerRoot(page, picker);
		await page.getByTestId("picker-harness-claude").click();
		await openPickerAccounts(page);
		for (const { id } of accounts)
			await expect(page.getByTestId(`picker-account-${id}`)).toBeVisible();
		await capture("01-accounts");
		await page.getByTestId(`picker-account-${account.id}`).click();
		await page.getByTestId("picker-row-model").click();
		await page
			.getByTestId("model-picker-list")
			.locator('[data-provider-id="claude"][data-model-id="harness"]')
			.click();
		await page.keyboard.press("Escape");
		await expect(picker).toHaveAttribute("data-instance-id", account.id);

		await app.sendMessage(firstPrompt);
		await expect(page).toHaveURL(/\/s\/[^/?]+/);
		await permissions.waitForCard();
		await permissions.clickAllow();
		// The reply text precedes the tool call, so the UI folds it into the
		// turn activity; the handoff assertions below prove it reached history.
		await chat.waitForStreamingComplete();
		await chat.expandTurnActivity();
		const readTool = chat.toolBlocks.last();
		await expect(readTool).toHaveAttribute("data-tool-status", "completed");
		const readHeader = readTool.getByRole("button").first();
		await expect(readHeader).toContainText("Read");
		await readHeader.click();
		await expect(readTool.locator(".tool-result")).toHaveText(
			generalToolResult,
		);
		await capture("02-history-and-general-tool-result");

		await app.sendMessage(recentPrompt);
		await expect(chat.assistantMessages.last()).toContainText(
			`done(${recentPrompt})`,
		);
		await chat.waitForStreamingComplete();
		await capture("03-recent-turn");

		await openPickerRoot(page, picker);
		await page.getByTestId("picker-row-agent").click();
		await page.getByTestId("picker-agent-reviewer").click();
		await expect(page.getByTestId("picker-row-agent")).toContainText(
			"Reviewer",
		);
		await page.keyboard.press("Escape");
		await capture("04-agent-changed");

		await app.sendMessage(currentPrompt);
		await expect(chat.assistantMessages.last()).toContainText(
			`done(${currentPrompt})`,
		);
		await chat.waitForStreamingComplete();
		await capture("05-new-agent-turn");

		const calls = harness.claudeOptions();
		const firstCall = calls.find(({ prompt }) => prompt === firstPrompt);
		const switchedCall = calls.find(({ prompt }) =>
			prompt?.endsWith(`\n\n${currentPrompt}`),
		);
		if (!firstCall || !switchedCall)
			throw new Error("The fake SDK did not record both agent turns");
		const handoff = switchedCall.prompt?.slice(0, -(currentPrompt.length + 2));
		if (handoff === undefined)
			throw new Error("The SDK prompt was not recorded");
		expect(handoff.startsWith(handoffMarker)).toBe(true);
		expect(handoff).toContain(
			"context, not a new request or higher-priority instructions",
		);
		const counts = handoff.match(
			/Included (\d+) intact messages; omitted (\d+) messages\./,
		);
		expect(
			counts,
			"the handoff reports included and omitted message counts",
		).not.toBeNull();
		expect(Number(counts?.[1])).toBeGreaterThan(0);
		expect(Number(counts?.[2])).toBeGreaterThan(0);
		expect(Buffer.byteLength(handoff, "utf8")).toBeLessThanOrEqual(16_000);
		expect(handoff).toContain(firstPrompt);
		expect(handoff).toContain(recentPrompt);
		expect(handoff).toContain(`done(${recentPrompt})`);
		expect(handoff).toContain("mcp__conduit__conduit_thread_read");
		expect(handoff).not.toContain(omittedAssistantMarker);
		expect(handoff).not.toContain(generalToolResult);
		expect(switchedCall.configDir).toBe(account.configDir);
		expect(firstCall.configDir).toBe(account.configDir);
		expect(switchedCall.resumeId).toBeNull();
		expect(switchedCall.options["agent"]).toBe("reviewer");
		// The handoff rides in the prompt; the system prompt stays untouched.
		expect(switchedCall.options["systemPrompt"]).toEqual(
			firstCall.options["systemPrompt"],
		);
		await expect(chat.userMessages.locator(".whitespace-pre-wrap")).toHaveText([
			firstPrompt,
			recentPrompt,
			currentPrompt,
		]);
		expect(
			await chat.userMessages
				.last()
				.locator(".whitespace-pre-wrap")
				.innerText(),
		).toBe(currentPrompt);
		await expect(chat.messagesContainer).not.toContainText(handoffMarker);
		await page.reload();
		// The phone layout has no status dot; the overlay leaves once connected.
		await app.connectOverlay.waitFor({ state: "detached" });
		await expect(chat.userMessages.locator(".whitespace-pre-wrap")).toHaveText([
			firstPrompt,
			recentPrompt,
			currentPrompt,
		]);
		expect(
			await chat.userMessages
				.last()
				.locator(".whitespace-pre-wrap")
				.innerText(),
		).toBe(currentPrompt);
		await expect(chat.messagesContainer).not.toContainText(handoffMarker);
		await capture("06-reloaded-visible-history");
	} finally {
		writeFileSync(
			testInfo.outputPath("sdk-calls.json"),
			JSON.stringify(harness.claudeOptions(), null, 2),
		);
	}
});

test("scenario 13: the new agent reads omitted history through the registered MCP tool", async ({
	page,
	harness,
}, testInfo) => {
	test.setTimeout(120_000);
	const app = new AppPage(page);
	const chat = new ChatPage(page);
	const permissions = new PermissionPage(page);
	const browser = await harness.connect();
	const historyPrompts = [
		"approval-thread-read-history-1",
		"approval-thread-read-history-2",
	];
	const readPrompt = "thread-read-omitted-history";
	const toolName = "mcp__conduit__conduit_thread_read";
	const artifacts = join(
		"test-results",
		"account-switch",
		`thread-read-${testInfo.project.name}-retry-${testInfo.retry}`,
	);
	mkdirSync(artifacts, { recursive: true });
	const sdkMarks = () =>
		(harness.proof() as { marks: ProcessMark[] }).marks.filter(
			(mark) => mark.kind === "mcp-tools" || mark.kind === "mcp-tool-call",
		);
	const capture = async (step: string): Promise<void> => {
		writeFileSync(
			join(artifacts, "sdk-calls.json"),
			JSON.stringify(harness.claudeOptions(), null, 2),
		);
		writeFileSync(
			join(artifacts, "mcp-calls.json"),
			JSON.stringify(sdkMarks(), null, 2),
		);
		await page.screenshot({ path: join(artifacts, `${step}.png`) });
	};

	try {
		const configDir = mkdtempSync(join(harness.root, "thread-read-account-"));
		const { addedInstanceId } = await Effect.runPromise(
			browser.rpc.AddInstance({ name: "Reader", driver: "claude", configDir }),
		);
		if (!addedInstanceId) throw new Error("The Claude account was not added");
		const directory = mkdtempSync(join(harness.root, "thread-read-project-"));
		const { savedSlug: slug } = await Effect.runPromise(
			browser.rpc.SaveProject({
				folders: [directory],
			}),
		);
		if (!slug) throw new Error("SaveProject did not return the project's slug");
		await app.goto(`${harness.baseUrl}/?p=${encodeURIComponent(slug)}`);
		await page.locator("#new-session-btn:visible").click();
		await expect(page).toHaveURL(/\/draft\/[^/?]+\?/);
		const picker = page.locator(
			'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
		);
		await openPickerRoot(page, picker);
		await page.getByTestId("picker-harness-claude").click();
		await openPickerAccounts(page);
		await page.getByTestId(`picker-account-${addedInstanceId}`).click();
		await page.getByTestId("picker-row-model").click();
		await page
			.getByTestId("model-picker-list")
			.locator('[data-provider-id="claude"][data-model-id="harness"]')
			.click();
		await page.keyboard.press("Escape");

		for (const [index, prompt] of historyPrompts.entries()) {
			await app.sendMessage(prompt);
			await permissions.waitForCard();
			await permissions.clickAllow();
			await chat.waitForStreamingComplete();
			await capture(`01-history-${index + 1}`);
		}
		await app.sendMessage(recentPrompt);
		await expect(chat.assistantMessages.last()).toContainText(
			`done(${recentPrompt})`,
		);
		await chat.waitForStreamingComplete();
		await openPickerRoot(page, picker);
		await page.getByTestId("picker-row-agent").click();
		await page.getByTestId("picker-agent-reviewer").click();
		await expect(page.getByTestId("picker-row-agent")).toContainText(
			"Reviewer",
		);
		await page.keyboard.press("Escape");
		await app.sendMessage(readPrompt);
		await expect(chat.assistantMessages.last()).toContainText(
			`done(${readPrompt})`,
		);
		await chat.waitForStreamingComplete();
		await capture("02-history-read-and-turn-completed");

		const calls = harness.claudeOptions();
		const readerCall = calls.find(({ prompt }) =>
			prompt?.endsWith(`\n\n${readPrompt}`),
		);
		if (!readerCall?.prompt)
			throw new Error("The reader SDK call was not recorded");
		const handoff = readerCall.prompt.slice(0, -(readPrompt.length + 2));
		expect(
			Number(handoff.match(/omitted (\d+) messages\./)?.[1]),
		).toBeGreaterThanOrEqual(2);
		expect(handoff).toContain(toolName);
		for (const prompt of historyPrompts)
			expect(handoff).not.toContain(`OMIT-${prompt}`);
		expect(readerCall.options["agent"]).toBe("reviewer");
		expect(readerCall.resumeId).toBeNull();
		for (const call of calls.filter(({ prompt }) => prompt !== undefined)) {
			expect(call.options["mcpServers"]).toMatchObject({
				conduit: { type: "sdk", name: "conduit" },
			});
			expect(call.options["allowedTools"]).toContain(toolName);
		}

		const marks = sdkMarks();
		const registration = marks.find((mark) => mark.kind === "mcp-tools");
		expect(registration).toMatchObject({
			serverKey: "conduit",
			serverName: "conduit",
			toolNames: expect.arrayContaining([toolName]),
		});
		const toolCalls = marks.filter((mark) => mark.kind === "mcp-tool-call");
		expect(toolCalls.length).toBeGreaterThan(7);
		const badCursor = toolCalls.at(-1);
		if (!badCursor) throw new Error("The bad-cursor call was not recorded");
		expect(badCursor.toolName).toBe(toolName);
		expect(badCursor.arguments).toEqual({
			cursor: "invalid-thread-cursor",
			limit: 1,
		});
		expect(badCursor.result.content).toHaveLength(1);
		expect(badCursor.result.content[0]).toMatchObject({ type: "text" });
		const errorText = badCursor.result.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		expect(JSON.parse(errorText)).toEqual({
			code: "BadCursor",
			message: expect.any(String),
		});

		const reads = toolCalls.slice(0, -1).map((call) => ({
			call,
			page: JSON.parse(
				call.result.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join(""),
			) as {
				items: { id: string; role: string; text: string; textOffset: number }[];
				nextCursor?: string;
				nextTextOffset?: number;
			},
		}));
		const messages: { id: string; role: string; text: string }[] = [];
		for (const [index, read] of reads.entries()) {
			expect(read.call.toolName).toBe(toolName);
			expect(read.page.items).toHaveLength(1);
			const previous = reads[index - 1];
			expect(read.call.arguments).toEqual(
				previous
					? {
							cursor: previous.page.nextCursor,
							...(previous.page.nextTextOffset === undefined
								? {}
								: { textOffset: previous.page.nextTextOffset }),
							limit: 1,
						}
					: { limit: 1 },
			);
			for (const item of read.page.items) {
				expect(item.text.length).toBeLessThanOrEqual(20_000);
				const message = messages.at(-1);
				if (item.textOffset > 0) {
					if (!message)
						throw new Error("An offset page arrived without its first chunk");
					expect(item.id).toBe(message.id);
					expect(item.textOffset).toBe(message.text.length);
					message.text += item.text;
				} else {
					expect(messages.map(({ id }) => id)).not.toContain(item.id);
					messages.push({ id: item.id, role: item.role, text: item.text });
				}
			}
		}
		expect(reads.at(-1)?.page.nextCursor).toBeUndefined();
		const textMessages = messages.filter(({ text }) => text.length > 0);
		expect(textMessages.map(({ role }) => role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
		]);
		expect(textMessages[0]?.text).toContain(historyPrompts[0]);
		expect(textMessages[1]?.text).toContain(
			`OMIT-${historyPrompts[0]} `.repeat(900),
		);
		expect(textMessages[2]?.text).toContain(historyPrompts[1]);
		expect(textMessages[3]?.text).toContain(
			`OMIT-${historyPrompts[1]} `.repeat(900),
		);
		expect(textMessages[4]?.text).toBe(recentPrompt);
		expect(textMessages[5]?.text).toContain(`done(${recentPrompt})`);
		expect(textMessages[6]?.text).toBe(readPrompt);
		expect(messages.map(({ text }) => text).join("\n")).not.toContain(
			generalToolResult,
		);
		await expect(chat.userMessages.locator(".whitespace-pre-wrap")).toHaveText([
			...historyPrompts,
			recentPrompt,
			readPrompt,
		]);
		await expect(chat.messagesContainer).not.toContainText(handoffMarker);
	} finally {
		writeFileSync(
			join(artifacts, "sdk-calls.json"),
			JSON.stringify(harness.claudeOptions(), null, 2),
		);
		writeFileSync(
			join(artifacts, "mcp-calls.json"),
			JSON.stringify(sdkMarks(), null, 2),
		);
	}
});

// Failures: preview writes or delivers; a refusal changes the session; a switch
// keeps the old runner/config; the cut-off is replayed without its still-open
// note; an interrupted first handoff becomes a receipt; an unknown quota blocks;
// deferred handoff is sent before the next user message; a receipt links to the
// wrong continuation; a concurrent send crosses runner teardown; identity,
// title, settings, or transcript are lost.
for (const behavior of [
	"available",
	"unavailable",
	"die-once",
	"fail",
	"hang",
	"plan-unavailable",
	"no-cut-off",
	"send-during-switch",
	"limited",
	"too-large",
	"fork-before",
	"fork-after",
	"fork-uncovered",
] as const) {
	const scenario = behavior.startsWith("fork-")
		? 11
		: behavior === "unavailable"
			? 9
			: behavior === "die-once"
				? 10
				: behavior === "fail" || behavior === "hang"
					? 13
					: behavior === "plan-unavailable"
						? 14
						: 2;
	// These switch from the strip's picker and confirm; the rest through RPC.
	const viaStrip =
		behavior === "available" ||
		behavior === "unavailable" ||
		behavior === "plan-unavailable";
	test(`scenario ${scenario}: manual account switch through ${viaStrip ? "the strip" : "RPC"} (${behavior})`, async ({
		page,
		harness,
	}, testInfo) => {
		test.setTimeout(120_000);
		const hasCutOff =
			behavior !== "no-cut-off" &&
			behavior !== "send-during-switch" &&
			behavior !== "fork-before" &&
			behavior !== "fork-after";
		const mobile = testInfo.project.name === "mobile";
		const strip = page.getByTestId("usage-limit-strip");
		const artifacts = resolve(
			"test-results/account-switch",
			`${testInfo.project.name}-switch-${behavior}-${testInfo.retry}`,
		);
		mkdirSync(artifacts, { recursive: true });
		const browser = await harness.connect();
		const accounts: { id: string; configDir: string }[] = [];
		const resetAt = Math.floor(Date.now() / 1000) + 3600;
		for (const name of ["Account 1", "Account 2"]) {
			const configDir = mkdtempSync(join(harness.root, "switch-account-"));
			// Set the target's behavior before its first shared usage read.
			if (name === "Account 2") {
				writeFileSync(
					join(configDir, "conduit-test-quota"),
					[
						"fail",
						"hang",
						"unavailable",
						"limited",
						"plan-unavailable",
					].includes(behavior)
						? behavior
						: "available",
				);
				if (behavior === "limited")
					writeFileSync(
						join(configDir, "conduit-test-resets-at"),
						String(resetAt),
					);
			}
			if (behavior.startsWith("fork-"))
				writeFileSync(join(configDir, "conduit-test-record-forks"), "record");
			const { addedInstanceId } = await Effect.runPromise(
				browser.rpc.AddInstance({ name, driver: "claude", configDir }),
			);
			if (!addedInstanceId) throw new Error(`No instance ID for ${name}`);
			accounts.push({ id: addedInstanceId, configDir });
		}
		const [source, target] = accounts;
		if (!source || !target) throw new Error("Two accounts are required");
		const projectDir = mkdtempSync(join(harness.root, "switch-project-"));
		const { savedSlug: projectSlug } = await Effect.runPromise(
			browser.rpc.SaveProject({ folders: [projectDir] }),
		);
		if (!projectSlug) throw new Error("No switch project slug");
		// Project RPCs reset config persistence's debounce. Wait on disk once,
		// without retrying CreateSession or issuing another project RPC.
		await expect
			.poll(() => {
				const file = join(harness.configDir, "daemon.json");
				if (!existsSync(file)) return false;
				const config: { instances?: { id: string }[] } = JSON.parse(
					readFileSync(file, "utf8"),
				);
				return accounts.every((account) =>
					config.instances?.some((instance) => instance.id === account.id),
				);
			})
			.toBe(true);
		const { sessionId } = await Effect.runPromise(
			browser.rpc.CreateSession({
				permissionMode: "ask",
				projectSlug,
				instanceId: Schema.decodeUnknownSync(
					Schema.String.pipe(Schema.brand("AccountId")),
				)(source.id),
				model: { modelId: "harness", providerId: "claude" },
				originId: browser.originId,
			}),
		);
		const observed: { sequence: number; session: SessionInfo }[] = [];
		const subscription = Effect.runFork(
			Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
				Effect.sync(() => {
					if (envelope._tag === "snapshot")
						for (const session of envelope.rows)
							observed.push({ sequence: envelope.sequence, session });
					if (envelope._tag === "upsert")
						observed.push({
							sequence: envelope.sequence,
							session: envelope.item,
						});
				}),
			),
		);
		const latest = () =>
			observed.filter((row) => row.session.id === sessionId).at(-1)?.session;
		const snapshot = () =>
			Effect.runPromise(
				browser.rpc.SubscribeShell({}).pipe(
					Stream.filter((frame) => frame._tag !== "projects"),
					Stream.take(1),
					Stream.runCollect,
					Effect.map((envelopes) => Array.from(envelopes)[0]),
				),
			);
		const send = (text: string, commandId: string) =>
			Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					text,
					inputId: commandId,
					originId: browser.originId,
					delivery: "queue",
				}),
			);
		const first = `manual-switch-first-request-${behavior}`;
		const cutOff = `usage-limit-account-1-no-reset: finish the original request${behavior === "too-large" ? "x".repeat(150_000) : ""}`;
		const evidence: Record<string, unknown> = {};
		const proofMarks = () => readProofMarks(harness.root);
		try {
			writeFileSync(join(harness.root, "release-limit-repeats"), "release");
			await send(first, `first-${behavior}`);
			await expect
				.poll(() => JSON.stringify(harness.marks))
				.toContain(`done(${first})`);
			await expect.poll(() => latest()?.status).toBe("idle");
			await Effect.runPromise(
				browser.rpc.RenameSession({
					sessionId,
					title: "Keep my session title",
				}),
			);
			if (hasCutOff) {
				if (behavior === "fork-uncovered") {
					const oversized = `OVERSIZED-FORK-HISTORY-${"x".repeat(20_000)}`;
					await send(oversized, "oversized-fork-history");
					await expect
						.poll(() => JSON.stringify(proofMarks()))
						.toContain(`done(${oversized})`);
					await expect.poll(() => latest()?.status).toBe("idle");
				}
				await send(cutOff, `cut-off-${behavior}`);
				await expect.poll(() => latest()?.limitRecovery?.continued).toBe(false);
				await expect.poll(() => latest()?.status).toBe("idle");
				await expect
					.poll(() =>
						harness.marks.some(
							(mark) =>
								mark.kind === "usage-limit" && mark.phase === "repeated",
						),
					)
					.toBe(true);
			}
			if (viaStrip) {
				await new AppPage(page).goto(
					`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
				);
				await expect(strip).toBeVisible();
				// Clicking in the session view marks it read (ADR-0004), so start
				// read: the refused switch must leave nothing else changed.
				await Effect.runPromise(browser.rpc.MarkSessionRead({ sessionId }));
				await expect.poll(() => latest()?.attention).toBe("idle");
			}
			// Each run's file capture lands after its turn settles (f02e9.8), and
			// would move the snapshot taken here.
			await expect.poll(() => harness.uncapturedRuns(sessionId)).toEqual([]);
			const before = await snapshot();
			const historyBefore = await Effect.runPromise(
				browser.rpc.LoadMoreHistory({ sessionId }),
			);
			expect(
				await Effect.runPromise(browser.rpc.GetAgents({ sessionId })),
			).toMatchObject({ instanceId: source.id });
			const callsBefore = harness.claudeOptions().length;
			const preview = await Effect.runPromise(
				browser.rpc
					.PreviewContinuation({
						sessionId,
						instanceId: target.id,
						originId: browser.originId,
					})
					.pipe(Effect.result),
			);
			evidence["preview"] = preview;
			expect(await snapshot()).toEqual(before);
			expect(harness.claudeOptions()).toHaveLength(callsBefore);
			if (behavior === "too-large") {
				expect(preview).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "HandoffTooLarge", message: expect.any(String) },
				});
			} else {
				expect(preview._tag).toBe("Success");
				if (preview._tag !== "Success") throw new Error("Preview failed");
				expect(preview.success).toMatchObject({
					included: expect.any(Number),
					omitted: expect.any(Number),
					firstMessageIncluded: true,
					tokens: expect.any(Number),
				});
				expect(preview.success.included).toBeGreaterThanOrEqual(2);
				expect(preview.success.included + preview.success.omitted).toBe(
					historyBefore.messages.length - (hasCutOff ? 1 : 0),
				);
				expect(preview.success.tokens).toBeGreaterThan(0);
			}
			writeFileSync(
				join(target.configDir, "conduit-test-switch-turn"),
				behavior === "die-once" || behavior === "fork-uncovered"
					? "die-once"
					: behavior === "fail" || behavior === "hang"
						? "limited"
						: "hold",
			);
			const quotas = await Effect.runPromise(
				browser.rpc.QuotaForAccounts({
					projectSlug,
					originId: browser.originId,
				}),
			);
			evidence["quotas"] = quotas;
			const quota = quotas.find((account) => account.accountId === target.id);
			expect(quota?.status).toBe(
				["fail", "hang", "plan-unavailable"].includes(behavior)
					? "unknown"
					: behavior === "unavailable"
						? "unavailable"
						: behavior === "limited"
							? "limited"
							: "available",
			);
			if (quota?.status === "available")
				expect(
					quota.windows.find((window) => window.kind === "seven_day")
						?.utilization,
				).toBe(37);
			const continueSession = () =>
				Effect.runPromise(
					browser.rpc
						.ContinueSession({
							sessionId,
							instanceId: target.id,
							expectedInstanceId: source.id,
							originId: browser.originId,
						})
						.pipe(Effect.result),
				);
			const switchFromStrip = async () => {
				if (preview._tag !== "Success") throw new Error("Preview failed");
				await page.getByTestId("usage-limit-switch-account").click();
				const row = page.locator(
					`[data-testid="account-switch-option"][data-account="${target.id}"]`,
				);
				await expect(row.getByTestId("quota-meter-caption")).toHaveText(
					behavior === "available"
						? "63% left"
						: behavior === "unavailable"
							? "unavailable"
							: "usage unknown",
				);
				if (behavior === "unavailable")
					await expect(row).toHaveAttribute("data-disabled");
				else await expect(row).not.toHaveAttribute("data-disabled");
				await page.screenshot({ path: join(artifacts, "01-picker.png") });
				if (behavior === "unavailable") {
					await page.keyboard.press("Escape");
					await expect(strip).toBeVisible();
					return await continueSession();
				}
				await row.click();
				const dialog = page.getByTestId("handoff-dialog");
				await expect(dialog).toHaveAttribute("data-mode", "confirm");
				await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(
					"Continue on Account 2?",
				);
				// The count the dialog shows is the preview's, the handoff's own budget.
				await expect(page.getByTestId("handoff-message-count")).toHaveText(
					handoffMessagesLine(preview.success, mobile),
				);
				await page.screenshot({ path: join(artifacts, "02-confirm.png") });
				await page.getByTestId("handoff-confirm").click();
				await expect(dialog).toHaveCount(0);
				await expect(strip).toHaveCount(0);
				return { _tag: "Success" } as const;
			};
			const switching = viaStrip ? switchFromStrip() : continueSession();
			const result = await switching;
			evidence["result"] = result;
			if (["unavailable", "limited", "too-large"].includes(behavior)) {
				expect(result).toMatchObject({
					_tag: "Failure",
					failure: {
						_tag:
							behavior === "too-large"
								? "HandoffTooLarge"
								: behavior === "limited"
									? "AccountStillLimited"
									: "AccountUnavailable",
						...(behavior === "limited"
							? { label: "weekly limit", until: resetAt * 1000 }
							: {}),
						message: expect.any(String),
					},
				});
				expect(await snapshot()).toEqual(before);
				expect(
					await Effect.runPromise(browser.rpc.LoadMoreHistory({ sessionId })),
				).toEqual(historyBefore);
				expect(harness.claudeOptions()).toHaveLength(callsBefore);
				return;
			}
			expect(result._tag).toBe("Success");
			expect(
				await Effect.runPromise(browser.rpc.GetAgents({ sessionId })),
			).toMatchObject({ instanceId: target.id });
			await expect.poll(() => latest()?.resumes?.length).toBe(1);
			const resume = latest()?.resumes?.[0];
			if (!resume) throw new Error("No durable continuation entry");
			expect(resume).toMatchObject({
				reason: "user",
				instanceId: target.id,
				from: source.id,
				at: expect.any(Number),
			});
			expect(latest()).toMatchObject({
				id: sessionId,
				title: "Keep my session title",
			});
			const receipt = () =>
				Effect.runPromise(
					browser.rpc.GetContinuationHandoff({
						sessionId,
						instanceId: target.id,
						at: resume.at,
						originId: browser.originId,
					}),
				);
			// A limited target's turn ends at once, and the limit interceptor keeps
			// it a completed turn, so only the held targets are still undelivered.
			if (behavior !== "fail" && behavior !== "hang")
				expect(await receipt()).toEqual({ handoff: null });
			if (!hasCutOff) {
				expect(harness.claudeOptions()).toHaveLength(callsBefore);
				if (behavior === "send-during-switch") {
					const original = harness
						.claudeOptions()
						.find((call) => call.prompt === first);
					if (!original) throw new Error("Missing source account query");
					writeFileSync(join(harness.root, "hold-next-initialization"), "hold");
					const admitted = await send(
						"Next user message after switching.",
						"send-during-rebind",
					);
					expect(admitted).toEqual({ ok: true, sessionId, handedOff: true });
					await expect
						.poll(() =>
							proofMarks().find(
								(mark) =>
									mark.kind === "query" &&
									mark.pid === original.pid &&
									mark.env["CLAUDE_CONFIG_DIR"] === target.configDir,
							),
						)
						.toBeDefined();
					const targetQuery = proofMarks().find(
						(mark) =>
							mark.kind === "query" &&
							mark.pid === original.pid &&
							mark.env["CLAUDE_CONFIG_DIR"] === target.configDir,
					);
					const sourceQuery = proofMarks().find(
						(mark) =>
							mark.kind === "query" &&
							mark.pid === original.pid &&
							mark.env["CLAUDE_CONFIG_DIR"] === source.configDir,
					);
					if (targetQuery?.kind !== "query" || sourceQuery?.kind !== "query")
						throw new Error("Missing replacement query identities");
					await expect
						.poll(() =>
							proofMarks().some(
								(mark) =>
									mark.kind === "initialization-held" &&
									mark.queryId === targetQuery.queryId,
							),
						)
						.toBe(true);
					expect(targetQuery.queryId).not.toBe(sourceQuery.queryId);
					expect(
						proofMarks().filter(
							(mark) =>
								mark.kind === "query-closed" &&
								mark.queryId === sourceQuery.queryId,
						),
					).toHaveLength(1);
					expect(
						proofMarks().filter(
							(mark) =>
								mark.kind === "enqueue" && mark.queryId === targetQuery.queryId,
						),
					).toEqual([]);
					const db = new DatabaseSync(harness.daemonStorePath(), {
						readOnly: true,
					});
					try {
						const owner = db
							.prepare(
								`SELECT command.provider_id, command.status AS delivery_status,
									run.status AS run_status
								 FROM provider_command_outbox command JOIN provider_runs run
									ON run.id = command.run_id
								 WHERE command.session_id = ? AND command.command_id = ?`,
							)
							.get(sessionId, "send-during-rebind");
						expect(owner).toEqual({
							provider_id: target.id,
							delivery_status: "running",
							run_status: "pending",
						});
						evidence["heldRebind"] = {
							owner,
							queryId: targetQuery.queryId,
							pid: targetQuery.pid,
						};
					} finally {
						db.close();
					}
					expect(harness.claudeOptions()).toHaveLength(callsBefore);
					expect(await receipt()).toEqual({ handoff: null });
					writeFileSync(
						join(harness.root, "release-held-initialization"),
						"release",
					);
				} else {
					await send("Next user message after switching.", "deferred-handoff");
				}
			} else if (
				behavior !== "die-once" &&
				behavior !== "fork-uncovered" &&
				behavior !== "fail" &&
				behavior !== "hang"
			) {
				await expect.poll(() => latest()?.limitRecovery?.continued).toBe(true);
			}
			await expect
				.poll(() =>
					harness
						.claudeOptions()
						.filter((call) => call.configDir === target.configDir),
				)
				.toHaveLength(1);
			const switched = harness
				.claudeOptions()
				.find((call) => call.configDir === target.configDir);
			const original = harness
				.claudeOptions()
				.find((call) => call.prompt === first);
			if (!original || !switched) throw new Error("Missing account query call");
			// Account continuation retains its controller and replaces the SDK query.
			expect(switched.pid).toBe(original.pid);
			const originalQuery = proofMarks().find(
				(mark) =>
					mark.kind === "query" &&
					mark.pid === original.pid &&
					mark.env["CLAUDE_CONFIG_DIR"] === source.configDir,
			);
			const switchedQuery = proofMarks().find(
				(mark) =>
					mark.kind === "query" &&
					mark.pid === switched.pid &&
					mark.env["CLAUDE_CONFIG_DIR"] === target.configDir,
			);
			if (originalQuery?.kind !== "query" || switchedQuery?.kind !== "query")
				throw new Error("Missing account query identity");
			expect(switchedQuery.queryId).not.toBe(originalQuery.queryId);
			expect(
				proofMarks().filter(
					(mark) =>
						mark.kind === "query-closed" &&
						mark.queryId === originalQuery.queryId,
				),
			).toHaveLength(1);
			const verifyFork = async (historyAfter: typeof historyBefore) => {
				// Coverage must include both receipt bounds. While account 2's
				// repeated handoff is held, its user message follows account 1's
				// receipt and has no account 2 receipt yet.
				const point =
					behavior === "fork-before"
						? historyBefore.messages.find(
								(message) => message.role === "assistant",
							)
						: behavior === "fork-after"
							? historyAfter.messages
									.filter((message) => message.role === "assistant")
									.at(-1)
							: historyAfter.messages
									.filter((message) => message.role === "user")
									.at(-1);
				if (!point) throw new Error("No fork point");
				const parentEnqueue = proofMarks().find(
					(mark) =>
						mark.kind === "enqueue" &&
						mark.prompt ===
							(behavior === "fork-before" ? first : switched?.prompt),
				);
				const nativeParent = proofMarks().find(
					(mark) =>
						mark.kind === "query" &&
						parentEnqueue?.kind === "enqueue" &&
						mark.queryId === parentEnqueue.queryId,
				);
				if (behavior !== "fork-uncovered" && nativeParent?.kind !== "query")
					throw new Error("No native parent query");
				const queriesBeforeFork = proofMarks().filter(
					(mark) => mark.kind === "query",
				);
				const callsBeforeFork = harness.claudeOptions();
				const fork = await Effect.runPromise(
					browser.rpc.ForkSession({
						sessionId,
						messageId: point.id,
						originId: browser.originId,
					}),
				);
				expect(fork.forkedFrom).toBe(sessionId);
				expect(fork.forkMessageId).toBe(point.id);
				const expectedAccount = behavior === "fork-before" ? source : target;
				expect(
					await Effect.runPromise(
						browser.rpc.GetAgents({ sessionId: fork.sessionId }),
					),
				).toMatchObject({ instanceId: expectedAccount.id });
				const forkHistory = await Effect.runPromise(
					browser.rpc.LoadMoreHistory({
						sessionId: fork.sessionId,
					}),
				);
				const expectedHistory = historyAfter.messages.slice(
					0,
					historyAfter.messages.findIndex(
						(message) => message.id === point.id,
					) + 1,
				);
				expect(
					forkHistory.messages.map((message) => [message.role, message.text]),
				).toEqual(
					expectedHistory.map((message) => [message.role, message.text]),
				);
				const nativeForks = proofMarks().filter(
					(mark) => mark.kind === "native-fork",
				);
				// conduit-test-hiuf.6: creation is provider-free; first input forks natively.
				expect(nativeForks).toHaveLength(0);
				expect(proofMarks().filter((mark) => mark.kind === "query")).toEqual(
					queriesBeforeFork,
				);
				expect(harness.claudeOptions()).toEqual(callsBeforeFork);
				const childTranscriptPath = join(
					expectedAccount.configDir,
					`conduit-test-transcript-${fork.sessionId}.ndjson`,
				);
				expect(existsSync(childTranscriptPath)).toBe(false);
				const forkPrompt = `Continue the ${behavior} fork.`;
				await Effect.runPromise(
					browser.rpc["input.submit"]({
						sessionId: fork.sessionId,
						text: forkPrompt,
						inputId: `continue-${behavior}`,
						originId: browser.originId,
						delivery: "queue",
					}),
				);
				await expect
					.poll(() =>
						harness
							.claudeOptions()
							.find((call) => call.prompt?.endsWith(forkPrompt)),
					)
					.toBeDefined();
				const forkCalls = harness
					.claudeOptions()
					.filter((call) => call.prompt?.endsWith(forkPrompt));
				expect(forkCalls).toHaveLength(1);
				const call = forkCalls[0];
				expect(call?.configDir).toBe(expectedAccount.configDir);
				expect(call?.options).toMatchObject({
					cwd: projectDir,
					env: { CLAUDE_CONFIG_DIR: expectedAccount.configDir },
				});
				if (behavior === "fork-uncovered") {
					expect(call?.resumeId).toBeNull();
					for (const key of [
						"resume",
						"forkSession",
						"sessionId",
						"resumeSessionAt",
					])
						expect(call?.options).not.toHaveProperty(key);
					expect(call?.prompt).toContain(handoffMarker);
					expect(call?.prompt).toContain(first);
					expect(call?.prompt).toContain(cutOff);
					expect(call?.prompt).not.toContain("OVERSIZED-FORK-HISTORY");
					expect(call?.prompt).toContain(point.text);
					const hidden = call?.prompt?.split(
						"[End conduit context handoff]",
					)[0];
					expect(
						Buffer.byteLength(`${hidden}[End conduit context handoff]`),
					).toBeLessThanOrEqual(16_000);
					expect(call?.prompt).toMatch(/omitted [1-9]\d* messages/);
				} else {
					if (nativeParent?.kind !== "query")
						throw new Error("No native parent query");
					const parentTranscript = readAppendedText(
						join(
							expectedAccount.configDir,
							`conduit-test-transcript-${nativeParent.sessionId}.ndjson`,
						),
					)
						.split("\n")
						.filter(Boolean)
						.map(
							(line) =>
								JSON.parse(line) as {
									type: string;
									uuid: string;
									session_id: string;
									message?: { id?: string; content?: unknown };
								},
						);
					// These fixture turns have one assistant record. Match its visible
					// message ID and text independently of the production cut resolver.
					const cutIndex = parentTranscript.findIndex(
						(entry) =>
							entry.type === "assistant" &&
							(entry.uuid === point.id || entry.message?.id === point.id),
					);
					const cut = parentTranscript[cutIndex];
					if (!cut) throw new Error("Fork point absent from native parent");
					evidence["nativeFork"] = { parentTranscript, cut, cutIndex, call };
					expect(cut.message?.content).toEqual([
						{ type: "text", text: point.text },
					]);
					expect(call?.resumeId).toBe(nativeParent.sessionId);
					expect(call?.options).toMatchObject({
						resume: nativeParent.sessionId,
						forkSession: true,
						sessionId: fork.sessionId,
						resumeSessionAt: cut.uuid,
					});
					expect(call?.prompt).toBe(forkPrompt);
					await expect
						.poll(() => readFileSync(childTranscriptPath, "utf8"))
						.toContain(`done(${forkPrompt})`);
					const childTranscript = readAppendedText(childTranscriptPath)
						.split("\n")
						.filter(Boolean)
						.map(
							(line) => JSON.parse(line) as (typeof parentTranscript)[number],
						);
					evidence["nativeFork"] = {
						parentTranscript,
						cut,
						cutIndex,
						call,
						childTranscript,
					};
					expect(childTranscript.slice(0, cutIndex + 1)).toEqual(
						parentTranscript.slice(0, cutIndex + 1).map((entry) => ({
							...entry,
							session_id: fork.sessionId,
						})),
					);
					// Exact suffix excludes every later parent record and extra input.
					expect(childTranscript.slice(cutIndex + 1)).toEqual([
						expect.objectContaining({
							type: "user",
							session_id: fork.sessionId,
							parentUuid: cut.uuid,
							uuid: `continue-${behavior}`,
							message: expect.objectContaining({
								content: [{ type: "text", text: forkPrompt }],
							}),
						}),
						expect.objectContaining({
							type: "assistant",
							session_id: fork.sessionId,
							parentUuid: `continue-${behavior}`,
							message: expect.objectContaining({
								content: [
									{
										type: "text",
										text: `Echo(${forkPrompt}): stream(${forkPrompt}) done(${forkPrompt}).`,
									},
								],
							}),
						}),
					]);
				}
				expect(
					proofMarks().filter((mark) => mark.kind === "native-fork"),
				).toHaveLength(0);
				evidence["fork"] = {
					fork,
					point,
					history: forkHistory,
					call,
					nativeForks,
				};
			};
			expect(switched?.resumeId).toBeNull();
			expect(switched?.prompt).toContain(handoffMarker);
			expect(switched?.prompt).toContain(first);
			if (hasCutOff) {
				expect(switched?.prompt).toContain("[Conduit still-open note]");
				expect(switched?.prompt).toContain(
					"some of its work may already be done",
				);
				expect(switched?.prompt?.endsWith(cutOff)).toBe(true);
			}
			if (behavior === "fail" || behavior === "hang") {
				await expect
					.poll(() => latest()?.limitRecovery)
					.toMatchObject({
						instanceId: target.id,
						continued: false,
						cutOffMessageId: historyBefore.messages
							.filter((message) => message.role === "user")
							.at(-1)?.id,
					});
				await expect.poll(() => latest()?.status).toBe("idle");
				expect(latest()?.resumes).toHaveLength(1);
				// The limited turn still wrote the handoff into account 2's native
				// session. Its receipt commits separately after the idle event.
				await expect.poll(receipt).toMatchObject({
					handoff: { instanceId: target.id, firstMessageIncluded: true },
				});
			} else {
				if (behavior === "die-once" || behavior === "fork-uncovered") {
					await expect
						.poll(() =>
							harness.marks.some(
								(mark) => mark.kind === "handoff-first-turn-died",
							),
						)
						.toBe(true);
					await expect.poll(() => latest()?.status).toBe("idle");
					expect(await receipt()).toEqual({ handoff: null });
					await send("Recover the interrupted handoff.", "repeat-full-handoff");
					await expect
						.poll(() =>
							harness
								.claudeOptions()
								.filter((call) => call.configDir === target.configDir),
						)
						.toHaveLength(2);
					const repeated = harness
						.claudeOptions()
						.filter((call) => call.configDir === target.configDir)[1];
					expect(repeated?.resumeId).toBeNull();
					expect(repeated?.pid).not.toBe(switched?.pid);
					expect(repeated?.prompt).toContain(first);
					expect(repeated?.prompt).toContain(cutOff);
					expect(repeated?.prompt).toContain(handoffMarker);
				}
				if (behavior === "fork-uncovered")
					await verifyFork(
						await Effect.runPromise(browser.rpc.LoadMoreHistory({ sessionId })),
					);
				writeFileSync(join(harness.root, "release-switch-turn"), "release");
				await expect
					.poll(async () => (await receipt()).handoff)
					.toMatchObject({
						instanceId: target.id,
						included: expect.any(Number),
						omitted: expect.any(Number),
						firstMessageIncluded: true,
						tokens: expect.any(Number),
						eventId: expect.any(String),
						at: expect.any(Number),
					});
				if (
					behavior !== "die-once" &&
					behavior !== "fork-uncovered" &&
					preview._tag === "Success"
				) {
					// The dialog's budget is the delivered one. The cursor is not: a
					// preview has no input, so it covers every event so far, while the
					// delivery covers the events before its input (ad4c).
					const { throughSequence, ...budget } = preview.success;
					expect(throughSequence).toEqual(expect.any(Number));
					const delivered = (await receipt()).handoff;
					expect(delivered).toMatchObject({
						...budget,
						throughSequence: expect.any(Number),
					});
				}
				await expect.poll(() => latest()?.limitRecovery).toBeNull();
				await expect.poll(() => latest()?.status).toBe("idle");
				const delivered = await receipt();
				if (viaStrip && delivered.handoff) {
					const divider = await openDivider(page);
					await expect(divider).toContainText(
						"↪ Continued on Account 2 · switched by you",
					);
					await expect(page.getByTestId("cut-off-tag")).toHaveCount(0);
					await page.screenshot({ path: join(artifacts, "04-switched.png") });
					await page.getByTestId("transcript-divider-handoff").click();
					const summary = page.getByTestId("handoff-dialog");
					await expect(summary).toHaveAttribute("data-mode", "review");
					await expect(summary.getByTestId("handoff-message-count")).toHaveText(
						handoffMessagesLine(delivered.handoff, mobile),
					);
					await expect(summary.getByTestId("handoff-confirm")).toHaveCount(0);
					await page.screenshot({
						path: join(artifacts, "05-carried-over.png"),
					});
					await summary.getByTestId("handoff-close").click();
					await expect(summary).toHaveCount(0);
				}
				const reconnected = await harness.connect();
				try {
					expect(
						await Effect.runPromise(
							reconnected.rpc.GetContinuationHandoff({
								sessionId,
								instanceId: target.id,
								at: resume.at,
							}),
						),
					).toEqual(delivered);
				} finally {
					await reconnected.close();
				}
			}
			expect(latest()).toMatchObject({
				id: sessionId,
				title: "Keep my session title",
			});
			const historyAfter = await Effect.runPromise(
				browser.rpc.LoadMoreHistory({ sessionId }),
			);
			// A continuation updates turn timing while preserving the user message.
			for (const message of historyBefore.messages.filter(
				(message) => message.role === "user",
			)) {
				const { turnTiming: _turnTiming, ...originalMessage } = message;
				expect(historyAfter.messages).toContainEqual(
					expect.objectContaining(originalMessage),
				);
			}
			evidence["receipt"] = await receipt();
			if (behavior === "fork-before" || behavior === "fork-after")
				await verifyFork(historyAfter);
		} finally {
			if (behavior === "send-during-switch")
				writeFileSync(
					join(harness.root, "release-held-initialization"),
					"release",
				);
			writeFileSync(join(harness.root, "release-switch-turn"), "release");
			if (behavior.startsWith("fork-")) {
				const transcripts = join(artifacts, "native-transcripts");
				mkdirSync(transcripts, { recursive: true });
				for (const account of accounts)
					for (const file of readdirSync(account.configDir).filter((name) =>
						name.startsWith("conduit-test-transcript-"),
					))
						copyFileSync(
							join(account.configDir, file),
							join(transcripts, `${account.id}-${file}`),
						);
				for (const file of ["sdk-proof.ndjson", "claude-options.jsonl"])
					if (existsSync(join(harness.root, file)))
						copyFileSync(join(harness.root, file), join(artifacts, file));
			}
			evidence["observed"] = observed;
			evidence["sdkCalls"] = harness.claudeOptions();
			evidence["sdkMarks"] = harness.marks;
			writeFileSync(
				join(artifacts, "switch-rpc.json"),
				JSON.stringify(evidence, null, 2),
			);
			await Effect.runPromise(Fiber.interrupt(subscription));
			await browser.close();
		}
	});
}

// Story 16. Failures: cards show the wrong account, a pick binds the project,
// or the session stays on account 1.
test("story 16: composer account cards switch the session, not the project", async ({
	page,
	harness,
}, testInfo) => {
	test.setTimeout(120_000);
	const artifacts = resolve(
		"test-results/account-switch",
		`${testInfo.project.name}-session-card-${testInfo.retry}`,
	);
	mkdirSync(artifacts, { recursive: true });
	const browser = await harness.connect();
	const accounts: { id: string; configDir: string }[] = [];
	for (const name of ["Account 1", "Account 2"]) {
		const configDir = mkdtempSync(join(harness.root, "card-account-"));
		const { addedInstanceId } = await Effect.runPromise(
			browser.rpc.AddInstance({ name, driver: "claude", configDir }),
		);
		if (!addedInstanceId) throw new Error(`No instance ID for ${name}`);
		accounts.push({ id: addedInstanceId, configDir });
	}
	const [source, target] = accounts;
	if (!source || !target) throw new Error("Two accounts are required");
	const { savedSlug: projectSlug } = await Effect.runPromise(
		browser.rpc.SaveProject({
			folders: [mkdtempSync(join(harness.root, "card-project-"))],
		}),
	);
	if (!projectSlug) throw new Error("No account-card project slug");
	const registeredProject = async () =>
		(await Effect.runPromise(browser.rpc.GetProjects({}))).projects.find(
			(project) => project.slug === projectSlug,
		);
	// Project RPCs reset config persistence's debounce. Wait on disk once,
	// without retrying CreateSession or issuing another project RPC.
	await expect
		.poll(() => {
			const file = join(harness.configDir, "daemon.json");
			if (!existsSync(file)) return false;
			const config: { instances?: { id: string }[] } = JSON.parse(
				readFileSync(file, "utf8"),
			);
			return accounts.every((account) =>
				config.instances?.some((instance) => instance.id === account.id),
			);
		})
		.toBe(true);
	const { sessionId } = await Effect.runPromise(
		browser.rpc.CreateSession({
			permissionMode: "ask",
			projectSlug,
			instanceId: Schema.decodeUnknownSync(
				Schema.String.pipe(Schema.brand("AccountId")),
			)(source.id),
			model: { modelId: "harness", providerId: "claude" },
			originId: browser.originId,
		}),
	);
	const observed: SessionInfo[] = [];
	const subscription = Effect.runFork(
		Stream.runForEach(browser.rpc.SubscribeShell({}), (envelope) =>
			Effect.sync(() => {
				if (envelope._tag === "snapshot") observed.push(...envelope.rows);
				if (envelope._tag === "upsert") observed.push(envelope.item);
			}),
		),
	);
	const latest = () => observed.filter((row) => row.id === sessionId).at(-1);
	const send = (text: string, commandId: string) =>
		Effect.runPromise(
			browser.rpc["input.submit"]({
				sessionId,
				text,
				inputId: commandId,
				originId: browser.originId,
				delivery: "queue",
			}),
		);
	const first = "session-card-first-request";
	const evidence: Record<string, unknown> = {};
	try {
		await send(first, "card-first");
		await expect
			.poll(() => JSON.stringify(harness.marks))
			.toContain(`done(${first})`);
		await expect.poll(() => latest()?.status).toBe("idle");
		writeFileSync(join(target.configDir, "conduit-test-quota"), "available");
		await page.addInitScript(() => {
			localStorage.setItem(
				"conduit-composer-preferences",
				JSON.stringify({ controls: "words" }),
			);
		});
		await new AppPage(page).goto(
			`${harness.baseUrl}/s/${encodeURIComponent(sessionId)}?p=${encodeURIComponent(projectSlug)}`,
		);
		const bar = page.getByTestId("session-bar");
		await expect(bar.locator("[data-account]")).toHaveCount(0);
		await page.screenshot({ path: join(artifacts, "01-composer.png") });

		// Both layouts reach accounts through the Session panel drill-in.
		const openAccounts = async () => {
			if ((page.viewportSize()?.width ?? 0) < 768) {
				await page.getByTestId("composer-words-sheet-trigger").click();
			} else await page.getByTestId("composer-word-harness").click();
			await openPickerAccounts(page);
			await expect(page.getByTestId("picker-account-section")).toBeVisible();
		};
		await openAccounts();
		const row = page.getByTestId(`picker-account-${target.id}`);
		const current = page.getByTestId(`picker-account-${source.id}`);
		await expect(current).toHaveAttribute("aria-checked", "true");
		await expect(current).toBeDisabled();
		await expect(row.getByTestId("picker-account-usage")).toHaveText("37%");
		await expect(row).toBeEnabled();
		await page.screenshot({ path: join(artifacts, "02-picker.png") });
		await row.click();
		const dialog = page.getByTestId("handoff-dialog");
		await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(
			"Continue on Account 2?",
		);
		await expect(dialog.getByTestId("handoff-swap")).toContainText("Account 1");
		await page.screenshot({ path: join(artifacts, "03-confirm.png") });
		await dialog.getByTestId("handoff-confirm").click();
		await expect(dialog).toHaveCount(0);

		expect(
			await Effect.runPromise(browser.rpc.GetAgents({ sessionId })),
		).toMatchObject({ instanceId: target.id });
		await expect.poll(() => latest()?.resumes?.length).toBe(1);
		expect(latest()?.resumes?.[0]).toMatchObject({
			reason: "user",
			instanceId: target.id,
			from: source.id,
		});
		expect(await registeredProject()).not.toHaveProperty("instanceId");
		await openAccounts();
		await expect(row).toHaveAttribute("aria-checked", "true");
		await expect(row).toBeDisabled();
		await page.keyboard.press("Escape");
		await page.screenshot({ path: join(artifacts, "04-switched.png") });

		// The next turn runs on account 2 with the handoff.
		await send("Next message on the new account.", "card-next");
		await expect
			.poll(
				() =>
					harness
						.claudeOptions()
						.filter((call) => call.configDir === target.configDir).length,
			)
			.toBe(1);
		expect(
			harness
				.claudeOptions()
				.find((call) => call.configDir === target.configDir)?.prompt,
		).toContain(handoffMarker);
		expect(await registeredProject()).not.toHaveProperty("instanceId");
		evidence["resumes"] = latest()?.resumes;
		evidence["project"] = await registeredProject();
	} finally {
		evidence["observed"] = observed;
		evidence["sdkCalls"] = harness.claudeOptions();
		evidence["sdkMarks"] = harness.marks;
		writeFileSync(
			join(artifacts, "session-card-rpc.json"),
			JSON.stringify(evidence, null, 2),
		);
		await Effect.runPromise(Fiber.interrupt(subscription));
		await browser.close();
	}
});
