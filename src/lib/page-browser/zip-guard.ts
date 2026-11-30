// Extracts an untrusted zip into a new, empty directory. Every name, type and
// size is checked against the central directory and each local header before
// the first write; data is checked as it streams (declared size, CRC-32).
// Refuses anything that could write outside the destination, every symlink
// and special file, encryption, Zip64 and multi-disk archives.

import { createReadStream, createWriteStream } from "node:fs";
import { chmod, type FileHandle, mkdir, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import { Data, Effect } from "effect";

export interface ZipLimits {
	readonly maxEntries: number;
	readonly maxEntryBytes: number;
	readonly maxTotalBytes: number;
}

export class ZipRejected extends Data.TaggedError("ZipRejected")<{
	readonly reason: string;
}> {}

interface Entry {
	readonly name: string;
	readonly path: readonly string[];
	readonly directory: boolean;
	readonly executable: boolean;
	readonly method: number;
	readonly crc: number;
	readonly compressedSize: number;
	readonly size: number;
	readonly dataStart: number;
}

const END_RECORD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const FILE_TYPE = 0o170000;
const REGULAR = 0o100000;
const DIRECTORY = 0o040000;
const SYMLINK = 0o120000;
/** Control characters, backslash (a separator on Windows) and colon (drive letters, NTFS streams). */
const isUnsafeCharacter = (character: string) => {
	const code = character.charCodeAt(0);
	return (
		code < 0x20 || code === 0x7f || character === "\\" || character === ":"
	);
};
const utf8 = new TextDecoder("utf-8", { fatal: true });

const reject = (reason: string): never => {
	throw new ZipRejected({ reason });
};

const readAt = async (
	handle: FileHandle,
	position: number,
	length: number,
): Promise<Buffer> => {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await handle.read(buffer, 0, length, position);
	return bytesRead === length ? buffer : reject("truncated archive");
};

/** Path segments of a safe relative name, or undefined. */
const segmentsOf = (name: string): readonly string[] | undefined => {
	const body = name.endsWith("/") ? name.slice(0, -1) : name;
	if (body === "" || body.startsWith("/") || [...body].some(isUnsafeCharacter))
		return undefined;
	const segments = body.split("/");
	return segments.some((s) => s === "" || s === "." || s === "..")
		? undefined
		: segments;
};

const decodeName = (bytes: Buffer, flags: number): string => {
	// Without the UTF-8 flag a name is CP437; only its ASCII subset is unambiguous.
	if ((flags & 0x800) === 0 && bytes.some((byte) => byte >= 0x80))
		return reject("unsafe entry name (not ASCII and not flagged UTF-8)");
	try {
		return utf8.decode(bytes);
	} catch {
		return reject("unsafe entry name (not UTF-8)");
	}
};

const readEntries = async (
	handle: FileHandle,
	limits: ZipLimits,
): Promise<readonly Entry[]> => {
	const { size: archiveSize } = await handle.stat();
	const tailLength = Math.min(archiveSize, 22 + 0xffff);
	const tail = await readAt(handle, archiveSize - tailLength, tailLength);
	let endAt = -1;
	for (let i = tail.length - 22; i >= 0 && endAt < 0; i--) {
		if (
			tail.readUInt32LE(i) === END_RECORD &&
			i + 22 + tail.readUInt16LE(i + 20) === tail.length
		)
			endAt = i;
	}
	if (endAt < 0) return reject("not a zip archive: no end record");
	const endOffset = archiveSize - tailLength + endAt;
	if (endAt >= 20 && tail.readUInt32LE(endAt - 20) === ZIP64_LOCATOR)
		reject("Zip64 archives are not supported");
	const end = tail.subarray(endAt, endAt + 22);
	const count = end.readUInt16LE(10);
	const centralSize = end.readUInt32LE(12);
	const centralOffset = end.readUInt32LE(16);
	if (
		end.readUInt16LE(4) !== 0 ||
		end.readUInt16LE(6) !== 0 ||
		end.readUInt16LE(8) !== count
	)
		reject("multi-disk archives are not supported");
	if (count === 0xffff || centralOffset === 0xffffffff)
		reject("Zip64 archives are not supported");
	if (count > limits.maxEntries)
		reject(`too many entries: ${count} (limit ${limits.maxEntries})`);
	if (centralOffset + centralSize > endOffset)
		reject("truncated archive: central directory runs past the end record");

	const central = await readAt(handle, centralOffset, centralSize);
	const entries: Entry[] = [];
	const seen = new Set<string>();
	let total = 0;
	let p = 0;
	for (let index = 0; index < count; index++) {
		if (p + 46 > central.length || central.readUInt32LE(p) !== CENTRAL_HEADER)
			reject("truncated archive: bad central directory");
		const madeBy = central.readUInt16LE(p + 4);
		const flags = central.readUInt16LE(p + 8);
		const method = central.readUInt16LE(p + 10);
		const crc = central.readUInt32LE(p + 16);
		const compressedSize = central.readUInt32LE(p + 20);
		const size = central.readUInt32LE(p + 24);
		const nameLength = central.readUInt16LE(p + 28);
		const external = central.readUInt32LE(p + 38);
		const localOffset = central.readUInt32LE(p + 42);
		const nameBytes = central.subarray(p + 46, p + 46 + nameLength);
		if (nameBytes.length !== nameLength)
			reject("truncated archive: bad central directory");
		p +=
			46 +
			nameLength +
			central.readUInt16LE(p + 30) +
			central.readUInt16LE(p + 32);

		if ([compressedSize, size, localOffset].includes(0xffffffff))
			reject("Zip64 entries are not supported");
		if (flags & 1) reject("encrypted entries are not supported");
		if (method !== 0 && method !== 8)
			reject(`compression method ${method} is not supported`);
		const name = decodeName(nameBytes, flags);
		const path =
			segmentsOf(name) ?? reject(`unsafe entry name ${JSON.stringify(name)}`);

		// Unix (3) and macOS (19) keep st_mode in the high half of the external attributes.
		const unix = [3, 19].includes(madeBy >>> 8);
		const mode = unix ? external >>> 16 : 0;
		const type = mode & FILE_TYPE;
		if (type === SYMLINK) reject(`symlink entry ${name} is not allowed`);
		if (![0, REGULAR, DIRECTORY].includes(type))
			reject(`unsupported entry type ${type.toString(8)} for ${name}`);
		const directory =
			name.endsWith("/") ||
			type === DIRECTORY ||
			(!unix && (external & 0x10) !== 0);
		if (directory && size !== 0) reject(`directory entry ${name} has data`);
		if (size > limits.maxEntryBytes)
			reject(
				`entry ${name} is ${size} bytes, which exceeds the per-entry limit of ${limits.maxEntryBytes}`,
			);
		total += size;

		const key = path.join("/").normalize("NFC").toLowerCase();
		if (seen.has(key)) reject(`duplicate entry ${name}`);
		seen.add(key);

		if (localOffset + 30 > centralOffset)
			reject(`entry ${name} runs past its data into the central directory`);
		const local = await readAt(handle, localOffset, 30);
		const localNameLength = local.readUInt16LE(26);
		const localName = await readAt(handle, localOffset + 30, localNameLength);
		if (local.readUInt32LE(0) !== LOCAL_HEADER || !localName.equals(nameBytes))
			reject(`local header for ${name} names a different file`);
		const dataStart =
			localOffset + 30 + localNameLength + local.readUInt16LE(28);
		if (dataStart + compressedSize > centralOffset)
			reject(`entry ${name} runs past its data into the central directory`);

		entries.push({
			name,
			path,
			directory,
			executable: (mode & 0o111) !== 0,
			method,
			crc,
			compressedSize,
			size,
			dataStart,
		});
	}
	if (p !== central.length) reject("truncated archive: bad central directory");
	if (total > limits.maxTotalBytes)
		reject(
			`entries total ${total} bytes, which exceeds the total limit of ${limits.maxTotalBytes}`,
		);
	return entries;
};

const writeEntry = async (
	archivePath: string,
	destination: string,
	entry: Entry,
	signal: AbortSignal,
): Promise<void> => {
	const target = join(destination, ...entry.path);
	if (entry.directory) {
		await mkdir(target, { recursive: true });
		return;
	}
	await mkdir(dirname(target), { recursive: true });
	let written = 0;
	let crc = 0;
	const check = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			written += chunk.length;
			if (written > entry.size) {
				done(
					new ZipRejected({
						reason: `entry ${entry.name} inflates to more data than declared (${entry.size} bytes)`,
					}),
				);
				return;
			}
			crc = crc32(chunk, crc);
			done(null, chunk);
		},
	});
	const source =
		entry.compressedSize === 0
			? Readable.from([])
			: createReadStream(archivePath, {
					start: entry.dataStart,
					end: entry.dataStart + entry.compressedSize - 1,
				});
	// Exclusive create: a name that already exists (case-folded too) is never overwritten.
	const out = createWriteStream(target, { flags: "wx", mode: 0o600 });
	if (entry.method === 8)
		await pipeline(source, createInflateRaw(), check, out, { signal });
	else await pipeline(source, check, out, { signal });
	if (written !== entry.size)
		reject(
			`entry ${entry.name} has less data than declared (${written} of ${entry.size} bytes)`,
		);
	if (crc !== entry.crc)
		reject(`entry ${entry.name} fails its CRC-32 checksum`);
	await chmod(target, entry.executable ? 0o755 : 0o644);
};

const extract = async (
	archivePath: string,
	destination: string,
	limits: ZipLimits,
	signal: AbortSignal,
) => {
	if ((await readdir(destination)).length > 0)
		reject(`destination ${destination} is not empty`);
	const handle = await open(archivePath, "r");
	let entries: readonly Entry[];
	try {
		entries = await readEntries(handle, limits);
	} finally {
		await handle.close();
	}
	let bytes = 0;
	for (const entry of entries) {
		signal.throwIfAborted();
		try {
			await writeEntry(archivePath, destination, entry, signal);
		} catch (error) {
			if (error instanceof ZipRejected) throw error;
			reject(
				`could not write ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		bytes += entry.size;
	}
	return { entries: entries.length, bytes };
};

/**
 * Extract `archivePath` into `destination`, which must be an existing empty
 * directory. On rejection the destination may hold a partial tree; the caller
 * owns it and removes it.
 */
export const extractZip = (
	archivePath: string,
	destination: string,
	limits: ZipLimits,
): Effect.Effect<
	{ readonly entries: number; readonly bytes: number },
	ZipRejected
> =>
	Effect.tryPromise({
		try: (signal) => extract(archivePath, destination, limits, signal),
		catch: (error) =>
			error instanceof ZipRejected
				? error
				: new ZipRejected({
						reason: `could not read the archive: ${error instanceof Error ? error.message : String(error)}`,
					}),
	});
