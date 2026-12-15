import { expect, type Page } from "@playwright/test";
import { assignAccountColorSlots } from "../../../src/lib/account-directory.js";
import {
	AccountStillLimited,
	type UsageReading,
} from "../../../src/lib/contracts/limit-recovery.js";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	mockInstances,
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";
import { clockTimes, snapshot } from "./usageSettings.js";

const cutOffMessageId = "msg-cut-off";

/** Parses `<id> N% used`, `<id> limited until <iso>`, `<id> unavailable` or `<id> unknown`. */
const usageReadingsFrom = (list: string): UsageReading[] =>
	list.split(", ").map((reading): UsageReading => {
		const [instanceId = "", ...words] = reading.split(" ");
		const said = words.join(" ");
		const used = /^(\d+)% used$/.exec(said)?.[1];
		const limitedUntil = /^limited until (\S+)$/.exec(said)?.[1];
		const usage: Pick<UsageReading, "status" | "windows" | "reason"> =
			used !== undefined
				? {
						status: "available",
						windows: [{ kind: "five_hour", utilization: Number(used) }],
					}
				: limitedUntil !== undefined
					? {
							status: "limited",
							windows: [
								{
									kind: "seven_day",
									utilization: 100,
									resetsAt: limitedUntil,
								},
							],
						}
					: said === "unavailable"
						? {
								status: "unavailable",
								windows: [],
								reason: "not logged in",
							}
						: { status: "unknown", windows: [] };
		return {
			accountId: instanceId,
			harness: "claude",
			readAt: 0,
			stale: false,
			...usage,
		};
	});

/** The account picker's own usage read, held open until the scenario lets it return. */
const heldUsageReads = new WeakMap<Page, () => void>();

const pickerRow = (page: Page, name: string) =>
	page.getByTestId("account-switch-option").filter({ hasText: name });

export function currentSessionId(page: Page): string {
	const sessionId = new URL(page.url()).pathname.split("/")[2];
	if (!sessionId) throw new Error("The usage limit steps need an open session");
	return sessionId;
}

/** The transcript as the server last sent it. */
const transcripts = new WeakMap<Page, readonly Record<string, unknown>[]>();

function sendTranscript(
	page: Page,
	messages: readonly Record<string, unknown>[],
): void {
	transcripts.set(page, messages);
	requireDaemonControl(page).sendMessage({
		type: "mock_transcript_snapshot",
		sessionId: currentSessionId(page),
		history: { messages, hasMore: false },
	});
}

/** The session row's limitRecovery, as the server last projected it. */
const limits = new WeakMap<Page, Record<string, unknown>>();

export function projectLimit(page: Page, limitRecovery: unknown): void {
	setSessionRowStatus(page, currentSessionId(page), "idle", {
		title: "Provider tests",
		limitRecovery,
	});
}

export function setClaudeAccounts(
	page: Page,
	accounts: readonly (readonly [id: string, name: string])[],
): void {
	// Like the daemon, replacing Claude accounts leaves other drivers' accounts listed.
	const otherInstances = (mockInstances.get(page) ?? []).filter(
		(instance) => instance["driver"] !== "claude",
	);
	const instances = [
		...otherInstances,
		...assignAccountColorSlots(
			accounts.map(([id, name], index) => ({
				id,
				name,
				isDefault: index === 0,
				port: 0,
				managed: false,
				status: "healthy",
				restartCount: 0,
				createdAt: 1,
				driver: "claude",
				usageEligible: true,
			})),
			otherInstances.map((instance) => ({
				colorSlot:
					typeof instance["colorSlot"] === "number"
						? instance["colorSlot"]
						: undefined,
			})),
		),
	];
	mockInstances.set(page, instances);
	requireRpcControl(page).setDaemonList("SubscribeInstances", { instances });
}

type StripAction = "I used a reset" | "Resume at reset" | "Cancel auto-resume";

const stripActions: Record<
	StripAction,
	{ testId: string; rpc: "ContinueSession" | "CancelContinuation" }
> = {
	"I used a reset": {
		testId: "usage-limit-used-reset",
		rpc: "ContinueSession",
	},
	"Resume at reset": {
		testId: "usage-limit-resume-at-reset",
		rpc: "ContinueSession",
	},
	"Cancel auto-resume": {
		testId: "usage-limit-cancel-resume",
		rpc: "CancelContinuation",
	},
};

export const usageLimitStripHandlers: StepHandler[] = [
	{
		name: "name a Claude account",
		match: /^the Claude account (\S+) is named (.+)$/,
		run: ({ world, match }) => {
			setClaudeAccounts(world.page, [[match[1] ?? "", match[2] ?? ""]]);
		},
	},
	{
		name: "name several Claude accounts",
		match: /^the Claude accounts are (.+)$/,
		run: ({ world, match }) => {
			setClaudeAccounts(
				world.page,
				(match[1] ?? "").split(", ").map((account) => {
					const [id = "", name = ""] = account.split(" as ");
					return [id, name];
				}),
			);
		},
	},
	{
		name: "seed a transcript ending in an unanswered message",
		match: /^the transcript ends with the unanswered message (.+)$/,
		run: async ({ world, match }) => {
			const text = match[1] ?? "";
			const created = PINNED_CLOCK_MS - 3 * 60_000;
			sendTranscript(world.page, [
				{
					id: "msg-limit-earlier",
					role: "user",
					time: { created },
					parts: [
						{
							id: "part-limit-earlier",
							type: "text",
							text: "Thread configDir through the subagent materializer",
						},
					],
				},
				{
					id: "msg-limit-earlier-reply",
					role: "assistant",
					parentID: "msg-limit-earlier",
					time: { created: created + 1, completed: created + 60_000 },
					parts: [
						{
							id: "part-limit-earlier-reply",
							type: "text",
							text: "Done. Both read paths now pass the session's config dir through the SDK worker; typecheck is clean.",
						},
					],
				},
				{
					id: cutOffMessageId,
					role: "user",
					time: { created: created + 120_000 },
					parts: [{ id: "part-cut-off", type: "text", text }],
				},
			]);
			await expect(
				world.page.locator("#messages .msg-user").last(),
			).toContainText(text);
		},
	},
	{
		name: "project a usage limit onto the session row",
		match: /^the session hits the (\S+) limit on (\S+) resetting at (\S+)$/,
		run: ({ world, match }) => {
			const resets = match[3] ?? "none";
			const limitRecovery = {
				instanceId: match[2],
				rateLimitType: match[1],
				// The limit lands just before the scenario's clock, after any reading it seeded.
				limitedAt: (clockTimes.get(world.page) ?? PINNED_CLOCK_MS) - 2_000,
				...(resets === "none" ? {} : { resetsAt: Date.parse(resets) / 1000 }),
				cutOffMessageId,
				rearms: 0,
				continued: false,
			};
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "server clears the cut-off",
		match: /^the server clears the cut-off$/,
		run: ({ world }) => {
			const { cutOffMessageId: _, ...limitRecovery } =
				limits.get(world.page) ?? {};
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "server clears the usage limit",
		match: /^a reply clears the usage limit$/,
		run: ({ world }) => {
			projectLimit(world.page, null);
		},
	},
	{
		name: "assert usage limit strip text",
		match:
			/^the (usage limit strip|queued usage recovery) (title|detail) reads (.+)$/,
		run: async ({ world, match }) => {
			const recovery = world.page.getByTestId(
				match[1] === "queued usage recovery"
					? "pending-input-waiting"
					: "usage-limit-strip",
			);
			await expect(recovery).toBeVisible();
			await expect(recovery.getByTestId(`usage-limit-${match[2]}`)).toHaveText(
				match[3] ?? "",
			);
		},
	},
	{
		name: "assert the strip sits directly above the composer",
		match: /^the usage limit strip sits directly above the composer$/,
		run: async ({ world }) => {
			const strip = world.page.getByTestId("usage-limit-strip");
			await expect(strip).toBeVisible();
			const [stripBox, inputBox] = await Promise.all([
				strip.boundingBox(),
				world.page.locator("#input-row").boundingBox(),
			]);
			if (!stripBox || !inputBox) throw new Error("No strip or composer box");
			const inset = (world.page.viewportSize()?.width ?? 1280) < 768 ? 12 : 14;
			expect(stripBox.x).toBeCloseTo(inputBox.x + inset, 0);
			expect(stripBox.width).toBeCloseTo(inputBox.width - inset * 2, 0);
			expect(stripBox.y + stripBox.height).toBeCloseTo(inputBox.y, 0);
		},
	},
	{
		name: "assert visibility of the usage limit UI",
		match: /^the (usage limit strip|cut-off tag) is (visible|not visible)$/,
		run: async ({ world, match }) => {
			const target = world.page.getByTestId(
				match[1] === "cut-off tag" ? "cut-off-tag" : "usage-limit-strip",
			);
			if (match[2] === "visible") await expect(target).toBeVisible();
			else await expect(target).toHaveCount(0);
		},
	},
	{
		name: "assert cut-off chip text and header placement",
		match: /^the cut-off chip in the header for (.+) reads (.+)$/,
		run: async ({ world, match }) => {
			const card = world.page
				.locator("#messages .msg-user")
				.filter({ hasText: match[1] ?? "" });
			const tag = card.getByTestId("cut-off-tag");
			await expect(tag).toHaveText(match[2] ?? "");
			await expect(world.page.getByTestId("cut-off-tag")).toHaveCount(1);
			await expect(
				card.locator(
					'[data-testid="user-message-header"] > :has(time) ~ [data-testid="cut-off-tag"]',
				),
			).toHaveCount(1);
		},
	},
	{
		name: "press Dismiss on the cut-off tag",
		match: /^I press Dismiss on the cut-off tag$/,
		run: async ({ world }) => {
			requireRpcControl(world.page).setStubs({
				DismissCutOff: () => ({ ok: true }),
			});
			await world.page.getByTestId("cut-off-dismiss").click();
		},
	},
	{
		name: "assert DismissCutOff RPC",
		match: /^the DismissCutOff RPC names the current session$/,
		run: async ({ world }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "DismissCutOff",
			);
			expect(request.payload["sessionId"]).toBe(currentSessionId(world.page));
		},
	},
	{
		name: "press a usage limit strip action",
		match:
			/^I press (I used a reset|Resume at reset|Cancel auto-resume) on the usage limit strip$/,
		run: async ({ world, match }) => {
			const action = stripActions[match[1] as StripAction];
			const rpc = requireRpcControl(world.page);
			if (!rpc.stubs[action.rpc])
				rpc.setStubs({ [action.rpc]: () => ({ ok: true }) });
			await world.page.getByTestId(action.testId).click();
		},
	},
	{
		name: "assert ContinueSession RPC",
		match:
			/^the ContinueSession RPC continues the current session on (\S+) (now|at (\S+))$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "ContinueSession",
			);
			expect(request.payload["sessionId"]).toBe(currentSessionId(world.page));
			expect(request.payload["instanceId"]).toBe(match[1]);
			expect(request.payload["expectedInstanceId"]).toBe(match[1]);
			expect(request.payload["at"]).toBe(
				match[3] === undefined ? undefined : Date.parse(match[3]) / 1000,
			);
		},
	},
	{
		name: "assert CancelContinuation RPC",
		match: /^the CancelContinuation RPC names the current session$/,
		run: async ({ world }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "CancelContinuation",
			);
			expect(request.payload["sessionId"]).toBe(currentSessionId(world.page));
		},
	},
	{
		name: "assert a usage limit strip action",
		match:
			/^the (usage limit strip|queued usage recovery) (shows|has no) (I used a reset|Resume at reset|Cancel auto-resume)$/,
		run: async ({ world, match }) => {
			const recovery = world.page.getByTestId(
				match[1] === "queued usage recovery"
					? "pending-input-waiting"
					: "usage-limit-strip",
			);
			await expect(recovery).toBeVisible();
			const button = recovery.getByTestId(
				stripActions[match[3] as StripAction].testId,
			);
			if (match[2] === "has no") {
				await expect(button).toHaveCount(0);
				return;
			}
			await expect(button).toHaveText(match[3] ?? "");
			await expect(button).toBeEnabled();
			const [buttonBox, stripBox] = await Promise.all([
				button.boundingBox(),
				recovery.boundingBox(),
			]);
			if (!buttonBox || !stripBox) throw new Error("No button or strip box");
			expect(buttonBox.x).toBeGreaterThanOrEqual(stripBox.x);
			expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
				stripBox.x + stripBox.width,
			);
		},
	},
	{
		name: "assert continued recovery has no actions",
		match: /^the usage limit strip has no actions$/,
		run: async ({ world }) => {
			const strip = world.page.getByTestId("usage-limit-strip");
			await expect(strip).toBeVisible();
			await expect(strip.getByRole("button")).toHaveCount(0);
			await expect(strip.getByRole("link")).toHaveCount(0);
		},
	},
	{
		name: "assert reset action order and phone rows",
		match:
			/^the (usage limit strip|queued usage recovery) keeps reset actions in order$/,
		run: async ({ world, match }) => {
			const strip = world.page.getByTestId(
				match[1] === "queued usage recovery"
					? "pending-input-waiting"
					: "usage-limit-strip",
			);
			const buttons = strip.getByRole("button");
			const names = (await buttons.allTextContents()).map((name) =>
				name.trim(),
			);
			const order = [
				"Switch account",
				"Resume at reset",
				"Cancel auto-resume",
				"I used a reset",
			];
			expect(names).toEqual(order.filter((name) => names.includes(name)));
			const actions = strip.locator("button, a");
			await expect(actions.last()).toHaveText("Use a reset on Claude ↗");
			if ((world.page.viewportSize()?.width ?? 1280) >= 768) return;
			const boxes = await Promise.all(
				Array.from({ length: await buttons.count() }, (_, index) =>
					buttons.nth(index).boundingBox(),
				),
			);
			const link = await strip
				.getByTestId("usage-limit-reset-link")
				.boundingBox();
			const stripBox = await strip.boundingBox();
			const first = boxes[0];
			if (!first || !link || !stripBox || boxes.some((box) => !box))
				throw new Error("No reset action boxes");
			for (const box of boxes) {
				if (!box) continue;
				expect(box.x).toBeGreaterThanOrEqual(stripBox.x - 1);
				expect(box.x + box.width).toBeLessThanOrEqual(
					stripBox.x + stripBox.width + 1,
				);
				expect(link.y).toBeGreaterThanOrEqual(box.y + box.height);
			}
		},
	},
	{
		name: "assert queued recovery keeps account switching available",
		match: /^the queued usage recovery offers Switch account$/,
		run: async ({ world }) => {
			const recovery = world.page.getByTestId("pending-input-waiting");
			await expect(recovery).toBeVisible();
			const button = recovery.getByTestId("usage-limit-switch-account");
			await expect(button).toHaveText("Switch account");
			await expect(button).toBeEnabled();
		},
	},
	{
		name: "assert the usage limit strip state",
		match:
			/^the (usage limit strip|queued usage recovery) is (limited|can resume at reset|waiting|held|looks reset)$/,
		run: async ({ world, match }) => {
			const strip = world.page.getByTestId(
				match[1] === "queued usage recovery"
					? "pending-input-waiting"
					: "usage-limit-strip",
			);
			await expect(strip).toHaveAttribute(
				"data-state",
				(match[2] ?? "").replaceAll(" ", "_"),
			);
			if (match[1] === "queued usage recovery") return;
			// Recovery tabs use the shared strip's tint instead of a detached border.
			const tone = ["waiting", "held", "looks reset"].includes(match[2] ?? "")
				? "var(--color-status-ask)"
				: "var(--color-error)";
			const expected = await strip.evaluate((el, mix) => {
				const probe = document.createElement("span");
				probe.style.backgroundColor = `color-mix(in srgb, ${mix} 13%, var(--color-bg-surface))`;
				el.append(probe);
				const colour = getComputedStyle(probe).backgroundColor;
				probe.remove();
				return colour;
			}, tone);
			await expect(strip).toHaveCSS("background-color", expected);
		},
	},
	{
		name: "publish a Usage Reading after or before the limit",
		match:
			/^the reset Usage Reading for (\S+) is (fresh|stale|older|unknown|signed-out) at ([0-9]+) percent$/,
		run: ({ world, match }) => {
			const reading: UsageReading = {
				accountId: match[1] ?? "",
				harness: "claude",
				status:
					match[2] === "signed-out"
						? "unavailable"
						: match[2] === "unknown"
							? "unknown"
							: Number(match[3]) >= 100
								? "limited"
								: "available",
				readAt: PINNED_CLOCK_MS - (match[2] === "older" ? 3_000 : 1_000),
				stale: match[2] === "stale",
				windows: [
					{
						kind: "seven_day",
						utilization: Number(match[3]),
						resetsAt: "2026-01-05T09:00:00Z",
					},
				],
			};
			requireRpcControl(world.page).setUsageReadings([reading]);
		},
	},
	{
		name: "assert the external reset link",
		match:
			/^the (usage limit strip|queued usage recovery) links to Claude usage settings in a new tab$/,
		run: async ({ world, match }) => {
			const strip = world.page.getByTestId(
				match[1] === "queued usage recovery"
					? "pending-input-waiting"
					: "usage-limit-strip",
			);
			const link = strip.getByRole("link", {
				name: "Use a reset on Claude ↗",
				exact: true,
			});
			await expect(link).toHaveAttribute(
				"href",
				"https://claude.ai/settings/usage",
			);
			await expect(link).toHaveAttribute("target", "_blank");
			await expect(link).toHaveAttribute("rel", "noopener noreferrer");
		},
	},
	{
		name: "the account is still limited when the user asks to Resume",
		match: /^the daemon refuses the reset with the (.+) until (\S+)$/,
		run: ({ world, match }) => {
			requireRpcControl(world.page).setStubs({
				ContinueSession: () => {
					throw new AccountStillLimited({
						label: match[1] ?? "",
						until: Date.parse(match[2] ?? ""),
					});
				},
			});
		},
	},
	{
		name: "server schedules or cancels the resume",
		match: /^the server (schedules|cancels) the resume at reset$/,
		run: ({ world, match }) => {
			const { scheduledAt: _, ...limited } = limits.get(world.page) ?? {};
			const limitRecovery =
				match[1] === "schedules"
					? { ...limited, scheduledAt: limited["resetsAt"] }
					: limited;
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "the limit policy schedules the resume",
		match: /^the limit policy schedules the resume at reset$/,
		run: ({ world }) => {
			const limited = limits.get(world.page) ?? {};
			const limitRecovery = {
				...limited,
				scheduledAt: limited["resetsAt"],
				auto: true,
			};
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "server marks the continuation running",
		match: /^the server starts the continuation$/,
		run: ({ world }) => {
			const limitRecovery = { ...limits.get(world.page), continued: true };
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "server records a resume and the reply",
		match:
			/^the session resumes on (\S+)(?: from (\S+))? by (user|reset|auto-switch) and replies (.+)$/,
		run: async ({ world, match }) => {
			const previous = transcripts.get(world.page) ?? [];
			const parent = previous.at(-1);
			const parentCreated =
				(parent?.["time"] as { created?: number } | undefined)?.created ??
				PINNED_CLOCK_MS - 60_000;
			const at = parentCreated + 30_000;
			sendTranscript(world.page, [
				...previous,
				{
					id: "msg-resumed-reply",
					role: "assistant",
					// RPC JSON rejects an explicit undefined, so omit a missing parent.
					...(parent && { parentID: parent["id"] }),
					time: { created: at + 1, completed: at + 20_000 },
					parts: [
						{ id: "part-resumed-reply", type: "text", text: match[4] ?? "" },
					],
				},
			]);
			setSessionRowStatus(world.page, currentSessionId(world.page), "idle", {
				title: "Provider tests",
				accountId: match[1],
				limitRecovery: null,
				resumes: [
					{
						at,
						instanceId: match[1],
						reason: match[3],
						...(match[2] === undefined ? {} : { from: match[2] }),
					},
				],
			});
			await expect(
				world.page.locator("#messages .msg-assistant").last(),
			).toContainText(match[4] ?? "");
		},
	},
	{
		name: "assert the transcript divider sits above the reply",
		match:
			/^the transcript divider reading (.+) sits directly above the reply (.+)$/,
		run: async ({ world, match }) => {
			const divider = world.page.getByTestId("transcript-divider");
			await expect(divider).toHaveCount(1);
			await expect(divider).toHaveText(match[1] ?? "");
			await expect(divider.locator("b")).toHaveCSS(
				"color",
				"rgb(62, 207, 142)",
			);
			const reply = world.page
				.locator("#messages .msg-assistant")
				.filter({ hasText: match[2] ?? "" });
			const user = world.page.locator("#messages .msg-user").last();
			const [dividerBox, replyBox, userBox] = await Promise.all([
				divider.boundingBox(),
				reply.boundingBox(),
				user.boundingBox(),
			]);
			if (!dividerBox || !replyBox || !userBox)
				throw new Error("No divider, reply or user box");
			expect(dividerBox.y).toBeGreaterThan(userBox.y + userBox.height - 1);
			expect(replyBox.y).toBeGreaterThan(dividerBox.y + dividerBox.height - 1);
			expect(replyBox.y - (dividerBox.y + dividerBox.height)).toBeLessThan(40);
		},
	},
	{
		name: "quota check results for the accounts",
		match: /^the quota check reads (.+)$/,
		run: ({ world, match }) => {
			const accounts = usageReadingsFrom(match[1] ?? "");
			const rpc = requireRpcControl(world.page);
			// Like the daemon, a read publishes its readings before it answers.
			rpc.setStubs({
				QuotaForAccounts: () => {
					rpc.setUsageReadings([
						...snapshot(world.page).filter(
							(reading) =>
								!accounts.some(
									(account) => account.accountId === reading.accountId,
								),
						),
						...accounts,
					]);
					return accounts;
				},
			});
		},
	},
	{
		name: "usage stream readings for the accounts",
		match: /^the usage stream reads (.+)$/,
		run: ({ world, match }) => {
			requireRpcControl(world.page).setUsageReadings(
				usageReadingsFrom(match[1] ?? ""),
			);
		},
	},
	{
		name: "hold the account picker's usage read",
		match: /^the quota check is held$/,
		run: ({ world }) => {
			const reply = new Promise<readonly UsageReading[]>((resolve) => {
				heldUsageReads.set(world.page, () => resolve(snapshot(world.page)));
			});
			requireRpcControl(world.page).setStubs({ QuotaForAccounts: () => reply });
		},
	},
	{
		name: "release the account picker's usage read",
		match: /^the quota check returns$/,
		run: async ({ world }) => {
			await requireRpcControl(world.page).waitForRequest(
				(request) => request.tag === "QuotaForAccounts",
			);
			const release = heldUsageReads.get(world.page);
			if (!release) throw new Error("No quota check is held");
			release();
			heldUsageReads.delete(world.page);
		},
	},
	{
		name: "handoff summary for the preview and the delivered handoff",
		match:
			/^the handoff carries (\d+) of (\d+) messages (with|without) the first$/,
		run: ({ world, match }) => {
			const included = Number(match[1]);
			const summary = {
				included,
				omitted: Number(match[2]) - included,
				firstMessageIncluded: match[3] === "with",
				tokens: 18_400,
			};
			const rpc = requireRpcControl(world.page);
			rpc.setStubs({ PreviewContinuation: () => summary });
			rpc.setStubs({
				GetContinuationHandoff: () => ({
					handoff: {
						...summary,
						eventId: "evt-handoff",
						instanceId: "self",
						at: PINNED_CLOCK_MS - 60_000,
					},
				}),
			});
		},
	},
	{
		name: "stub how the delivered handoff went across",
		match:
			/^the delivered handoff to (\S+) (resumed|started fresh after a refused resume|started fresh after a long catch-up)$/,
		run: ({ world, match }) => {
			const resumed = match[2] === "resumed";
			const fallback =
				match[2] === "started fresh after a refused resume"
					? "resume_rejected"
					: "catch_up_too_long";
			requireRpcControl(world.page).setStubs({
				GetContinuationHandoff: () => ({
					handoff: {
						included: 3,
						omitted: 0,
						firstMessageIncluded: !resumed,
						tokens: 900,
						...(resumed
							? { strategy: "resume" as const }
							: { strategy: "fresh" as const, fallback }),
						eventId: "evt-handoff",
						instanceId: match[1] ?? "",
						at: PINNED_CLOCK_MS - 60_000,
					},
				}),
			});
		},
	},
	{
		name: "assert how the handoff review says it went across",
		match: /^the handoff review says (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page
					.getByTestId("handoff-dialog")
					.getByTestId("handoff-strategy"),
			).toHaveText(match[1] ?? "");
		},
	},
	{
		name: "open the account picker",
		match: /^I open Switch account on the usage limit strip$/,
		run: async ({ world }) => {
			await world.page.getByTestId("usage-limit-switch-account").click();
			await expect(
				world.page.getByTestId("account-switch-picker"),
			).toBeVisible();
		},
	},
	{
		name: "assert an account picker row",
		match:
			/^the account picker row for (.+) reads (.+) and (can|cannot) be picked$/,
		run: async ({ world, match }) => {
			const row = pickerRow(world.page, match[1] ?? "");
			await expect(row.getByTestId("quota-meter-caption")).toHaveText(
				match[2] ?? "",
			);
			if (match[3] === "can")
				await expect(row).not.toHaveAttribute("data-disabled");
			else {
				await expect(row).toHaveAttribute("data-disabled");
				await expect(row).toHaveCSS("opacity", "0.5");
				await expect(row.getByTestId("account-logo")).toBeVisible();
			}
		},
	},
	{
		name: "assert the pre-selected account",
		match: /^the account picker pre-selects (.+)$/,
		run: async ({ world, match }) => {
			const selected = world.page.locator(
				'[data-testid="account-switch-option"][data-selected="true"]',
			);
			if (match[1] === "nothing") {
				await expect(selected).toHaveCount(0);
				return;
			}
			await expect(selected).toHaveCount(1);
			await expect(selected).toContainText(match[1] ?? "");
		},
	},
	{
		name: "pick an account",
		match: /^I pick (.+) in the account picker$/,
		run: async ({ world, match }) => {
			await pickerRow(world.page, match[1] ?? "").click();
		},
	},
	{
		name: "assert PreviewContinuation RPC",
		match:
			/^the PreviewContinuation RPC previews the current session on (\S+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "PreviewContinuation",
			);
			expect(request.payload["sessionId"]).toBe(currentSessionId(world.page));
			expect(request.payload["instanceId"]).toBe(match[1]);
		},
	},
	{
		name: "assert the handoff dialog title",
		match: /^the handoff dialog asks (.+)$/,
		run: async ({ world, match }) => {
			const dialog = world.page.getByTestId("handoff-dialog");
			await expect(dialog).toHaveAttribute("data-mode", "confirm");
			await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert the handoff message count",
		match: /^the handoff dialog carries (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("handoff-message-count")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert the swap card",
		match: /^the swap card hands (\S+) at (.+) to (\S+) at (.+)$/,
		run: async ({ world, match }) => {
			const card = world.page.getByTestId("handoff-swap");
			const squash = (text: string | null) => text?.replace(/\s+/g, "");
			// The arrow reads "to" for screen readers.
			await expect
				.poll(async () => squash(await card.textContent()))
				.toBe(squash(`${match[1]}${match[2]}→to${match[3]}${match[4]}`));
			await expect(card.locator("b")).toHaveText(match[3] ?? "");
		},
	},
	{
		name: "assert an account picker badge colour",
		match: /^the account picker shows (\S+) with a (blue|green|pink) badge$/,
		run: async ({ world, match }) => {
			await expect(
				world.page
					.getByTestId("account-switch-picker")
					.locator(`[data-testid="account-logo"][data-account="${match[1]}"]`)
					.getByTestId("harness-logo-badge"),
			).toHaveCSS(
				"background-color",
				{
					blue: "rgb(90, 169, 245)",
					green: "rgb(62, 207, 142)",
					pink: "rgb(244, 105, 196)",
				}[match[2] ?? ""] ?? "",
			);
		},
	},
	{
		name: "assert an account dot colour",
		match:
			/^the (handoff dialog|transcript divider) shows (\S+) with a (blue|green|pink) dot$/,
		run: async ({ world, match }) => {
			const region = world.page.getByTestId(
				{
					"handoff dialog": "handoff-dialog",
					"transcript divider": "transcript-divider",
				}[match[1] ?? ""] ?? "",
			);
			await expect(
				region
					.locator(`[data-testid="account-dot"][data-account="${match[2]}"]`)
					.first(),
			).toHaveCSS(
				"background-color",
				{
					blue: "rgb(90, 169, 245)",
					green: "rgb(62, 207, 142)",
					pink: "rgb(244, 105, 196)",
				}[match[3] ?? ""] ?? "",
			);
		},
	},
	{
		name: "the daemon refuses the switch",
		match: /^the daemon refuses the switch with (.+)$/,
		run: ({ world, match }) => {
			requireRpcControl(world.page).setStubs({
				ContinueSession: () => {
					throw new WsRpcError({ message: match[1] ?? "" });
				},
			});
		},
	},
	{
		name: "press Switch and continue",
		match: /^I press Switch and continue$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			if (!rpc.stubs.ContinueSession)
				rpc.setStubs({ ContinueSession: () => ({ ok: true }) });
			await world.page.getByTestId("handoff-confirm").click();
		},
	},
	{
		name: "assert the switching ContinueSession RPC",
		match:
			/^the ContinueSession RPC switches the current session from (\S+) to (\S+)$/,
		run: async ({ world, match }) => {
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "ContinueSession",
			);
			expect(request.payload["sessionId"]).toBe(currentSessionId(world.page));
			expect(request.payload["expectedInstanceId"]).toBe(match[1]);
			expect(request.payload["instanceId"]).toBe(match[2]);
		},
	},
	{
		name: "assert an error toast",
		match: /^an error toast titled (.+) says (.+)$/,
		run: async ({ world, match }) => {
			const toast = world.page
				.getByRole("alert")
				.filter({ hasText: match[1] ?? "" });
			await expect(toast).toBeVisible();
			await expect(toast).toContainText(match[2] ?? "");
		},
	},
	{
		name: "assert the handoff dialog is gone",
		match: /^the handoff dialog is closed$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("handoff-dialog")).toHaveCount(0);
		},
	},
	{
		name: "server hands the session to another account",
		match: /^the server switches the session$/,
		run: ({ world }) => {
			const limitRecovery = {
				...limits.get(world.page),
				continued: true,
				switched: true,
			};
			limits.set(world.page, limitRecovery);
			projectLimit(world.page, limitRecovery);
		},
	},
	{
		name: "open What carried over?",
		match: /^I open What carried over\? on the transcript divider$/,
		run: async ({ world }) => {
			await world.page.getByTestId("transcript-divider-handoff").click();
		},
	},
	{
		name: "assert the read-only handoff summary",
		match: /^the handoff dialog is read-only and carries (.+)$/,
		run: async ({ world, match }) => {
			const dialog = world.page.getByTestId("handoff-dialog");
			await expect(dialog).toHaveAttribute("data-mode", "review");
			await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(
				"What carried over?",
			);
			await expect(dialog.getByTestId("handoff-message-count")).toHaveText(
				match[1] ?? "",
			);
			await expect(dialog.getByTestId("handoff-close")).toBeVisible();
			await expect(dialog.getByTestId("handoff-confirm")).toHaveCount(0);
			await expect(dialog.getByTestId("handoff-swap")).toHaveCount(0);
		},
	},
	{
		name: "assert the What carried over? link placement",
		match:
			/^the What carried over\? link sits (inline|on its own line) under the divider$/,
		run: async ({ world, match }) => {
			const divider = world.page.getByTestId("transcript-divider");
			const link = world.page.getByTestId("transcript-divider-handoff");
			await expect(link).toHaveText("What carried over?");
			if (match[1] === "inline") {
				await expect(
					divider.getByTestId("transcript-divider-handoff"),
				).toHaveCount(1);
				return;
			}
			await expect(
				divider.getByTestId("transcript-divider-handoff"),
			).toHaveCount(0);
			const [dividerBox, linkBox] = await Promise.all([
				divider.boundingBox(),
				link.boundingBox(),
			]);
			if (!dividerBox || !linkBox) throw new Error("No divider or link box");
			expect(linkBox.y).toBeGreaterThan(dividerBox.y + dividerBox.height - 4);
			expect(linkBox.x + linkBox.width / 2).toBeCloseTo(
				dividerBox.x + dividerBox.width / 2,
				0,
			);
		},
	},
	{
		name: "assert a toast",
		match: /^a toast titled (.+) says (.+)$/,
		run: async ({ world, match }) => {
			const toast = world.page
				.getByRole("status")
				.filter({ hasText: match[1] ?? "" });
			await expect(toast).toBeVisible();
			await expect(toast).toContainText(match[2] ?? "");
		},
	},
	{
		name: "assert the toast's actions",
		match: /^the toast offers (.+) at the left and (.+) at the right$/,
		run: async ({ world, match }) => {
			const actions = world.page.getByTestId("toast-action");
			await expect(actions).toHaveText([match[1] ?? "", match[2] ?? ""]);
			await expect(actions.first()).toHaveAttribute("data-kind", "primary");
			const toast = await world.page
				.getByTestId("toast")
				.filter({ has: actions.first() })
				.boundingBox();
			const right = await actions.last().boundingBox();
			if (!toast || !right) throw new Error("No toast or action box");
			expect(toast.x + toast.width - (right.x + right.width)).toBeLessThan(20);
		},
	},
	{
		name: "press a toast action",
		match: /^I press (.+) on the toast$/,
		run: async ({ world, match }) => {
			await world.page
				.getByTestId("toast-action")
				.filter({ hasText: match[1] ?? "" })
				.click();
		},
	},
	{
		name: "assert settings are open on the Usage section",
		match:
			/^settings are open on the Usage section at the usage limit settings$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("usage-settings")).toBeVisible();
			await expect(world.page.locator("#usage-limit-settings")).toBeAttached();
		},
	},
];
