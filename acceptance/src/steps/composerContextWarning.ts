import { expect } from "@playwright/test";
import { rowActivity } from "../../../test/e2e/helpers/rpc-mock.js";
import {
	chooseSettingsOption,
	closeSettings,
} from "../../../test/e2e/helpers/settings.js";
import type { StepHandler } from "../runtime.js";
import {
	mockInstances,
	openModelPicker,
	requireDaemonControl,
	requireRpcControl,
} from "./shared.js";

export const composerContextWarningHandlers: StepHandler[] = [
	{
		name: "assert context warning fused tab",
		match: /^the context warning is an inset tab fused to the composer$/,
		run: async ({ world }) => {
			const warning = world.page.getByTestId("composer-context-warning");
			await expect(warning).toHaveAttribute("data-composer-tab");
			await expect(warning.locator("svg.lucide-gauge")).toBeVisible();
			await expect(
				warning.getByRole("button", { name: "Dismiss context warning" }),
			).toBeVisible();
			await expect
				.poll(async () => {
					const tab = await warning.boundingBox();
					const composer = await world.page.locator("#input-row").boundingBox();
					if (!tab || !composer) return false;
					return (
						tab.x > composer.x &&
						tab.x + tab.width < composer.x + composer.width &&
						Math.abs(tab.y + tab.height - composer.y) <= 1
					);
				})
				.toBe(true);
			await expect(warning).toHaveCSS("border-bottom-left-radius", "0px");
			await expect(warning).toHaveCSS("border-bottom-right-radius", "0px");
		},
	},

	{
		name: "choose composer context warning threshold",
		match:
			/^I choose (60|70|80|90|Never|default) for composer context warnings$/,
		run: async ({ world, match }) => {
			const threshold = match[1] ?? "default";
			const control = world.page.getByTestId(
				"settings-composer-context-warning",
			);
			const value = threshold === "default" ? "80" : threshold.toLowerCase();
			if (threshold !== "default")
				await chooseSettingsOption(world.page, control, value);
			await expect(control).toHaveAttribute("data-value", value);
			await closeSettings(world.page);
			await expect(world.page.locator("#settings-panel")).toBeHidden();
		},
	},
	{
		name: "report context usage through mock daemon transcript",
		match: /^the mock daemon reports context ([0-9]+(?:\.[0-9]+)?) percent$/,
		run: async ({ world, match }) => {
			const percent = Number(match[1]);
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Context usage requires an open session");
			// Usage reaches the composer through the durable detail feed, not a raw result.
			requireDaemonControl(world.page).sendMessage({
				type: "mock_transcript_snapshot",
				sessionId,
				history: {
					messages: [
						{
							id: "context-warning-turn",
							role: "assistant",
							time: { created: 1_000, completed: 2_000 },
							parts: [],
							tokens: {
								input: (percent / 100) * 200_000,
								output: 0,
								cache: { read: 0, write: 0 },
								context_window: 200_000,
							},
						},
					],
					hasMore: false,
				},
			});
			// Wait for the actual percent before asserting that a warning is absent.
			await openModelPicker(world.page);
			await expect(world.page.getByTestId("picker-context-usage")).toHaveText(
				`${Math.round(percent)}% used`,
			);
			await world.page.keyboard.press("Escape");
			await expect(world.page.locator("#model-picker")).toHaveCount(0);
			// Escape hands keyboard focus back to the chip; its ring is not part
			// of the state under test and would land in the visual baselines.
			await world.page.evaluate(() =>
				(document.activeElement as HTMLElement | null)?.blur(),
			);
		},
	},
	{
		name: "assert composer context warning visibility",
		match: /^the composer context warning is (visible|not visible)$/,
		run: async ({ world, match }) => {
			const warning = world.page.getByTestId("composer-context-warning");
			if (match[1] === "visible") await expect(warning).toBeVisible();
			else await expect(warning).toBeHidden();
		},
	},
	{
		name: "assert composer context warning copy",
		match: /^the composer context warning reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId("composer-context-warning"),
			).toContainText(match[1] ?? "");
		},
	},
	{
		name: "assert context usage warning flag",
		match: /^the (Words row|picker) context usage is (warned|not warned)$/,
		run: async ({ world, match }) => {
			const usage = world.page.getByTestId(
				match[1] === "Words row"
					? "composer-word-context-usage"
					: "picker-context-usage",
			);
			await expect(usage).toBeVisible();
			if (match[2] === "warned")
				await expect(usage).toHaveAttribute("data-warning", "true");
			else await expect(usage).not.toHaveAttribute("data-warning", /.*/);
		},
	},
	{
		name: "press composer Compact action",
		match: /^I press Compact in the composer context warning$/,
		run: async ({ world }) => {
			await world.page.getByTestId("composer-context-compact").click();
		},
	},
	{
		name: "assert Compact RPC text and current session",
		match: /^the Compact RPC sends exactly \/compact for the current session$/,
		run: async ({ world }) => {
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Compact requires an open session");
			const request = await requireRpcControl(world.page).waitForRequest(
				(candidate) => candidate.tag === "input.submit",
			);
			await expect(request.payload["text"]).toBe("/compact");
			await expect(request.payload["sessionId"]).toBe(sessionId);
		},
	},
	{
		name: "replay current session compaction state",
		match:
			/^the mock daemon (starts|fails|completes) compaction for the current session( with unreported token usage)?$/,
		run: async ({ world, match }) => {
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Compaction requires an open session");
			const state =
				match[1] === "starts"
					? "started"
					: match[1] === "fails"
						? "failed"
						: "completed";
			// A compaction in progress rides the shell row; its outcome is a
			// projected transcript message (ni8.33).
			const rpc = requireRpcControl(world.page);
			const { compacting: _, ...row } = (rpc.shellRows?.find(
				(candidate) => (candidate as { id?: string }).id === sessionId,
			) ?? { title: sessionId, status: "idle" }) as Record<string, unknown>;
			rpc.upsertShellRow({
				...row,
				id: sessionId,
				status: state === "started" ? "busy" : "idle",
				activity: rowActivity(state === "started"),
				...(state === "started" ? { compacting: "Compacting…" } : {}),
			});
			if (state === "started") return;
			const instanceId = await world.page
				.getByTestId(
					/^(model-picker-trigger|composer-word-model|composer-words-sheet-trigger)$/,
				)
				.first()
				.getAttribute("data-instance-id");
			requireDaemonControl(world.page).sendMessage({
				type: "compaction",
				provider:
					mockInstances
						.get(world.page)
						?.find((instance) => instance["id"] === instanceId)?.["driver"] ??
					"opencode",
				sessionId,
				state,
				detail:
					state === "failed" ? "Compaction failed." : "Context compacted.",
				...(state === "completed" && !match[2]
					? { preTokens: 170_000, postTokens: 164_000 }
					: {}),
			});
			// The summary's completed assistant message (or error) also ends
			// the provider turn and advances the session's turn-end metadata.
			requireDaemonControl(world.page).sendMessage({
				type: "done",
				sessionId,
				code: state === "failed" ? 1 : 0,
			});
		},
	},
	{
		name: "assert transcript Compacting rule",
		match: /^the transcript has a Compacting context rule$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("turn-opening-compacting"),
			).toBeVisible();
			await expect(world.page.locator("#messages .system-notice")).toHaveCount(
				0,
			);
		},
	},
	{
		name: "assert composer has a Compact action",
		match: /^the composer Compact action is present$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("composer-context-compact"),
			).toBeVisible();
		},
	},
	{
		name: "assert compaction busy state",
		match: /^the composer is (busy|idle) after compaction$/,
		run: async ({ world, match }) => {
			const stop = world.page.locator("#stop");
			if (match[1] === "busy") await expect(stop).toBeVisible();
			else await expect(stop).toBeHidden();
		},
	},
	{
		name: "assert context usage after compaction",
		match:
			/^the picker (?:shows context usage ([0-9]+) percent|hides context usage)$/,
		run: async ({ world, match }) => {
			await openModelPicker(world.page);
			const usage = world.page.getByTestId("picker-context-usage");
			// The picker omits the usage label at 0%, so a cleared gauge reads as hidden.
			if (match[1] === undefined) {
				await expect(world.page.locator("#model-picker")).toBeVisible();
				await expect(usage).toHaveCount(0);
			} else {
				await expect(usage).toHaveText(`${match[1]}% used`);
			}
			await world.page.keyboard.press("Escape");
			await expect(world.page.locator("#model-picker")).toHaveCount(0);
		},
	},
];
