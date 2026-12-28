import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, within } from "storybook/test";
import ComposerStack from "./__fixtures__/ComposerStack.svelte";

const meta = {
	title: "UI/ComposerFrame",
	component: ComposerStack,
	tags: ["autodocs"],
	parameters: { a11y: { test: "error" } },
} satisfies Meta<typeof ComposerStack>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
	args: { variant: "none", label: "" },
	play: async ({ canvasElement }) => {
		const frame = within(canvasElement).getByTestId("stack-frame");
		await expect(getComputedStyle(frame).borderTopLeftRadius).toBe("22px");
	},
};

/** Joined to the Question dock above it, the frame squares its top corners. */
export const Joined: Story = {
	args: { variant: "none", joined: true, label: "" },
	play: async ({ canvasElement }) => {
		const frame = within(canvasElement).getByTestId("stack-frame");
		await expect(getComputedStyle(frame).borderTopLeftRadius).toBe("0px");
		await expect(getComputedStyle(frame).borderBottomLeftRadius).toBe("16px");
	},
};
