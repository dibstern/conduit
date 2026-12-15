import { describe, it } from "vitest";

describe("Claude session rejoin — delivery-layer specs (TODO)", () => {
	it.todo("thinking block started before navigate-away completes after return");
	// If a thinking block starts, user navigates away, thinking ends
	// while away, text starts, user returns — the text deltas emitted
	// after return should stream to the client.

	it.todo("permission approval after rejoin resumes streaming");
	// If Claude asks permission, user navigates away, returns, approves
	// the (rehydrated) permission — streaming should resume with the
	// SDK's continued output.
});
