// Builds zip archives byte by byte, including malformed and hostile ones the
// usual zip tools refuse to write: absolute and ".." names, symlinks, lying
// sizes and checksums, names that differ between the two headers.
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipFixtureEntry {
	readonly name: string | Uint8Array;
	readonly data?: string | Uint8Array;
	/** st_mode, type bits included. Defaults to a plain file, or a directory for names ending in "/". */
	readonly mode?: number;
	/** 0 stored, 8 deflate. Defaults to deflate when there is data. */
	readonly method?: number;
	/** Uncompressed size written to both headers, when it should lie. */
	readonly declaredSize?: number;
	readonly crc?: number;
	/** General purpose flags. Defaults to 0x800 (UTF-8 names). */
	readonly flags?: number;
	/** Name in the local header, when it should differ from the central directory. */
	readonly localName?: string;
}

const bytes = (value: string | Uint8Array): Buffer =>
	typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);

export const buildZip = (entries: readonly ZipFixtureEntry[]): Buffer => {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = bytes(entry.name);
		const data = bytes(entry.data ?? "");
		const method = entry.method ?? (data.length > 0 ? 8 : 0);
		const compressed = method === 8 ? deflateRawSync(data) : data;
		const isDirectory = name.at(-1) === 0x2f;
		const mode = entry.mode ?? (isDirectory ? 0o040755 : 0o100644);
		const size = entry.declaredSize ?? data.length;
		const crc = entry.crc ?? crc32(data);
		const flags = entry.flags ?? 0x800;
		const localName =
			entry.localName === undefined ? name : bytes(entry.localName);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(localName.length, 26);
		locals.push(local, localName, compressed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x0314, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(compressed.length, 20);
		central.writeUInt32LE(size, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(mode * 0x10000, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);

		offset += local.length + localName.length + compressed.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
};

/** Offset of the end-of-central-directory record in a buildZip archive. */
export const endRecordOffset = (archive: Buffer): number => archive.length - 22;
