// Failure modes: an untyped PDF or image is sent as text; a JSON or XML MIME is
// rejected; an unsupported file, an empty one or one over the limit reaches the
// server; a BMP is sent unconverted; an oversized image is sent as is, a GIF
// is flattened, or a resize loops forever; file and directory reads go to the
// wrong project or session, drop the binary flag, or keep a trailing slash.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
const route = vi.hoisted(() => ({ sessionId: null as string | null }));
const scope = vi.hoisted(() => ({
	scope: { project: "conduit" } as { project: string } | null,
}));
vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc,
}));
vi.mock("../../../src/lib/frontend/stores/router.svelte.js", () => ({
	getCurrentSessionId: () => route.sessionId,
}));
vi.mock("../../../src/lib/frontend/stores/selection.svelte.js", () => ({
	selection: scope,
}));

import {
	fetchDirectoryListing,
	fetchFileContent,
	prepareFileAttachment,
	resizeImageIfNeeded,
} from "../../../src/lib/frontend/components/input/input-utils.js";

const LIMIT = 5 * 1024 * 1024;
const oversized = (mime: string) =>
	`data:${mime};base64,${"A".repeat(LIMIT + 4)}`;

/** jsdom never decodes images; this one loads, or fails, on the next microtask. */
function stubImage(size: { width: number; height: number } | "broken") {
	class LoadedImage {
		naturalWidth = size === "broken" ? 0 : size.width;
		naturalHeight = size === "broken" ? 0 : size.height;
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		set src(_value: string) {
			queueMicrotask(() =>
				size === "broken" ? this.onerror?.() : this.onload?.(),
			);
		}
	}
	vi.stubGlobal("Image", LoadedImage);
}

/** jsdom has no 2D canvas; each encode returns the next queued data URL. */
function stubCanvas(encodes: string[], context = true) {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
		context
			? ({ drawImage: vi.fn() } as unknown as ImageBitmapRenderingContext)
			: null,
	);
	const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");
	for (const encoded of encodes) toDataURL.mockReturnValueOnce(encoded);
	return toDataURL;
}

beforeEach(() => {
	route.sessionId = null;
	scope.scope = { project: "conduit" };
	rpc.mockReset();
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("resizeImageIfNeeded", () => {
	it("keeps an image already under the limit", async () => {
		const dataUrl = "data:image/png;base64,AAAA";
		await expect(resizeImageIfNeeded(dataUrl)).resolves.toEqual({
			dataUrl,
			resized: false,
		});
	});

	it("rejects an oversized GIF rather than flattening it", async () => {
		await expect(resizeImageIfNeeded(oversized("image/gif"))).rejects.toThrow(
			/GIF exceeds the 5 MB/,
		);
	});

	it("re-encodes an oversized image as a JPEG that fits, shrinking until it does", async () => {
		stubImage({ width: 4000, height: 3000 });
		const toDataURL = stubCanvas([
			oversized("image/jpeg"),
			"data:image/jpeg;base64,BBBB",
		]);
		await expect(resizeImageIfNeeded(oversized("image/png"))).resolves.toEqual({
			dataUrl: "data:image/jpeg;base64,BBBB",
			resized: true,
		});
		expect(toDataURL.mock.calls.map(([, quality]) => quality)).toEqual([
			0.85, 0.75,
		]);
	});

	it("gives up once the image cannot shrink below the limit", async () => {
		stubImage({ width: 4000, height: 3000 });
		const toDataURL = stubCanvas([]);
		toDataURL.mockReturnValue(oversized("image/jpeg"));
		await expect(resizeImageIfNeeded(oversized("image/png"))).rejects.toThrow(
			"Image is too large and could not be resized below 5 MB",
		);
		expect(toDataURL).toHaveBeenCalledTimes(6);
	});

	it("stops before scaling an image to nothing", async () => {
		stubImage({ width: 1, height: 1 });
		const toDataURL = stubCanvas([]);
		toDataURL.mockReturnValue(oversized("image/jpeg"));
		await expect(resizeImageIfNeeded(oversized("image/png"))).rejects.toThrow(
			/could not be resized/,
		);
		// 1px at scale 0.85 and 0.6 rounds to 1px; at 0.42 it rounds to nothing.
		expect(toDataURL).toHaveBeenCalledTimes(2);
	});

	it("fails without a 2D canvas or a decodable image", async () => {
		stubImage({ width: 10, height: 10 });
		stubCanvas([], false);
		await expect(resizeImageIfNeeded(oversized("image/png"))).rejects.toThrow(
			"Canvas 2D context unavailable",
		);
		stubImage("broken");
		await expect(resizeImageIfNeeded(oversized("image/png"))).rejects.toThrow(
			"Failed to load image for resizing",
		);
	});
});

describe("prepareFileAttachment", () => {
	it.each([
		["report.pdf", "", "application/pdf"],
		["photo.JPG", "", "image/jpeg"],
		["photo.jpeg", "application/octet-stream", "image/jpeg"],
		["shot.png", "", "image/png"],
		["data.weird", "application/json; charset=utf-8", "text/plain"],
		["feed.atom", "application/xml", "text/plain"],
		["notes.rst", "text/x-rst", "text/plain"],
		["photo.webp", "image/webp", "image/webp"],
		["app.ts", "video/mp2t", "text/plain"],
		["Makefile", "", "text/plain"],
	])("sends %s typed %j as %s", async (name, type, mime) => {
		const result = await prepareFileAttachment(
			new File(["%PDF-"], name, { type }),
		);
		expect(result).toEqual({
			dataUrl: `data:${mime};name=${name};base64,JVBERi0=`,
			resized: false,
		});
	});

	it("converts an image format the providers do not share to PNG", async () => {
		stubImage({ width: 2, height: 2 });
		stubCanvas(["data:image/png;base64,UE5H"]);
		const result = await prepareFileAttachment(
			new File(["bmp"], "old pic.bmp", { type: "image/bmp" }),
		);
		expect(result.dataUrl).toBe(
			"data:image/png;name=old%20pic.bmp;base64,UE5H",
		);
	});

	it("explains an image format it cannot read", async () => {
		stubImage("broken");
		await expect(
			prepareFileAttachment(
				new File(["?"], "pic.avif", { type: "image/avif" }),
			),
		).rejects.toThrow(/could not be read/);
	});

	it.each([
		[new File(["PK"], "a.zip", { type: "application/zip" }), /both accept/],
		[new File([], "empty.txt", { type: "text/plain" }), "The file is empty."],
		[
			new File([new Uint8Array(Math.ceil((LIMIT / 4) * 3) + 3)], "big.pdf", {
				type: "application/pdf",
			}),
			/over the 5 MB attachment limit/,
		],
	])("rejects %o before reading it", async (file, error) => {
		await expect(prepareFileAttachment(file)).rejects.toThrow(error);
	});
});

describe("project file reads", () => {
	it("reads a file in the selected project, keeping a binary flag", async () => {
		rpc.mockResolvedValueOnce({ content: "x", binary: true });
		await expect(fetchFileContent("src/a.ts")).resolves.toEqual({
			content: "x",
			binary: true,
		});
		expect(rpc).toHaveBeenCalledWith("GetFileContent", {
			projectSlug: "conduit",
			path: "src/a.ts",
		});
	});

	it("reads a file through the open session, without a binary flag it lacks", async () => {
		route.sessionId = "ses_1";
		rpc.mockResolvedValueOnce({ content: "x" });
		await expect(fetchFileContent("a.ts", "other")).resolves.toEqual({
			content: "x",
		});
		expect(rpc).toHaveBeenCalledWith("GetFileContent", {
			sessionId: "ses_1",
			path: "a.ts",
		});
	});

	it("lists a directory without its trailing slash", async () => {
		rpc.mockResolvedValueOnce({
			entries: [
				{ name: "lib", type: "directory" },
				{ name: "a.ts", type: "file", size: 2048 },
				{ name: "b.ts", type: "file" },
			],
		});
		await expect(fetchDirectoryListing("src/")).resolves.toBe(
			"lib/ (directory)\na.ts (2.0 KB, file)\nb.ts (0 B, file)",
		);
		expect(rpc).toHaveBeenCalledWith("GetFileList", {
			projectSlug: "conduit",
			path: "src",
		});
		route.sessionId = "ses_1";
		rpc.mockResolvedValueOnce({ entries: [] });
		await fetchDirectoryListing("src");
		expect(rpc).toHaveBeenLastCalledWith("GetFileList", {
			sessionId: "ses_1",
			path: "src",
		});
	});

	it("refuses to read without a project", async () => {
		scope.scope = null;
		await expect(fetchFileContent("a.ts")).rejects.toThrow(
			"No project selected",
		);
		await expect(fetchDirectoryListing("src")).rejects.toThrow(
			"No project selected",
		);
		expect(rpc).not.toHaveBeenCalled();
	});
});
