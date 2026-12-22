import { cleanup, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, expect, it } from "vitest";
import ComposerFrame from "../../../src/lib/frontend/components/ui/ComposerFrame.svelte";
import ComposerStrip from "../../../src/lib/frontend/components/ui/ComposerStrip.svelte";

// Failure modes: the dock variant is not exposed for styling, so the dock keeps
// a strip's inset and tone; a joined frame keeps its rounded top or turns on
// the edit ring; a collapsed dock keeps the open dock's padding.

const label = createRawSnippet(() => ({ render: () => "<span>Body</span>" }));

afterEach(() => cleanup());

it("marks a docked strip and a frame joined beneath it", () => {
	render(ComposerStrip, {
		props: { variant: "dock", children: label, "data-testid": "strip" },
	});
	render(ComposerFrame, {
		props: { joined: true, children: label, "data-testid": "frame" },
	});
	expect(screen.getByTestId("strip").dataset["variant"]).toBe("dock");
	const frame = screen.getByTestId("frame");
	expect(frame.dataset["joined"]).toBe("true");
	expect(frame.dataset["editing"]).toBe("false");
});

it("marks a dock collapsed to its one-line strip, and only that", () => {
	render(ComposerStrip, {
		props: {
			variant: "dock",
			collapsed: true,
			children: label,
			"data-testid": "strip",
		},
	});
	render(ComposerStrip, {
		props: { variant: "dock", children: label, "data-testid": "open" },
	});
	expect(screen.getByTestId("strip").dataset["collapsed"]).toBe("true");
	expect(screen.getByTestId("open").dataset["collapsed"]).toBeUndefined();
});

it("leaves an unjoined frame unmarked", () => {
	render(ComposerFrame, {
		props: { children: label, "data-testid": "frame" },
	});
	expect(screen.getByTestId("frame").dataset["joined"]).toBe("false");
});
