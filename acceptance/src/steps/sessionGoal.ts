import { expect, type Page } from "@playwright/test";
import type { SessionGoalChangedPayload } from "../../../src/lib/contracts/stored-event.js";
import type { StepHandler } from "../runtime.js";
import {
	requireDaemonControl,
	requireRpcControl,
	setSessionRowStatus,
} from "./shared.js";

const goals = new WeakMap<Page, SessionGoalChangedPayload>();

export const sessionGoalHandlers: StepHandler[] = [
	{
		name: "Claude sets a session goal",
		match: /^Claude sets the goal (.+)$/,
		run: async ({ world, match }) => {
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("No session is open");
			const facts: SessionGoalChangedPayload = {
				sessionId,
				goal: {
					condition: match[1] ?? "",
					iterations: 0,
					setAt: await world.page.evaluate(() => Date.now()),
					tokensAtStart: 0,
				},
			};
			goals.set(world.page, facts);
			const daemon = requireDaemonControl(world.page);
			setSessionRowStatus(world.page, sessionId, "busy", { goalState: facts });
			daemon.sendMessage({ type: "session.goal_changed", ...facts });
		},
	},
	{
		name: "Claude reports a goal check",
		match: /^Claude reports the goal check (.+)$/,
		run: async ({ world, match }) => {
			const previous = goals.get(world.page);
			if (!previous?.goal) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload = {
				sessionId: previous.sessionId,
				goal: {
					...previous.goal,
					iterations: previous.goal.iterations + 1,
					lastReason: match[1] ?? "",
				},
			};
			goals.set(world.page, facts);
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "Claude is idle",
		match: /^Claude is idle$/,
		run: async ({ world }) => {
			const facts = goals.get(world.page);
			if (!facts) throw new Error("No goal was set");
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
			});
		},
	},
	{
		name: "goal idle before its next check result",
		match: /^the goal is idle before its next check result$/,
		run: async ({ world }) => {
			const previous = goals.get(world.page);
			if (!previous?.goal) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload = {
				sessionId: previous.sessionId,
				goal: { ...previous.goal, iterations: 2, lastReason: undefined },
			};
			goals.set(world.page, facts);
			const daemon = requireDaemonControl(world.page);
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
			});
			daemon.sendMessage({ type: "session.goal_changed", ...facts });
		},
	},
	{
		name: "Claude pauses the goal",
		match: /^Claude pauses the goal with the reason (.+)$/,
		run: async ({ world, match }) => {
			const previous = goals.get(world.page);
			if (!previous?.goal) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload = {
				...previous,
				pausedReason: match[1] ?? "",
			};
			goals.set(world.page, facts);
			const daemon = requireDaemonControl(world.page);
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
			});
			daemon.sendMessage({ type: "session.goal_changed", ...facts });
		},
	},
	{
		name: "goal is met with a reason",
		match: /^the goal is met with the reason (.+)$/,
		run: async ({ world, match }) => {
			const previous = goals.get(world.page);
			if (!previous?.goal) throw new Error("No goal was set");
			const endedAt = await world.page.evaluate(() => Date.now());
			const facts: SessionGoalChangedPayload = {
				sessionId: previous.sessionId,
				goal: null,
				ended: "met",
				endedGoal: {
					...previous.goal,
					setAt: endedAt - 41 * 60_000,
					iterations: 7,
					lastReason: match[1] ?? "",
				},
				endedAt,
			};
			goals.set(world.page, facts);
			const daemon = requireDaemonControl(world.page);
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
			});
			daemon.sendMessage({ type: "session.goal_changed", ...facts });
		},
	},
	{
		name: "Claude clears the session goal",
		match: /^Claude clears the goal$/,
		run: async ({ world }) => {
			const previous = goals.get(world.page);
			if (!previous) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload = {
				sessionId: previous.sessionId,
				goal: null,
				ended: "cleared",
				...(previous.goal ? { endedGoal: previous.goal } : {}),
				endedAt: await world.page.evaluate(() => Date.now()),
			};
			goals.set(world.page, facts);
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "session reports the goal action's send",
		match:
			/^the session reports the goal (clear|pause|resume|set to .+) (Sent|Queued|Unconfirmed|failed)$/,
		run: async ({ world, match }) => {
			const facts = goals.get(world.page);
			if (!facts?.goal) throw new Error("No goal was set");
			const action = match[1]?.startsWith("set to ")
				? { kind: "set", condition: match[1].slice("set to ".length) }
				: { kind: match[1] };
			const goalPhase =
				match[2] === "failed"
					? {
							tag: "Confirmed",
							status: { tag: "Active", condition: facts.goal.condition },
							failed: { action, code: "delivery_failed" },
						}
					: { tag: "Pending", action, send: match[2] };
			setSessionRowStatus(world.page, facts.sessionId, "busy", {
				goalState: facts,
				goalPhase,
			});
		},
	},
	{
		name: "Claude confirms the goal clear",
		match: /^Claude confirms the goal clear$/,
		run: async ({ world }) => {
			const previous = goals.get(world.page);
			if (!previous) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload = {
				sessionId: previous.sessionId,
				goal: null,
				ended: "cleared",
				...(previous.goal ? { endedGoal: previous.goal } : {}),
				endedAt: await world.page.evaluate(() => Date.now()),
			};
			goals.set(world.page, facts);
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
				goalPhase: undefined,
			});
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "assert pending goal bar",
		match: /^the pending goal bar reads (.+?)(?: and offers (Stop|Retry))?$/,
		run: async ({ world, match }) => {
			const bar = world.page.getByTestId("composer-goal-pending");
			await expect(bar.getByTestId("composer-goal-pending-text")).toHaveText(
				match[1] ?? "",
			);
			const offered = bar.getByRole("button", {
				name: match[2] ?? "",
				exact: true,
			});
			if (match[2]) await expect(offered).toBeVisible();
			for (const other of ["Stop", "Retry"].filter((name) => name !== match[2]))
				await expect(
					bar.getByRole("button", { name: other, exact: true }),
				).toHaveCount(0);
		},
	},
	{
		name: "goal applied while the turn finishes",
		// 12A: Codex applied the pause or clear with its turn still running.
		match: /^Codex (pauses|clears) the goal while its turn finishes$/,
		run: async ({ world, match }) => {
			const previous = goals.get(world.page);
			if (!previous?.goal) throw new Error("No goal was set");
			const facts: SessionGoalChangedPayload =
				match[1] === "pauses"
					? {
							...previous,
							pausedReason: "Goal paused",
							turnFinishing: true,
						}
					: {
							sessionId: previous.sessionId,
							goal: null,
							ended: "cleared",
							endedGoal: previous.goal,
							endedAt: await world.page.evaluate(() => Date.now()),
							turnFinishing: true,
						};
			goals.set(world.page, facts);
			setSessionRowStatus(world.page, facts.sessionId, "busy", {
				goalState: facts,
				goalPhase: undefined,
			});
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "turn ends after the goal note",
		match: /^Codex's turn ends$/,
		run: async ({ world }) => {
			const previous = goals.get(world.page);
			if (!previous) throw new Error("No goal was set");
			const { turnFinishing: _note, ...facts } = previous;
			goals.set(world.page, facts);
			setSessionRowStatus(world.page, facts.sessionId, "idle", {
				goalState: facts,
			});
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "assert goal finishing note",
		match: /^the goal note reads (.+) and offers Stop$/,
		run: async ({ world, match }) => {
			const note = world.page.getByTestId("composer-goal-finishing");
			await expect(note.getByTestId("composer-goal-finishing-text")).toHaveText(
				match[1] ?? "",
			);
			await expect(
				note.getByRole("button", { name: "Stop", exact: true }),
			).toBeVisible();
		},
	},
	{
		name: "press Stop in the goal note",
		match: /^I press Stop in the goal note$/,
		run: async ({ world }) => {
			await world.page
				.getByTestId("composer-goal-finishing")
				.getByRole("button", { name: "Stop", exact: true })
				.click();
		},
	},
	{
		name: "assert goal finishing note absent",
		match: /^the goal note is not rendered$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("composer-goal-finishing"),
			).toHaveCount(0);
		},
	},
	{
		name: "assert pending goal bar absent",
		match: /^the pending goal bar is not rendered$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("composer-goal-pending")).toHaveCount(
				0,
			);
		},
	},
	{
		name: "press pending goal bar action",
		match: /^I press (Stop|Retry) in the pending goal bar$/,
		run: async ({ world, match }) => {
			await world.page
				.getByTestId("composer-goal-pending")
				.getByRole("button", { name: match[1] ?? "", exact: true })
				.click();
		},
	},
	{
		name: "assert goal browser action",
		match:
			/^the mock daemon received (\d+) (SetGoal|ClearGoal|PauseGoal|ResumeGoal) actions?(?: for (.+))? with distinct command ids and no goal chat message$/,
		run: async ({ world, match }) => {
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			const rpc = requireRpcControl(world.page);
			const count = Number(match[1]);
			const actions = () =>
				rpc.getRequests().filter((request) => request.tag === match[2]);
			await expect.poll(() => actions().length).toBe(count);
			for (const { payload } of actions()) {
				expect(payload["sessionId"]).toBe(sessionId);
				if (match[3]) expect(payload["condition"]).toBe(match[3]);
			}
			expect(
				new Set(actions().map(({ payload }) => payload["commandId"])).size,
			).toBe(count);
			expect(
				rpc.getRequests().filter(
					({ tag, payload }) =>
						tag === "input.submit" &&
						// 8.6: a native Resume sends status active only, never a host "Continue." turn.
						/^([/$]goal\b|Continue\.$)/.test(String(payload["text"])),
				),
			).toEqual([]);
		},
	},
	{
		name: "assert stop without a goal action",
		match: /^the mock daemon received a stop and no further goal action$/,
		run: async ({ world }) => {
			const rpc = requireRpcControl(world.page);
			const before = rpc
				.getRequests()
				.filter(({ tag }) => tag === "SetGoal" || tag === "ClearGoal").length;
			await rpc.waitForRequest(({ tag }) => tag === "CancelSession");
			expect(
				rpc
					.getRequests()
					.filter(({ tag }) => tag === "SetGoal" || tag === "ClearGoal"),
			).toHaveLength(before);
		},
	},
	{
		name: "assert session goal subtitle",
		match: /^the (amber )?session goal subtitle reads (.+)$/,
		run: async ({ world, match }) => {
			const subtitle = world.page.getByTestId("session-goal-subtitle");
			// Desktop sets the label and the condition as separate flex items, so
			// the space before the separator is layout, not text.
			const parts = (match[2] ?? "")
				.split(/\s*·\s*/)
				.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			await expect(subtitle).toHaveText(
				new RegExp(`^\\s*${parts.join("\\s*·\\s*")}\\s*$`),
			);
			// The tone follows the shell row, which arrives on its own socket,
			// so the text can settle before the colour does.
			const read = () =>
				subtitle.evaluate((el, amber) => {
					const style = getComputedStyle(el);
					const expected = new Option().style;
					const label = el.textContent?.trim() ?? "";
					const token = amber
						? "--color-status-amber"
						: label.startsWith("Goal met")
							? "--color-status-green"
							: "--color-status-goal";
					expected.color = style.getPropertyValue(token);
					const text = el.querySelector("b + span");
					return {
						color: style.color,
						tone: expected.color,
						icon: el.querySelector("svg") !== null,
						ellipsis: text ? getComputedStyle(text).textOverflow : null,
					};
				}, match[1] !== undefined);
			await expect
				.poll(async () => {
					const { color, tone } = await read();
					return color === tone ? "toned" : `${color} is not ${tone}`;
				})
				.toBe("toned");
			const presentation = await read();
			expect(presentation.icon).toBe(true);
			expect(presentation.ellipsis).toBe("ellipsis");
			const titleBox = await world.page
				.getByTestId("session-bar-title")
				.boundingBox();
			const subtitleBox = await subtitle.boundingBox();
			if (
				!titleBox ||
				!subtitleBox ||
				subtitleBox.y < titleBox.y + titleBox.height - 1
			)
				throw new Error("Goal subtitle is not below the session title");
		},
	},
	{
		name: "assert goal composer border",
		match: /^the composer has a (violet|dashed violet|normal) goal border$/,
		run: async ({ world, match }) => {
			await expect
				.poll(() =>
					world.page.locator("#input-row").evaluate((el, kind) => {
						// The frame draws the goal as an outline around the box.
						const style = getComputedStyle(el);
						const probe = document.createElement("span");
						probe.style.color = "var(--color-status-goal)";
						el.append(probe);
						const color = getComputedStyle(probe).color;
						probe.remove();
						if (kind === "normal") return style.outlineColor !== color;
						return (
							style.outlineColor === color &&
							style.outlineStyle ===
								(kind === "dashed violet" ? "dashed" : "solid")
						);
					}, match[1]),
				)
				.toBe(true);
		},
	},
	{
		name: "assert session goal has no running glyph",
		match: /^the session goal subtitle has no running glyph$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("session-goal-subtitle"),
			).toBeVisible();
			await expect(
				world.page
					.getByTestId("session-goal-subtitle")
					.locator('[data-flow-glyph="running"]'),
			).toHaveCount(0);
		},
	},
	{
		name: "assert composer has no checking goal line",
		match: /^the composer shows no checking goal line$/,
		run: async ({ world }) => {
			await expect(world.page.locator("#input")).toBeVisible();
			await expect(world.page.getByText("Checking goal")).toHaveCount(0);
		},
	},
	{
		name: "assert composer omits text",
		match: /^the composer does not include (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#input-row")).not.toContainText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert pause reason title",
		match: /^the session goal pause title includes (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId("session-goal-subtitle"),
			).toHaveAttribute("title", expect.stringContaining(match[1] ?? ""));
		},
	},
	{
		name: "assert met goal bar",
		match: /^the met goal bar reads (.+) and ends (.+)$/,
		run: async ({ world, match }) => {
			const bar = world.page.getByTestId("composer-goal-met");
			// The headline names the goal; the small line under it carries the check time and tally.
			const [head, tail] = [match[1] ?? "", match[2] ?? ""].map((part) =>
				part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
			);
			await expect(bar.locator(":scope > div")).toHaveText(
				new RegExp(`^${head}\\s*Checked .+${tail}$`),
			);
			await expect(
				bar.getByRole("button", { name: "Dismiss", exact: true }),
			).toBeVisible();
			await expect(
				bar.getByRole("button", { name: "Details", exact: true }),
			).toBeVisible();
		},
	},
	{
		name: "dismiss met goal bar",
		match: /^I dismiss the met goal bar$/,
		run: async ({ world }) => {
			await world.page
				.getByTestId("composer-goal-met")
				.getByRole("button", { name: "Dismiss", exact: true })
				.click();
		},
	},
	{
		name: "assert dismissed goal outcome",
		match: /^the met goal bar and subtitle are not rendered$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("composer-goal-met")).toHaveCount(0);
			await expect(world.page.getByTestId("session-goal-subtitle")).toHaveCount(
				0,
			);
		},
	},
	{
		name: "replay stored goal after reload",
		match: /^the stored goal is replayed after a reload$/,
		run: async ({ world }) => {
			const facts = goals.get(world.page);
			if (!facts) throw new Error("No goal was set");
			// Preserve the stored goal on its session row so the RPC shell
			// snapshot after reload cannot clear it.
			const rpc = requireRpcControl(world.page);
			rpc.setShellRows(
				(rpc.shellRows ?? []).map((row) =>
					(row as { id?: string }).id === facts.sessionId
						? { ...(row as object), goalState: facts }
						: row,
				),
			);
			await world.page.reload();
			await expect(world.page.locator("#input")).toBeVisible();
			requireDaemonControl(world.page).sendMessage({
				type: "session.goal_changed",
				...facts,
			});
		},
	},
	{
		name: "assert cleared goal bar",
		match: /^the cleared goal bar offers Undo$/,
		run: async ({ world }) => {
			const bar = world.page.getByTestId("composer-goal-cleared");
			await expect(
				bar.getByText("Goal cleared", { exact: true }),
			).toBeVisible();
			await expect(
				bar.getByRole("button", { name: "Undo", exact: true }),
			).toBeEnabled();
		},
	},
	{
		name: "undo cleared goal",
		match: /^I click Undo for the cleared goal$/,
		run: async ({ world }) => {
			await world.page
				.getByTestId("composer-goal-cleared")
				.getByRole("button", { name: "Undo", exact: true })
				.click();
		},
	},
	{
		name: "assert cleared goal bar absent",
		match: /^the cleared goal bar is not rendered$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("composer-goal-cleared")).toHaveCount(
				0,
			);
		},
	},
	{
		name: "assert preserved composer draft",
		match: /^the composer draft still reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.locator("#input")).toHaveValue(match[1] ?? "");
		},
	},
	{
		name: "assert goal transcript notice",
		match: /^the goal transcript notice reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("session-goal-notice")).toHaveText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "assert goal subtitle and notice absent",
		match: /^no session goal subtitle or transcript notice is rendered$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("session-goal-subtitle")).toHaveCount(
				0,
			);
			await expect(world.page.getByTestId("session-goal-notice")).toHaveCount(
				0,
			);
		},
	},
];
