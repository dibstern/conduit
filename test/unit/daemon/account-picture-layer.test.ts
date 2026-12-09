// Failure modes: a valid JPEGPhoto is ignored or a malformed one is decoded; the
// Picture fallback runs when JPEGPhoto is present, or reads a missing, relative
// or oversized file; a failing dscl or sips falls through to "no picture"
// instead of failing; an oversized or non-JPEG resize is returned; the
// resize's temporary directory outlives the read.

import { existsSync, truncateSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { AccountPictureLive } from "../../../src/lib/domain/daemon/Layers/account-picture-layer.js";
import { AccountPicture } from "../../../src/lib/domain/daemon/Services/account-picture.js";
import {
	Subprocess,
	type SubprocessResult,
	type SubprocessService,
} from "../../../src/lib/domain/daemon/Services/subprocess.js";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

interface Script {
	readonly jpegPhoto: SubprocessResult;
	readonly picture?: SubprocessResult;
	readonly sips?: { readonly exitCode: number; readonly output?: Uint8Array };
}

const ok = (stdout: string): SubprocessResult => ({
	stdout,
	stderr: "",
	exitCode: 0,
});

const fakeSubprocess = (script: Script) => {
	const calls: { file: string; args: readonly string[]; input?: Buffer }[] = [];
	const service: SubprocessService = {
		run: (file, args) =>
			Effect.promise(async () => {
				if (file === "/usr/bin/sips") {
					const input = args[args.indexOf("--out") - 1] ?? "";
					calls.push({ file, args, input: await readFile(input) });
					const sips = script.sips ?? { exitCode: 0, output: JPEG };
					if (sips.output) await writeFile(args.at(-1) ?? "", sips.output);
					return {
						stdout: "",
						stderr: "sips said no",
						exitCode: sips.exitCode,
					};
				}
				calls.push({ file, args });
				return args.at(-1) === "JPEGPhoto"
					? script.jpegPhoto
					: (script.picture ?? ok(""));
			}),
		makeRunner: () => () => Promise.reject(new Error("unused")),
		metrics: Effect.die("unused"),
		shutdown: Effect.void,
	};
	return { calls, service };
};

const read = (script: Script) => {
	const fake = fakeSubprocess(script);
	return AccountPicture.pipe(
		Effect.flatMap((picture) => picture.read),
		Effect.provide(AccountPictureLive),
		Effect.provideService(Subprocess, fake.service),
		Effect.match({
			onFailure: (failure) => ({ failure, picture: undefined }),
			onSuccess: (picture) => ({
				failure: undefined,
				picture: Option.getOrNull(picture),
			}),
		}),
		Effect.map((outcome) => ({ ...outcome, calls: fake.calls })),
	);
};

/** Whether any resize's temporary directory, named by its sips output path, still exists. */
const resizeDirectoryLeft = (
	calls: readonly { readonly file: string; readonly args: readonly string[] }[],
) =>
	calls.some(
		(call) =>
			call.file === "/usr/bin/sips" &&
			existsSync(dirname(call.args.at(-1) ?? "")),
	);

describe.skipIf(process.platform !== "darwin")("account picture layer", () => {
	it.effect("resizes a JPEGPhoto without reading the Picture path", () =>
		Effect.gen(function* () {
			const { picture, calls } = yield* read({
				jpegPhoto: ok("JPEGPhoto:\n ffd8 ffe0\n<0102>\n"),
			});
			expect(picture).toEqual(Buffer.from(JPEG));
			expect(calls.map((call) => call.args.at(-1) ?? "")).not.toContain(
				"Picture",
			);
			const sips = calls.find((call) => call.file === "/usr/bin/sips");
			expect([...(sips?.input ?? [])]).toEqual([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
			expect(sips?.args.slice(0, 8)).toEqual([
				"-s",
				"format",
				"jpeg",
				"-s",
				"formatOptions",
				"75",
				"-Z",
				"160",
			]);
			expect(resizeDirectoryLeft(calls)).toBe(false);
		}),
	);

	for (const stdout of ["JPEGPhoto:", "JPEGPhoto: abc", "JPEGPhoto: zz"])
		it.effect(
			`falls back to the Picture file for ${JSON.stringify(stdout)}`,
			() =>
				Effect.gen(function* () {
					const directory = yield* Effect.promise(() =>
						mkdtemp(join(tmpdir(), "picture-test-")),
					);
					const file = join(directory, "me.tiff");
					writeFileSync(file, "tiff bytes");
					const { picture, calls } = yield* read({
						jpegPhoto: ok(stdout),
						picture: ok(`Picture:\n ${file}\n`),
					});
					yield* Effect.promise(() => rm(directory, { recursive: true }));
					expect(picture).toEqual(Buffer.from(JPEG));
					const sips = calls.find((call) => call.file === "/usr/bin/sips");
					expect(sips?.input?.toString()).toBe("tiff bytes");
				}),
		);

	it.effect("is none when Picture names no absolute path", () =>
		Effect.gen(function* () {
			const { failure, picture, calls } = yield* read({
				jpegPhoto: ok(""),
				picture: ok("Picture:\n relative.tiff\n"),
			});
			expect({ failure, picture }).toEqual({
				failure: undefined,
				picture: null,
			});
			expect(calls.some((call) => call.file === "/usr/bin/sips")).toBe(false);
		}),
	);

	it.effect("is none when the Picture file is over 16 MiB", () =>
		Effect.gen(function* () {
			const directory = yield* Effect.promise(() =>
				mkdtemp(join(tmpdir(), "picture-test-")),
			);
			const file = join(directory, "huge.tiff");
			writeFileSync(file, "");
			truncateSync(file, 16 * 1024 * 1024 + 1);
			const { failure, picture } = yield* read({
				jpegPhoto: ok(""),
				picture: ok(`Picture: ${file}`),
			});
			yield* Effect.promise(() => rm(directory, { recursive: true }));
			expect({ failure, picture }).toEqual({
				failure: undefined,
				picture: null,
			});
		}),
	);

	it.effect("is none when the resize is over 128 KiB or not a JPEG", () =>
		Effect.gen(function* () {
			for (const output of [
				new Uint8Array(128 * 1024 + 1).fill(0xff),
				Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
				Uint8Array.from([0xff, 0x00]),
			]) {
				const { failure, picture } = yield* read({
					jpegPhoto: ok("JPEGPhoto: ffd8"),
					sips: { exitCode: 0, output },
				});
				expect({ failure, picture }).toEqual({
					failure: undefined,
					picture: null,
				});
			}
		}),
	);

	it.effect("fails when dscl, sips or the Picture file fail", () =>
		Effect.gen(function* () {
			for (const script of [
				{ jpegPhoto: { stdout: "", stderr: "no such user\n", exitCode: 56 } },
				{
					jpegPhoto: ok(""),
					picture: { stdout: "", stderr: "", exitCode: 1 },
				},
				{ jpegPhoto: ok(""), picture: ok("Picture: /nonexistent/x.tiff") },
				{ jpegPhoto: ok("JPEGPhoto: ffd8"), sips: { exitCode: 13 } },
			] satisfies Script[]) {
				const { failure, calls } = yield* read(script);
				expect(failure?.message).toBe("Couldn't read the Mac account picture");
				expect(resizeDirectoryLeft(calls)).toBe(false);
			}
			const { failure } = yield* read({
				jpegPhoto: { stdout: "", stderr: "no such user\n", exitCode: 56 },
			});
			expect(failure?.cause).toEqual(
				new Error("/usr/bin/dscl exited with code 56: no such user"),
			);
		}),
	);
});
