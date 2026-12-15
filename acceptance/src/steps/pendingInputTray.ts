import { expect, type Page } from "@playwright/test";
import { STEER_BLOCKERS } from "../../../src/lib/contracts/stored-event.js";
import type { StepHandler } from "../runtime.js";
import {
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

/** The input id the mock gave each queued text, per page. */
const queuedIds = new WeakMap<Page, Map<string, string>>();

const sessionIdOf = (page: Page): string => {
	const sessionId = new URL(page.url()).pathname.split("/")[2];
	if (!sessionId) throw new Error("No session is open");
	return sessionId;
};

const rows = (page: Page) => page.getByTestId("pending-input-row");

export const pendingInputTrayHandlers: StepHandler[] = [
	{
		name: "assert row Run now action",
		match: /^pending-input row ([0-9]+) offers (a disabled )?Run now$/,
		run: async ({ world, match }) => {
			const action = rows(world.page)
				.nth(Number(match[1]) - 1)
				.getByRole("button", { name: "Run now", exact: true });
			await expect(action).toBeVisible();
			if (match[2]) await expect(action).toBeDisabled();
			else await expect(action).toBeEnabled();
		},
	},
	{
		name: "run a queued row now",
		match: /^I run pending-input row ([0-9]+) now$/,
		run: async ({ world, match }) => {
			requireRpcControl(world.page).setStubs({
				"input.sendNow": () => ({ ok: true }),
			});
			await rows(world.page)
				.nth(Number(match[1]) - 1)
				.getByRole("button", { name: "Run now", exact: true })
				.click();
		},
	},
	{
		name: "assert interrupt and run request",
		match: /^the daemon is asked to interrupt and run (.+)$/,
		run: async ({ world, match }) => {
			const inputId = queuedIds.get(world.page)?.get(match[1] ?? "");
			if (!inputId) throw new Error(`Nothing was queued as ${match[1]}`);
			await requireRpcControl(world.page).waitForRequest(
				(request) =>
					request.tag === "input.sendNow" &&
					request.payload["sessionId"] === sessionIdOf(world.page) &&
					request.payload["inputId"] === inputId &&
					request.payload["interrupt"] === true,
			);
		},
	},
	{
		name: "publish interrupted turn and next queued message",
		match: /^the daemon interrupts the turn and starts queued message (.+)$/,
		run: ({ world, match }) => {
			const text = match[1] ?? "";
			const inputId = queuedIds.get(world.page)?.get(text);
			if (!inputId) throw new Error(`Nothing was queued as ${text}`);
			const sessionId = sessionIdOf(world.page);
			const daemon = requireDaemonControl(world.page);
			setSessionRowStatus(world.page, sessionId, "idle");
			daemon.sendMessage({
				type: "user_message",
				sessionId,
				messageId: inputId,
				text,
			});
			daemon.sendMessage({
				type: "mock_pending_input_removed",
				sessionId,
				inputId,
			});
			setSessionRowStatus(world.page, sessionId, "busy");
		},
	},
	{
		name: "assert next user turn without steering",
		match: /^the last user turn is (.+) without a Steered label$/,
		run: async ({ world, match }) => {
			const message = world.page.locator("#messages .msg-user").last();
			await expect(message).toContainText(match[1] ?? "");
			await expect(message.getByTestId("user-message-steered")).toHaveCount(0);
		},
	},
	{
		name: "queue or steer a pending input",
		match: /^the mock daemon (queues|steers) (.+?)(?: with ([0-9]+) images?)?$/,
		run: async ({ world, match }) => {
			const text = match[2] ?? "";
			const ids = queuedIds.get(world.page) ?? new Map<string, string>();
			queuedIds.set(world.page, ids);
			const inputId = `queued-${ids.size + 1}`;
			ids.set(text, inputId);
			requireDaemonControl(world.page).sendMessage({
				type: "mock_pending_input",
				sessionId: sessionIdOf(world.page),
				inputId,
				text,
				...(match[1] === "steers" ? { state: "steering" } : {}),
				images: Array.from({ length: Number(match[3] ?? 0) }, (_, index) => ({
					attachmentHash: String(index).padStart(64, "0"),
					mime: "image/png",
				})),
			});
			await world.page
				.locator(
					`[data-testid="pending-input-row"][data-input-id="${inputId}"]`,
				)
				.waitFor({ state: "visible" });
		},
	},
	{
		name: "start a queued input",
		match: /^the queued message (.+) starts$/,
		run: async ({ world, match }) => {
			const inputId = queuedIds.get(world.page)?.get(match[1] ?? "");
			if (!inputId) throw new Error(`Nothing was queued as ${match[1]}`);
			requireDaemonControl(world.page).sendMessage({
				type: "mock_pending_input_removed",
				sessionId: sessionIdOf(world.page),
				inputId,
			});
		},
	},
	{
		name: "pause or resume the queue",
		match: /^the queue (pauses|resumes)$/,
		run: async ({ world, match }) => {
			requireDaemonControl(world.page).sendMessage({
				type: "mock_inbox",
				sessionId: sessionIdOf(world.page),
				paused: match[1] === "pauses",
			});
		},
	},
	{
		name: "assert tray paused header",
		match: /^the pending-input tray (shows|does not show) Paused$/,
		run: async ({ world, match }) => {
			const header = world.page.getByTestId("pending-input-paused");
			if (match[1] === "shows") {
				await expect(header).toContainText("Paused");
				await expect(header.getByTestId("pending-input-resume")).toHaveText(
					"Resume",
				);
			} else await expect(header).toHaveCount(0);
		},
	},
	{
		name: "assert tray row actions",
		match: /^pending-input row ([0-9]+) offers Edit and Remove$/,
		run: async ({ world, match }) => {
			const row = rows(world.page).nth(Number(match[1]) - 1);
			await expect(row.getByTestId("pending-input-edit")).toBeVisible();
			await expect(row.getByTestId("pending-input-remove")).toBeVisible();
		},
	},
	{
		name: "assert tray hidden",
		match: /^the pending-input tray is not visible$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("pending-input-tray")).toHaveCount(0);
		},
	},
	{
		name: "assert tray row count",
		match: /^the pending-input tray has ([0-9]+) rows?$/,
		run: async ({ world, match }) => {
			await expect(rows(world.page)).toHaveCount(Number(match[1]));
		},
	},
	{
		name: "assert tray row text",
		match: /^pending-input row ([0-9]+) reads (.+)$/,
		run: async ({ world, match }) => {
			const row = rows(world.page).nth(Number(match[1]) - 1);
			await expect(row.getByTestId("pending-input-text")).toHaveText(
				match[2] ?? "",
			);
			await expect(row.getByTestId("pending-input-state")).toHaveText("Queued");
		},
	},
	{
		name: "assert tray row images",
		match: /^pending-input row ([0-9]+) shows (no images|[0-9]+ images?)$/,
		run: async ({ world, match }) => {
			const images = rows(world.page)
				.nth(Number(match[1]) - 1)
				.getByTestId("pending-input-images");
			if (match[2] === "no images") await expect(images).toHaveCount(0);
			else await expect(images).toHaveAccessibleName(match[2] ?? "");
		},
	},
	{
		name: "assert send button label",
		match: /^the send button reads (Send|Queue message)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#send")).toHaveAccessibleName(
				match[1] ?? "",
			);
		},
	},
	{
		name: "open session goes idle",
		match: /^the open session goes idle$/,
		run: async ({ world }) => {
			requireDaemonControl(world.page).sendMessage({
				type: "status",
				status: "idle",
				sessionId: sessionIdOf(world.page),
			});
			await world.page.locator("#stop").waitFor({ state: "hidden" });
		},
	},
	{
		name: "assert steering or queued row",
		match: /^pending-input row ([0-9]+) is (Steering|Queued) (.+)$/,
		run: async ({ world, match }) => {
			const row = rows(world.page).nth(Number(match[1]) - 1);
			await expect(row.getByTestId("pending-input-text")).toHaveText(
				match[3] ?? "",
			);
			await expect(row.getByTestId("pending-input-state")).toHaveText(
				match[2] ?? "",
			);
			await expect(row.getByTestId("pending-input-steer")).toHaveCount(
				match[2] === "Steering" ? 0 : 1,
			);
		},
	},
	{
		name: "assert no transcript error notice",
		match: /^the transcript shows no error notice$/,
		run: async ({ world }) => {
			await expect(
				world.page.locator("#messages").getByTestId("system-error-notice"),
			).toHaveCount(0);
		},
	},
	{
		name: "assert row Steer action",
		match: /^pending-input row ([0-9]+) offers (an enabled|a disabled) Steer$/,
		run: async ({ world, match }) => {
			const steer = rows(world.page)
				.nth(Number(match[1]) - 1)
				.getByTestId("pending-input-steer");
			await expect(steer).toHaveText("Steer");
			if (match[2] === "an enabled") await expect(steer).toBeEnabled();
			else await expect(steer).toBeDisabled();
		},
	},
	{
		name: "hover row Steer for its tooltip",
		match: /^hovering Steer on row ([0-9]+) explains (.+)$/,
		run: async ({ world, match }) => {
			await rows(world.page)
				.nth(Number(match[1]) - 1)
				.getByTestId("pending-input-steer")
				.hover({ force: true });
			await expect(world.page.getByRole("tooltip")).toHaveText(match[2] ?? "", {
				timeout: 3000,
			});
			await expect
				.poll(async () => {
					const tooltip = await world.page.getByRole("tooltip").boundingBox();
					const text = await rows(world.page)
						.nth(Number(match[1]) - 1)
						.getByTestId("pending-input-text")
						.boundingBox();
					return (
						tooltip !== null &&
						text !== null &&
						tooltip.y + tooltip.height <= text.y
					);
				})
				.toBe(true);
		},
	},
	{
		name: "open a prompt",
		match: /^a prompt opens in the running turn$/,
		run: async ({ world }) => {
			requireDaemonControl(world.page).sendMessage({
				type: "mock_inbox",
				sessionId: sessionIdOf(world.page),
				steer: "prompt_open",
			});
		},
	},
	{
		name: "refuse steers",
		match: /^the daemon refuses steers with ([a-z_]+)$/,
		run: async ({ world, match }) => {
			const reason = STEER_BLOCKERS.find((reason) => reason === match[1]);
			if (!reason) throw new Error(`Unknown steer refusal: ${match[1]}`);
			requireRpcControl(world.page).setStubs({
				"input.submit": () => ({ ok: false, reason }),
			});
		},
	},
	{
		name: "steer the composer draft",
		match:
			/^I steer the composer message with (a modified click|the keyboard)$/,
		run: async ({ world, match }) => {
			if (match[1] === "the keyboard")
				await world.page.locator("#input").press("ControlOrMeta+Enter");
			else
				await world.page
					.locator("#send")
					.click({ modifiers: ["ControlOrMeta"] });
		},
	},
	{
		name: "assert steer request",
		match: /^the daemon is asked to steer (.+)$/,
		run: async ({ world, match }) => {
			await requireRpcControl(world.page).waitForRequest(
				(request) =>
					request.tag === "input.submit" &&
					request.payload["text"] === match[1] &&
					request.payload["delivery"] === "steer",
			);
		},
	},
	{
		name: "assert steer refusal notice",
		match: /^the composer says Not steered\. (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("composer-steer-refused")).toHaveText(
				`Not steered. ${match[1] ?? ""}`,
			);
			await expect(
				world.page.getByTestId("composer-steer-refused"),
			).toHaveAttribute("data-composer-tab");
			await expect
				.poll(async () => {
					const notice = await world.page
						.getByTestId("composer-steer-refused")
						.boundingBox();
					const composer = await world.page.locator("#input-row").boundingBox();
					return (
						notice !== null &&
						composer !== null &&
						Math.abs(notice.y + notice.height - composer.y) <= 1
					);
				})
				.toBe(true);
		},
	},
	{
		name: "assert composer draft",
		match: /^the composer still holds (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#input")).toHaveValue(match[1] ?? "");
		},
	},
	{
		name: "assert send and stop titles",
		match: /^the (send|stop) button title reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator(`#${match[1]}`)).toHaveAttribute(
				"title",
				match[2] ?? "",
			);
		},
	},
	{
		name: "deliver a steered user message",
		match: /^the transcript receives the steered message (.+)$/,
		run: async ({ world, match }) => {
			requireDaemonControl(world.page).sendMessage({
				type: "user_message",
				sessionId: sessionIdOf(world.page),
				text: match[1],
				steered: true,
			});
		},
	},
	{
		name: "assert steered label",
		match: /^the last user message is labelled Steered$/,
		run: async ({ world }) => {
			await expect(
				world.page
					.locator("#messages .msg-user")
					.last()
					.getByTestId("user-message-steered"),
			).toHaveText("Steered");
		},
	},
];
