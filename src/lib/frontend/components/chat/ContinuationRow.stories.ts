import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { createRawSnippet } from "svelte";
import ContinuationRow from "./ContinuationRow.svelte";

/** Stands in for the Continuation's TurnLog. */
const log = createRawSnippet(() => ({
	render: () =>
		`<div class="border-t border-border bg-bg px-[12px] py-[6px] text-[13px]">Read deploy.yml</div>`,
}));

const ontoggle = fn();

const meta = {
	title: "Chat/ContinuationRow",
	component: ContinuationRow,
	tags: ["autodocs"],
	parameters: { layout: "padded", a11y: { test: "error" } },
	args: {
		key: "answer:story-ask",
		duration: 20_000,
		counts: "1 read",
		open: false,
		ontoggle,
		children: log,
	},
} satisfies Meta<typeof ContinuationRow>;

export default meta;
type Story = StoryObj<typeof meta>;

async function expectHead(
	canvasElement: HTMLElement,
	text: string,
	open: boolean,
) {
	const toggle = within(canvasElement).getByTestId("turn-continuation-toggle");
	await expect(toggle).toHaveTextContent(text);
	await expect(toggle).toHaveAttribute("aria-expanded", String(open));
	await expect(toggle).not.toHaveTextContent("Working");
}

/** A settled Continuation folds by default: only its head shows. */
export const Folded: Story = {
	play: async ({ canvasElement }) => {
		ontoggle.mockClear();
		await expectHead(canvasElement, "Continued for 20s · 1 read", false);
		await expect(
			within(canvasElement).queryByText("Read deploy.yml"),
		).toBeNull();
		await userEvent.click(
			within(canvasElement).getByTestId("turn-continuation-toggle"),
		);
		await expect(ontoggle).toHaveBeenCalledOnce();
	},
};

export const Open: Story = {
	args: { open: true },
	play: async ({ canvasElement }) => {
		await expectHead(canvasElement, "Continued for 20s · 1 read", true);
		await expect(
			within(canvasElement).getByText("Read deploy.yml"),
		).toBeVisible();
	},
};

/** The last Continuation of a running Turn: open, its time ticking; the strip alone says Working. */
export const Live: Story = {
	args: { open: true, duration: 40_000, counts: "1 read · 1 command" },
	play: async ({ canvasElement }) => {
		await expectHead(
			canvasElement,
			"Continued for 40s · 1 read · 1 command",
			true,
		);
	},
};
