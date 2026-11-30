// The pinned chrome-headless-shell table must match the browser the pinned
// playwright-core was built against. Bumping playwright-core without
// regenerating the table (pnpm chrome-headless-shell:update-pin) fails here.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { CHROME_HEADLESS_SHELL } from "../../../src/lib/page-browser/chrome-headless-shell-pin.js";

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve("playwright-core/package.json"));
const readJson = (path: string): unknown =>
	JSON.parse(readFileSync(path, "utf8"));

const Browsers = Schema.Struct({
	browsers: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			browserVersion: Schema.optionalKey(Schema.String),
		}),
	),
});
const Manifest = Schema.Struct({
	dependencies: Schema.Record(Schema.String, Schema.String),
});

describe("chrome-headless-shell pin", () => {
	it("matches the browser version playwright-core was built against", () => {
		const { browsers } = Schema.decodeUnknownSync(Browsers)(
			readJson(join(packageRoot, "browsers.json")),
		);
		const shell = browsers.find((b) => b.name === "chromium-headless-shell");
		expect(shell?.browserVersion).toBe(CHROME_HEADLESS_SHELL.version);
	});

	it("pins playwright-core to an exact version", () => {
		const { dependencies } = Schema.decodeUnknownSync(Manifest)(
			readJson(join(import.meta.dirname, "../../../package.json")),
		);
		expect(dependencies["playwright-core"]).toMatch(/^\d+\.\d+\.\d+$/);
	});
});
