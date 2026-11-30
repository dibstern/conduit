// Zip guard failure modes, written down before the guard (conduit-test-1h0n3.3).
//
// The guard extracts an untrusted archive into a new, empty directory. It has
// failed if it:
//  1. writes outside the destination through an absolute name ("/x", "C:/x", "//host/x").
//  2. writes outside through a ".." segment, or a backslash a Windows peer reads as a separator.
//  3. creates a symlink. An escaping link exposes outside files; even an inner one
//     lets a later entry write through it, so every link is refused.
//  4. creates a device, FIFO or socket.
//  5. accepts an ambiguous name: NUL or control characters, empty or "." segments,
//     ":" (drive letters, NTFS streams), or bytes that are not UTF-8.
//  6. trusts the central directory's name while the local header names another file.
//  7. lets a duplicate (exact or differing only in case) replace an earlier entry.
//  8. throws an untyped error instead of rejecting when a file and a directory collide.
//  9. inflates past an entry's declared size (a bomb behind a lying header): output
//     must stop at the declared size.
// 10. writes anything when one entry declares more than the per-entry cap, or the
//     entries together more than the total cap: the check comes before extraction.
// 11. writes anything when the archive lists more entries than the entry cap.
// 12. accepts data shorter than declared, or data whose CRC-32 doesn't match.
// 13. accepts encryption, a compression method other than stored or deflate, Zip64
//     or a multi-disk archive.
// 14. throws untyped on a truncated archive, a missing end record, or entry data that
//     runs into the central directory.
// 15. extracts into a destination that isn't empty.
// 16. keeps setuid, setgid, sticky or group/world-write permission bits.
// 17. rejects a well-formed archive: nested directories, stored and deflated files,
//     executable bits, empty files, parents with no directory entry.

import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
	extractZip,
	type ZipLimits,
} from "../../../src/lib/page-browser/zip-guard.js";
import {
	buildZip,
	endRecordOffset,
	type ZipFixtureEntry,
} from "../../helpers/zip-fixture.js";

const LIMITS: ZipLimits = {
	maxEntries: 100,
	maxEntryBytes: 1024 * 1024,
	maxTotalBytes: 4 * 1024 * 1024,
};

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

/** Archive and destination in separate new directories; `outside` holds only `dest`. */
const setup = async (archive: Buffer) => {
	const root = await mkdtemp(join(tmpdir(), "zip-guard-"));
	roots.push(root);
	const archivePath = join(root, "in", "archive.zip");
	const outside = join(root, "out");
	const destination = join(outside, "dest");
	await mkdir(join(root, "in"));
	await mkdir(destination, { recursive: true });
	await writeFile(archivePath, archive);
	return { root, archivePath, outside, destination };
};

const extract = async (
	archive: Buffer,
	limits: ZipLimits = LIMITS,
	prepare?: (destination: string) => Promise<void>,
) => {
	const paths = await setup(archive);
	await prepare?.(paths.destination);
	const exit = await Effect.runPromiseExit(
		extractZip(paths.archivePath, paths.destination, limits),
	);
	return { ...paths, exit };
};

const rejection = (exit: Exit.Exit<unknown, { reason: string }>): string => {
	if (Exit.isSuccess(exit)) throw new Error("expected the guard to reject");
	const failure = Cause.findErrorOption(exit.cause);
	if (failure._tag === "None") {
		throw new Error(
			`expected a typed rejection, got ${Cause.pretty(exit.cause)}`,
		);
	}
	return failure.value.reason;
};

const expectRejected = async (
	entries: readonly ZipFixtureEntry[],
	pattern: RegExp,
	limits: ZipLimits = LIMITS,
) => {
	const result = await extract(buildZip(entries), limits);
	expect(rejection(result.exit)).toMatch(pattern);
	// Nothing ever lands beside the destination.
	expect(await readdir(result.outside)).toEqual(["dest"]);
	return result;
};

describe("zip guard rejects", () => {
	it.each([
		"/tmp/zip-guard-escape",
		"C:/zip-guard-escape",
		"//host/share/zip-guard-escape",
	])("absolute name %s (1)", async (name) => {
		await expectRejected([{ name, data: "x" }], /unsafe entry name/);
	});

	it.each([
		"../escape",
		"root/../../escape",
		"root/..",
		"..",
		"root\\..\\..\\escape",
	])("parent segment or backslash in %s (2)", async (name) => {
		await expectRejected([{ name, data: "x" }], /unsafe entry name/);
	});

	it.each([
		["escaping", "../../../../etc"],
		["absolute", "/etc/passwd"],
		["inner", "sibling"],
	])("%s symlink (3)", async (_, target) => {
		const { destination } = await expectRejected(
			[
				{ name: "root/", mode: 0o040755 },
				{ name: "root/link", data: target, mode: 0o120777 },
				{ name: "root/link/written-through", data: "x" },
			],
			/symlink/,
		);
		expect(await readdir(destination)).toEqual([]);
	});

	it.each([
		["FIFO", 0o010644],
		["character device", 0o020644],
		["block device", 0o060644],
		["socket", 0o140644],
	])("%s entry (4)", async (_, mode) => {
		await expectRejected(
			[{ name: "root/special", data: "", mode }],
			/unsupported entry type/,
		);
	});

	it.each([
		"root/nul\0byte",
		"root/control\u0001char",
		"root/./dot",
		"root//empty",
		"root/drive:stream",
		"",
	])("ambiguous name %j (5)", async (name) => {
		await expectRejected([{ name, data: "x" }], /unsafe entry name/);
	});

	it("a name that is not UTF-8 (5)", async () => {
		await expectRejected(
			[{ name: Uint8Array.of(0x72, 0x6f, 0xff, 0xfe), data: "x" }],
			/unsafe entry name/,
		);
	});

	it("a non-ASCII name without the UTF-8 flag (5)", async () => {
		await expectRejected(
			[{ name: "root/caf\u00e9", data: "x", flags: 0 }],
			/unsafe entry name/,
		);
	});

	it("a local header naming a different file (6)", async () => {
		const { destination } = await expectRejected(
			[{ name: "root/benign", localName: "../escape", data: "x" }],
			/local header/,
		);
		expect(await readdir(destination)).toEqual([]);
	});

	it.each([
		["exact", "root/a", "root/a"],
		["case-folded", "root/Chrome", "root/chrome"],
		["file and directory", "root/x", "root/x/"],
	])("%s duplicate (7)", async (_, first, second) => {
		const { destination } = await expectRejected(
			[
				{ name: first, data: "first" },
				{ name: second, data: second.endsWith("/") ? "" : "second" },
			],
			/duplicate entry/,
		);
		// Duplicates are found before anything is written.
		expect(await readdir(destination)).toEqual([]);
	});

	it("a file that a later entry treats as a directory (8)", async () => {
		await expectRejected(
			[
				{ name: "root/x", data: "file" },
				{ name: "root/x/y", data: "nested" },
			],
			/could not write/,
		);
	});

	it("inflation past the declared size, stopping at the declared size (9)", async () => {
		const { destination } = await expectRejected(
			[
				{
					name: "bomb",
					data: Buffer.alloc(8 * 1024 * 1024),
					declaredSize: 100,
				},
			],
			/more data than declared/,
			{ ...LIMITS, maxEntryBytes: 1000 },
		);
		const written = await stat(join(destination, "bomb")).catch(() => null);
		expect(written?.size ?? 0).toBeLessThanOrEqual(100);
	});

	it("one entry declaring more than the per-entry cap, before writing anything (10)", async () => {
		const { destination } = await expectRejected(
			[
				{ name: "first", data: "written first if the check came late" },
				{ name: "huge", data: "x", declaredSize: LIMITS.maxEntryBytes + 1 },
			],
			/exceeds the per-entry limit/,
		);
		expect(await readdir(destination)).toEqual([]);
	});

	it("entries together over the total cap, before writing anything (10)", async () => {
		const { destination } = await expectRejected(
			[1, 2, 3].map((n) => ({ name: `part${n}`, data: "y".repeat(400) })),
			/exceeds the total limit/,
			{ ...LIMITS, maxTotalBytes: 1000 },
		);
		expect(await readdir(destination)).toEqual([]);
	});

	it("more entries than the entry cap, before writing anything (11)", async () => {
		const { destination } = await expectRejected(
			[1, 2, 3, 4].map((n) => ({ name: `f${n}`, data: "z" })),
			/too many entries/,
			{ ...LIMITS, maxEntries: 3 },
		);
		expect(await readdir(destination)).toEqual([]);
	});

	it("data shorter than declared (12)", async () => {
		await expectRejected(
			[{ name: "short", data: "abc", declaredSize: 10 }],
			/less data than declared/,
		);
	});

	it("a CRC-32 mismatch (12)", async () => {
		await expectRejected(
			[{ name: "corrupt", data: "abc", crc: 0x1234 }],
			/checksum/,
		);
	});

	it("encryption (13)", async () => {
		await expectRejected(
			[{ name: "secret", data: "x", flags: 0x801 }],
			/encrypted/,
		);
	});

	it("an unsupported compression method (13)", async () => {
		await expectRejected(
			[{ name: "bzip2", data: "x", method: 12 }],
			/compression method 12/,
		);
	});

	it("Zip64 sizes (13)", async () => {
		await expectRejected(
			[{ name: "zip64", data: "x", declaredSize: 0xffffffff }],
			/Zip64/,
			{ ...LIMITS, maxEntryBytes: 2 ** 33, maxTotalBytes: 2 ** 33 },
		);
	});

	it("a multi-disk archive (13)", async () => {
		const archive = buildZip([{ name: "a", data: "x" }]);
		archive.writeUInt16LE(1, endRecordOffset(archive) + 4);
		const { exit } = await extract(archive);
		expect(rejection(exit)).toMatch(/multi-disk/);
	});

	it.each([
		[
			"truncated archive",
			(archive: Buffer) => archive.subarray(0, archive.length - 10),
		],
		["no end record", () => Buffer.from("not a zip archive at all")],
		["empty file", () => Buffer.alloc(0)],
	])("%s (14)", async (_, mangle) => {
		const { exit } = await extract(
			mangle(buildZip([{ name: "root/a", data: "x".repeat(100) }])),
		);
		expect(rejection(exit)).toMatch(/not a zip archive|truncated/);
	});

	it("entry data running into the central directory (14)", async () => {
		const archive = buildZip([{ name: "a", data: "x".repeat(100) }]);
		const centralOffset = archive.readUInt32LE(endRecordOffset(archive) + 16);
		// Claim more compressed bytes than sit before the central directory.
		archive.writeUInt32LE(centralOffset, centralOffset + 20);
		const { exit } = await extract(archive);
		expect(rejection(exit)).toMatch(/runs past/);
	});

	it("a destination that is not empty (15)", async () => {
		const { exit, destination } = await extract(
			buildZip([{ name: "keep", data: "from archive" }]),
			LIMITS,
			(destination) => writeFile(join(destination, "keep"), "already here"),
		);
		expect(rejection(exit)).toMatch(/not empty/);
		expect(await readFile(join(destination, "keep"), "utf8")).toBe(
			"already here",
		);
	});
});

describe("zip guard extracts", () => {
	it("drops setuid, setgid, sticky and group/world-write bits (16)", async () => {
		const { exit, destination } = await extract(
			buildZip([
				{ name: "suid", data: "#!/bin/sh\n", mode: 0o107777 },
				{ name: "writable", data: "data", mode: 0o100666 },
			]),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect((await stat(join(destination, "suid"))).mode & 0o7777).toBe(0o755);
		expect((await stat(join(destination, "writable"))).mode & 0o7777).toBe(
			0o644,
		);
	});

	it("a well-formed archive (17)", async () => {
		const text = "chrome ".repeat(5000);
		const { exit, destination } = await extract(
			buildZip([
				{ name: "root/", mode: 0o040755 },
				{ name: "root/sub/", mode: 0o040755 },
				{ name: "root/sub/deflated.txt", data: text },
				{
					name: "root/stored-exec",
					data: "#!/bin/sh\n",
					method: 0,
					mode: 0o100755,
				},
				{ name: "root/empty", data: "" },
				{ name: "implicit/parents/file", data: "deep" },
				{ name: "root/caf\u00e9", data: "utf-8 name" },
			]),
		);
		expect(Exit.isSuccess(exit) && exit.value).toEqual({
			entries: 7,
			bytes: text.length + 10 + 4 + 10,
		});
		expect(
			await readFile(join(destination, "root/sub/deflated.txt"), "utf8"),
		).toBe(text);
		expect(
			(await stat(join(destination, "root/stored-exec"))).mode & 0o777,
		).toBe(0o755);
		expect((await stat(join(destination, "root/empty"))).size).toBe(0);
		expect(
			await readFile(join(destination, "implicit/parents/file"), "utf8"),
		).toBe("deep");
		expect(await readFile(join(destination, "root/caf\u00e9"), "utf8")).toBe(
			"utf-8 name",
		);
	});
});
