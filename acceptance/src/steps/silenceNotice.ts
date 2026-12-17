import { expect, type Page } from "@playwright/test";
import type { HistoryMessageSchema } from "../../../src/lib/contracts/ws-rpc.js";
import { detailRowsOf } from "../../../test/helpers/detail-rows.js";
import { PINNED_CLOCK_MS } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	openSessionRoute,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

type Message = typeof HistoryMessageSchema.Type;

const SESSION = "sess-silence-notice";
const NOTICE_ID = "silence-12-0";
const NOTICE =
	"No response for 2 minutes. The model may be unavailable or your usage quota may be used up. Stop this turn to try a different model.";
const histories = new WeakMap<Page, Message[]>();
const notice = (page: Page) =>
	page.locator("#messages .system-notice").filter({ hasText: NOTICE });

const show = (page: Page, history: Message[]) => {
	histories.set(page, history);
	requireRpcControl(page).setDetailRows(SESSION, history.flatMap(detailRowsOf));
};

export const silenceNoticeHandlers: StepHandler[] = [
	{
		name: "seed a busy turn with its silence notice",
		match: /^a busy turn posted the 2-minute silence notice (\d+) seconds ago$/,
		run: async ({ world, match }) => {
			const at = PINNED_CLOCK_MS - Number(match[1]) * 1000;
			show(world.page, [
				{
					id: "silence-prompt",
					role: "user",
					time: { created: at - 120_000 },
					parts: [
						{
							id: "silence-prompt-text",
							type: "text",
							text: "Plan the change.",
						},
					],
				},
				{
					id: NOTICE_ID,
					role: "assistant",
					time: { created: at },
					parts: [{ id: `${NOTICE_ID}-part`, type: "notice", text: NOTICE }],
				},
			]);
			setSessionRowStatus(world.page, SESSION, "busy", {
				title: "Silence notice acceptance",
				accountId: "claude",
				updatedAt: PINNED_CLOCK_MS,
			});
			await openSessionRoute(world.page, SESSION);
		},
	},
	{
		name: "assert the silence notice is shown",
		match: /^the silence notice is shown$/,
		run: async ({ world }) => {
			await expect(notice(world.page)).toBeVisible();
		},
	},
	{
		name: "withdraw the notice with the turn's reply",
		match: /^the turn replies "(.+)" and withdraws the silence notice$/,
		run: ({ world, match }) => {
			const history = histories.get(world.page);
			if (!history) throw new Error("Silence notice turn was not seeded");
			show(world.page, [
				...history.map((message) =>
					message.id === NOTICE_ID ? { ...message, withdrawn: true } : message,
				),
				{
					id: "silence-reply",
					role: "assistant",
					parentID: "silence-prompt",
					time: { created: PINNED_CLOCK_MS - 5000 },
					parts: [
						{ id: "silence-reply-text", type: "text", text: match[1] ?? "" },
					],
				},
			]);
		},
	},
	{
		name: "assert the reply replaced the notice",
		match: /^the silence notice is not shown and the reply "(.+)" is$/,
		run: async ({ world, match }) => {
			await expect(
				world.page
					.locator("#messages")
					.getByText(match[1] ?? "", { exact: true }),
			).toBeVisible();
			await expect(notice(world.page)).toHaveCount(0);
		},
	},
	{
		name: "stop the silent turn",
		match: /^the silent turn is stopped$/,
		run: ({ world }) => {
			setSessionRowStatus(world.page, SESSION, "idle");
		},
	},
];
