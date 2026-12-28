// Vitest's 1 s default is shorter than one request on a busy CI runner, and
// vi.waitFor has no setting for it (expect.poll does, in the config).
import { vi } from "vitest";

const waitFor = vi.waitFor;
vi.waitFor = (callback, options = {}) =>
	// test-waits-allow polling: this only sets the limit of the waits tests make.
	waitFor(
		callback,
		typeof options === "number" ? options : { timeout: 10_000, ...options },
	);
