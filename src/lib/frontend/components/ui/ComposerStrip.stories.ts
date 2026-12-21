import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, within } from "storybook/test";
import ComposerStack from "./__fixtures__/ComposerStack.svelte";

const meta = {
	title: "UI/ComposerStrip",
	component: ComposerStack,
	tags: ["autodocs"],
	parameters: { a11y: { test: "error" } },
} satisfies Meta<typeof ComposerStack>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Strip: Story = {
	args: { variant: "strip", tone: "ask", label: "Waiting on your answer" },
	play: async ({ canvasElement }) => {
		const strip = within(canvasElement).getByTestId("stack-strip");
		// A plain strip is inset from the frame's edges.
		await expect(getComputedStyle(strip).marginLeft).not.toBe("0px");
	},
};

/** The Question dock's strip spans the frame it joins. */
export const Dock: Story = {
	args: { variant: "dock", joined: true, label: "Claude asks · Which target?" },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const strip = canvas.getByTestId("stack-strip");
		const frame = canvas.getByTestId("stack-frame");
		await expect(strip.getBoundingClientRect().width).toBe(
			frame.getBoundingClientRect().width,
		);
		await expect(getComputedStyle(strip).borderBottomWidth).toBe("0px");
	},
};
