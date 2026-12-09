import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { AccountPicture } from "../Services/account-picture.js";
import { cachedForReads } from "../Services/read-request.js";
import {
	Subprocess,
	type SubprocessResult,
	type SubprocessService,
} from "../Services/subprocess.js";

const filesystem = <A>(operation: () => Promise<A>) =>
	Effect.tryPromise(operation);

type Command = (
	file: string,
	args: string[],
) => Effect.Effect<SubprocessResult, Error>;

// JPEGPhoto is ~800 KB of hex, so a busy daemon needs seconds to drain it.
const checkedCommand =
	(subprocess: SubprocessService): Command =>
	(file, args) =>
		subprocess
			.run(file, args, { timeoutMs: 15_000, maxBuffer: 16 * 1024 * 1024 })
			.pipe(
				Effect.flatMap((result) =>
					result.exitCode === 0
						? Effect.succeed(result)
						: Effect.fail(
								new Error(
									`${file} exited with code ${result.exitCode}: ${result.stderr.trim()}`,
								),
							),
				),
			);

const decodeJpegPhoto = (stdout: string): Uint8Array | undefined => {
	const hex = stdout.replace(/^JPEGPhoto:\s*/, "").replace(/[\s<>]/g, "");
	return hex.length > 0 && hex.length % 2 === 0 && /^[0-9a-f]+$/i.test(hex)
		? Buffer.from(hex, "hex")
		: undefined;
};

/** The account's Picture file, which may be any image format, when it's small enough. */
const readPictureFile = (command: Command, account: string) =>
	Effect.gen(function* () {
		const { stdout } = yield* command("/usr/bin/dscl", [
			".",
			"-read",
			account,
			"Picture",
		]);
		const picturePath = stdout
			.replace(/^Picture:\s*/, "")
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.startsWith("/"));
		if (
			!picturePath ||
			(yield* filesystem(() => stat(picturePath))).size > 16 * 1024 * 1024
		)
			return Option.none<Uint8Array>();
		return Option.some<Uint8Array>(
			yield* filesystem(() => readFile(picturePath)),
		);
	});

/** A JPEG of at most 160px and 128 KiB, or none. */
const resizeToAvatar = (command: Command, bytes: Uint8Array) =>
	Effect.acquireUseRelease(
		filesystem(() => mkdtemp(join(tmpdir(), "conduit-avatar-"))),
		(directory) =>
			Effect.gen(function* () {
				const input = join(directory, "account-picture");
				const output = join(directory, "avatar.jpg");
				yield* filesystem(() => writeFile(input, bytes, { mode: 0o600 }));
				yield* command("/usr/bin/sips", [
					"-s",
					"format",
					"jpeg",
					"-s",
					"formatOptions",
					"75",
					"-Z",
					"160",
					input,
					"--out",
					output,
				]);
				if ((yield* filesystem(() => stat(output))).size > 128 * 1024)
					return Option.none<Uint8Array>();
				const resized = yield* filesystem(() => readFile(output));
				return resized[0] === 0xff && resized[1] === 0xd8
					? Option.some<Uint8Array>(resized)
					: Option.none<Uint8Array>();
			}),
		(directory) =>
			filesystem(() => rm(directory, { recursive: true, force: true })).pipe(
				Effect.orDie,
			),
	);

const readMacPicture = (subprocess: SubprocessService) =>
	Effect.gen(function* () {
		const command = checkedCommand(subprocess);
		const account = yield* Effect.try(() => `/Users/${userInfo().username}`);
		// Failed reads must not fall through to the stock Picture image.
		const { stdout } = yield* command("/usr/bin/dscl", [
			".",
			"-read",
			account,
			"JPEGPhoto",
		]);
		const photo = decodeJpegPhoto(stdout);
		const source = photo
			? Option.some(photo)
			: yield* readPictureFile(command, account);
		return Option.isSome(source)
			? yield* resizeToAvatar(command, source.value)
			: Option.none<Uint8Array>();
	}).pipe(
		Effect.mapError(
			(cause) => new Error("Couldn't read the Mac account picture", { cause }),
		),
	);

export const AccountPictureNone = Layer.succeed(AccountPicture, {
	read: Effect.succeed(Option.none()),
});

export const AccountPictureLive =
	process.platform === "darwin"
		? Layer.effect(
				AccountPicture,
				// The lookup takes seconds on a busy daemon. Ten minutes is late
				// enough to notice a new picture.
				Effect.gen(function* () {
					const subprocess = yield* Subprocess;
					const { get } = yield* cachedForReads(
						readMacPicture(subprocess),
						"10 minutes",
					);
					return AccountPicture.of({ read: get });
				}),
			)
		: AccountPictureNone;
