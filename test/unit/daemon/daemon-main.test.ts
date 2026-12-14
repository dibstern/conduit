import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveDefaultStaticDir } from "../../../src/lib/domain/daemon/Services/daemon-static-dir.js";

describe("daemon-main", () => {
	describe("resolveDefaultStaticDir", () => {
		it("resolves packaged frontend assets from the moved domain service path", () => {
			const moduleUrl = pathToFileURL(
				join(
					"/pkg",
					"dist",
					"src",
					"lib",
					"domain",
					"daemon",
					"Services",
					"daemon-static-dir.js",
				),
			).href;

			expect(
				resolveDefaultStaticDir({
					moduleUrl,
					cwd: "/not-the-package",
					exists: (path) => path === join("/pkg", "dist", "frontend"),
				}),
			).toBe(join("/pkg", "dist", "frontend"));
		});

		it("falls back to cwd dist/frontend when running from source", () => {
			expect(
				resolveDefaultStaticDir({
					moduleUrl: pathToFileURL(
						join(
							"/repo",
							"src",
							"lib",
							"domain",
							"daemon",
							"Layers",
							"daemon-main.ts",
						),
					).href,
					cwd: "/repo",
					exists: () => false,
				}),
			).toBe(join("/repo", "dist", "frontend"));
		});
	});
});
