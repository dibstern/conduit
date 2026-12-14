import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, fireEvent, fn, within } from "storybook/test";
import { required } from "../../stories/dom.js";
import {
	mockForkSession,
	mockSession,
	mockSessionDoneUnread,
	mockSessionFailed,
	mockSessionIdle,
	mockSessionLongTitle,
	mockSessionNeedsApproval,
	mockSessionNeedsReply,
	mockSessionProcessing,
} from "../../stories/mocks.js";
import SessionItemWithContextMenu from "./__fixtures__/SessionItemWithContextMenu.svelte";
import SessionItem from "./SessionItem.svelte";

const meta = {
	title: "Session/SessionItem",
	component: SessionItem,
	tags: ["autodocs"],
	args: {
		oncontextmenu: fn(),
		onrenameend: fn(),
	},
} satisfies Meta<typeof SessionItem>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Inactive: Story = {
	args: {
		session: mockSession,
		active: false,
	},
};

export const Active: Story = {
	args: {
		session: mockSession,
		active: true,
	},
};

export const ArchivedSearchResult: Story = {
	args: {
		session: { ...mockSessionIdle, archivedAt: Date.now() - 86_400_000 },
		active: false,
	},
	play: async ({ canvasElement }) => {
		const badge = within(canvasElement).getByTestId("session-archived-badge");
		await expect(badge).toHaveTextContent("Archived");
		await expect(getComputedStyle(badge).borderWidth).toBe("0px");
		await expect(getComputedStyle(badge).color).toBe(
			getComputedStyle(
				canvasElement.querySelector(".session-item-meta") as HTMLElement,
			).color,
		);
	},
};

export const Processing: Story = {
	args: {
		session: mockSessionProcessing,
		active: true,
	},
};

// A blocked approval shows its word and leads the row name with the spoken state.
export const NeedsApproval: Story = {
	args: {
		session: mockSessionNeedsApproval,
		active: false,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText("Approve")).toBeVisible();
		await expect(
			canvas.getByLabelText(/^Needs approval,/),
		).toHaveAccessibleName(/^Needs approval,/);
	},
};

// A waiting question shows its reply word and leads the row name with the spoken state.
export const NeedsReply: Story = {
	args: {
		session: mockSessionNeedsReply,
		active: false,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText("Reply")).toBeVisible();
		await expect(canvas.getByLabelText(/^Needs reply,/)).toHaveAccessibleName(
			/^Needs reply,/,
		);
	},
};

// A failed session shows its failure word and leads the row name with the spoken state.
export const Failed: Story = {
	args: {
		session: mockSessionFailed,
		active: false,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByText("Failed")).toBeVisible();
		await expect(canvas.getByLabelText(/^Failed,/)).toHaveAccessibleName(
			/^Failed,/,
		);
	},
};

// A completed unread session uses the unread glyph and a compact age.
export const DoneUnread: Story = {
	args: {
		session: mockSessionDoneUnread,
		active: false,
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByTestId("session-unread-dot")).toBeVisible();
		await expect(canvas.getByLabelText(/^Done, unread,/)).toHaveAccessibleName(
			/^Done, unread,/,
		);
	},
};

// A quiet idle session shows no state at all.
export const Idle: Story = {
	args: {
		session: mockSessionIdle,
		active: false,
	},
	play: async ({ canvasElement }) => {
		const row = within(canvasElement).getByLabelText(
			/^Plan documentation cleanup,/,
		);
		await expect(row.querySelector(".session-item-status")).toBeNull();
		await expect(row.querySelector(".session-status-glyph")).toBeNull();
	},
};

export const LongTitle: Story = {
	args: {
		session: mockSessionLongTitle,
		active: false,
	},
};

// The branch is a git icon at the bottom right, named by its label.
export const WithBranch: Story = {
	args: {
		session: mockSession,
		active: false,
		projectLabel: "Conduit",
		branch: "feature/workspace",
	},
	play: async ({ canvasElement }) => {
		const git = within(canvasElement).getByTestId("session-git");
		await expect(git).toHaveAttribute("data-kind", "branch");
		await expect(git).toHaveAccessibleName("feature/workspace");
	},
};

// A worktree session swaps the branch icon for a folder icon.
export const WithWorktree: Story = {
	args: {
		session: mockSession,
		active: false,
		projectLabel: "Conduit",
		branch: "feature/workspace",
		worktreePath: "/worktrees/workspace",
	},
	play: async ({ canvasElement }) => {
		const git = within(canvasElement).getByTestId("session-git");
		await expect(git).toHaveAttribute("data-kind", "worktree");
		await expect(git).toHaveAccessibleName(
			"Worktree: /worktrees/workspace (feature/workspace)",
		);
	},
};

export const WithCheckoutProject: Story = {
	name: "Checkout project and branch",
	args: {
		session: {
			...mockSessionProcessing,
			id: "repository-main-checkout",
			title: "Review API changes",
		},
		active: false,
		projectLabel: "Main checkout",
		branch: "main",
	},
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByTestId("session-git"),
		).toHaveAccessibleName("main");
		await expect(
			within(canvasElement).getByText("Main checkout"),
		).toBeVisible();
	},
};

export const WithProject: Story = {
	name: "Project title",
	args: {
		session: {
			...mockSessionIdle,
			id: "repository-only-project",
			title: "Plan release notes",
		},
		active: true,
		projectLabel: "myapp",
	},
	play: async ({ canvasElement }) => {
		await expect(within(canvasElement).getByText("myapp")).toBeVisible();
	},
};

// A pinned row appends the pin glyph after its title.
export const Pinned: Story = {
	args: {
		session: { ...mockSession, pinnedAt: 1 },
		active: false,
		pinned: true,
	},
	play: async ({ canvasElement }) => {
		await expect(within(canvasElement).getByText("Pinned")).toBeVisible();
	},
};

// A pinned fork keeps pin and fork glyphs in their declared order.
export const PinnedAndForked: Story = {
	args: {
		session: { ...mockForkSession, pinnedAt: 1 },
		active: false,
		pinned: true,
	},
};

// A settled shelf row keeps its context and names its state.
export const Settled: Story = {
	args: {
		session: mockSession,
		active: false,
		projectLabel: "Conduit",
		settled: true,
	},
	play: async ({ canvasElement }) => {
		await expect(within(canvasElement).getByText("Settled")).toBeVisible();
	},
};

export const SettledAutomatically: Story = {
	name: "Settled automatically",
	args: {
		session: { ...mockSession, settledAutomatically: true },
		active: false,
		settled: true,
	},
};

// A dense settled row uses the shortest declared shelf density.
export const SettledDense: Story = {
	args: {
		session: mockSession,
		active: false,
		settled: true,
		density: "dense",
	},
};

const WOKEN_STORY_NOW = new Date(2030, 9, 7, 9).getTime();
const wokenStory = (
	reason: "time" | "approval" | "question" | "error" | "turn",
): Story => ({
	args: {
		session: {
			id: `woken-${reason}`,
			accountId: null,
			projectSlug: "conduit",
			title: `Woken by ${reason}`,
			status: "idle",
			attention: "idle",
			wokenAt: WOKEN_STORY_NOW,
			wokeBecause: reason,
		},
		now: WOKEN_STORY_NOW,
	},
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByTestId("session-woke-pill"),
		).toBeVisible();
	},
});

export const WokenByTime: Story = wokenStory("time");
export const WokenByApproval: Story = wokenStory("approval");
export const WokenByQuestion: Story = wokenStory("question");
export const WokenByError: Story = wokenStory("error");
export const WokenByTurn: Story = wokenStory("turn");

// A dense row uses the compact two-line density.
export const Dense: Story = {
	args: {
		session: mockSession,
		active: false,
		projectLabel: "Conduit",
		density: "dense",
	},
};

export const WithContextMenu: Story = {
	// SessionItem only emits a callback; the fixture renders its menu.
	render: (args) => ({ Component: SessionItemWithContextMenu, props: args }),
	tags: ["viewport-capture"],
	play: async ({ canvasElement }) => {
		// Right-click, not the ⋯ button: since vik1.9 that button only exists on
		// real hover or focus at desktop width, and never on a phone.
		const row = canvasElement.querySelector<HTMLElement>(".session-item");
		if (!row) throw new Error("Session row is missing");
		await fireEvent.contextMenu(row);
		const body = within(canvasElement.ownerDocument.body);
		await expect(
			// menuitem, not button: the menu now is
			// ui/Menu + ui/MenuItem, which render real menu roles.
			await body.findByRole("menuitem", { name: "Copy resume command" }),
			"More options must render the session context menu before capture",
		).toBeVisible();
	},
	args: {
		session: mockSession,
		active: false,
	},
};

export const Hover: Story = {
	...Inactive,
	parameters: { pseudo: { hover: true } },
};

export const HoverActions: Story = {
	name: "Hover actions",
	args: {
		href: "#session",
		session: mockSession,
		projectLabel: "Conduit",
		branch: "main",
		onmarkread: fn(),
		oncontextmenu: fn(),
	},
	parameters: { pseudo: { hover: [".session-item"] } },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const row = canvasElement.querySelector<HTMLAnchorElement>(".session-item");
		if (!row) throw new Error("Session row is missing");
		row.focus();
		if (matchMedia("(max-width: 767px)").matches) {
			await expect(canvas.getByTestId("session-row-actions")).not.toBeVisible();
			await expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(
				44,
			);
			return;
		}
		await expect(canvas.getByTestId("session-row-actions")).toBeVisible();
		await expect(
			canvas.getByTestId("session-act-snooze").getBoundingClientRect().width,
		).toBe(21);
		await expect(
			canvas.getByTestId("session-act-settle").getBoundingClientRect().height,
		).toBe(21);
	},
};

export const SettledHoverActions: Story = {
	name: "Settled hover actions",
	args: {
		href: "#session",
		session: { ...mockSession, settledAt: 1 },
		settled: true,
		projectLabel: "Conduit",
		oncontextmenu: fn(),
	},
	parameters: { pseudo: { hover: [".session-item"] } },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const row = canvasElement.querySelector<HTMLAnchorElement>(".session-item");
		if (!row) throw new Error("Session row is missing");
		row.focus();
		const action = canvas.getByTestId("session-act-unsettle");
		if (matchMedia("(max-width: 767px)").matches) {
			await expect(action).not.toBeVisible();
			await expect(canvas.getByTestId("session-state")).toBeVisible();
			await expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(
				44,
			);
		} else {
			await expect(action).toBeVisible();
		}
	},
};

export const SnoozedHoverActions: Story = {
	name: "Snoozed hover actions",
	args: {
		href: "#session",
		session: { ...mockSession, snoozedAt: 1, snoozedUntil: 2 },
		snoozed: true,
		snoozedUntilText: "Tue 9:00",
		projectLabel: "Conduit",
		oncontextmenu: fn(),
	},
	parameters: { pseudo: { hover: [".session-item"] } },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const row = canvasElement.querySelector<HTMLAnchorElement>(".session-item");
		if (!row) throw new Error("Session row is missing");
		row.focus();
		const action = canvas.getByTestId("session-act-unsnooze");
		if (matchMedia("(max-width: 767px)").matches) {
			await expect(action).not.toBeVisible();
			await expect(canvas.getByText("Until Tue 9:00")).toBeVisible();
			await expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(
				44,
			);
		} else {
			await expect(action).toBeVisible();
		}
	},
};

function narrowRowParent(row: HTMLElement) {
	if (row.parentElement) row.parentElement.style.width = "300px";
}

function swipeStage(fraction: number) {
	return fraction >= 0.55 ? "commit" : "reveal";
}

function dragStory(
	direction: 1 | -1,
	fraction: number,
	testId = "session-swipe-action",
): NonNullable<Story["play"]> {
	return async ({ canvasElement }) => {
		const row = required(
			canvasElement.querySelector<HTMLAnchorElement>(".session-item"),
			"Session row",
		);
		narrowRowParent(row);
		const startX = row.getBoundingClientRect().left + 20;
		const startY = row.getBoundingClientRect().top + 20;
		row.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				pointerType: "touch",
				pointerId: 1,
				clientX: startX,
				clientY: startY,
			}),
		);
		window.dispatchEvent(
			new PointerEvent("pointermove", {
				bubbles: true,
				pointerType: "touch",
				pointerId: 1,
				clientX:
					startX + direction * row.getBoundingClientRect().width * fraction,
				clientY: startY,
			}),
		);
		await expect(
			await within(canvasElement).findByTestId(testId),
		).toHaveAttribute("data-stage", swipeStage(fraction));
	};
}

export const MidSwipeSettle: Story = {
	name: "Mid-swipe settle",
	// A row swipes only when it has actions, which oncontextmenu signals. A
	// short swipe right holds the tray: Settle, then Read on this unread row.
	args: {
		session: mockSessionDoneUnread,
		onsettle: fn(),
		onmarkread: fn(),
		oncontextmenu: fn(),
	},
	play: dragStory(1, 0.35, "session-swipe-settle"),
};

export const MidSwipeSnooze: Story = {
	name: "Mid-swipe snooze",
	args: { session: mockSessionIdle, onsnooze: fn(), oncontextmenu: fn() },
	play: dragStory(-1, 0.35),
};

export const SwipeArmedToCommit: Story = {
	name: "Swipe armed to commit",
	args: { session: mockSessionDoneUnread, onsettle: fn(), oncontextmenu: fn() },
	play: dragStory(1, 0.65),
};

// The inline rename field had no baseline before the field migration, which
// is how it kept a bespoke recipe through three migration batches unnoticed.
export const Renaming: Story = {
	args: {
		session: mockSession,
		active: false,
		renaming: true,
	},
	play: async ({ canvasElement }) => {
		await expect(
			within(canvasElement).getByRole("textbox", { name: "Session name" }),
		).toHaveFocus();
	},
};

// Select mode is the only state that renders the selection control, and it had
// no story at all -- which is how it kept a checkbox drawn entirely in glyphs,
// with no role and no checked state, through the whole migration
//.
export const SelectMode: Story = {
	args: {
		session: mockSession,
		active: false,
		selectMode: true,
	},
	play: async ({ canvasElement }) => {
		const box = within(canvasElement).getByRole("checkbox");
		await expect(box).toHaveAttribute("aria-checked", "false");
		await expect(box).toHaveAccessibleName(`Select ${mockSession.title}`);
	},
};

export const SelectModeSelected: Story = {
	args: {
		session: mockSession,
		active: false,
		selectMode: true,
		selected: true,
	},
	play: async ({ canvasElement }) => {
		await expect(within(canvasElement).getByRole("checkbox")).toHaveAttribute(
			"aria-checked",
			"true",
		);
	},
};

// The sidebar's narrowest width (SIDEBAR_MIN_WIDTH). The hover commands are the
// row's last column, and the row clips, so any command pushed past its right edge
// simply vanishes.
export const HoverActionsNarrowSidebar: Story = {
	name: "Hover actions in a narrow sidebar",
	args: { ...HoverActions.args, href: "#" },
	parameters: { pseudo: { hover: true } },
	play: async ({ canvasElement }) => {
		const row = canvasElement.querySelector<HTMLElement>(".session-item");
		if (!row?.parentElement) throw new Error("Session row is missing");
		row.parentElement.style.width = "180px";
		row.focus();
		const rowRight = row.getBoundingClientRect().right;
		const commands = within(row)
			.getByTestId("session-row-actions")
			.querySelectorAll("button");
		await expect(
			within(row).getByRole("button", { name: /More options/ }),
		).toBeVisible();
		for (const command of commands) {
			await expect(
				command.getBoundingClientRect().right,
				`${command.getAttribute("aria-label")} must stay inside the row`,
			).toBeLessThanOrEqual(rowRight);
		}
	},
};
