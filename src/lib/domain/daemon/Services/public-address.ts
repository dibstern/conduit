// Address classification for the public-only proxy (conduit-test-1h0n3.4).
// Pure: it decides from the address bytes and the host's own addresses alone,
// so the proxy can check every address it is about to connect to and say why
// it refused one.
import { isIP } from "node:net";

export type AddressRefusalReason =
	| "unspecified"
	| "loopback"
	| "private"
	| "link-local"
	| "cgnat"
	| "multicast"
	| "broadcast"
	// 198.18.0.0/15. Fake-IP DNS proxies (Clash, Surge) answer from here, so a
	// public name resolving into it means the system resolver is one of those.
	| "benchmarking"
	| "reserved"
	| "own-address"
	| "invalid";

/** How an IPv4 address was carried inside the IPv6 address that was refused. */
export type Ipv4Embedding =
	| "ipv4-mapped"
	| "ipv4-compatible"
	| "nat64"
	| "6to4";

export type AddressVerdict =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly reason: AddressRefusalReason;
			readonly via?: Ipv4Embedding;
	  };

type Bytes = ReadonlyArray<number>;
type Prefix = { readonly bytes: Bytes; readonly bits: number };

const ipv6Bytes = (text: string): Bytes => {
	const bytesOf = (part: string): Array<number> =>
		part === ""
			? []
			: part.split(":").flatMap((word) => {
					if (word.includes(".")) return word.split(".").map(Number);
					const value = Number.parseInt(word, 16);
					return [value >> 8, value & 0xff];
				});
	const [head = "", tail] = text.split("::");
	if (tail === undefined) return bytesOf(head);
	const before = bytesOf(head);
	const after = bytesOf(tail);
	return [
		...before,
		...new Array<number>(16 - before.length - after.length).fill(0),
		...after,
	];
};

/** IPv4 as 4 bytes, IPv6 as 16, or undefined for anything else. */
const parse = (address: string): Bytes | undefined => {
	switch (isIP(address)) {
		case 4:
			return address.split(".").map(Number);
		case 6:
			return ipv6Bytes(address.split("%")[0] ?? "");
		default:
			return undefined;
	}
};

const prefix = (cidr: string): Prefix => {
	const [address = "", bits = ""] = cidr.split("/");
	const bytes = parse(address);
	if (bytes === undefined) throw new Error(`bad CIDR ${cidr}`);
	return { bytes, bits: Number(bits) };
};

const within = (bytes: Bytes, { bytes: base, bits }: Prefix): boolean => {
	if (bytes.length !== base.length) return false;
	for (let index = 0; index * 8 < bits; index++) {
		const mask = (0xff << (8 - Math.min(8, bits - index * 8))) & 0xff;
		if ((((bytes[index] ?? 0) ^ (base[index] ?? 0)) & mask) !== 0) return false;
	}
	return true;
};

// First match wins, so a narrower range must precede a wider one it sits in.
const RANGES: ReadonlyArray<
	Prefix & { readonly reason: AddressRefusalReason }
> = (
	[
		["0.0.0.0/8", "unspecified"],
		["10.0.0.0/8", "private"],
		["100.64.0.0/10", "cgnat"],
		["127.0.0.0/8", "loopback"],
		["169.254.0.0/16", "link-local"],
		["172.16.0.0/12", "private"],
		// IETF protocol assignments. 192.0.0.9 and 192.0.0.10 are globally
		// reachable PCP and TURN anycast, but no page has reason to reach them.
		["192.0.0.0/24", "reserved"],
		// Documentation, as are 198.51.100.0/24 and 203.0.113.0/24.
		["192.0.2.0/24", "reserved"],
		["192.168.0.0/16", "private"],
		["198.18.0.0/15", "benchmarking"],
		["198.51.100.0/24", "reserved"],
		["203.0.113.0/24", "reserved"],
		["224.0.0.0/4", "multicast"],
		["255.255.255.255/32", "broadcast"],
		["240.0.0.0/4", "reserved"],
		["::/128", "unspecified"],
		["::1/128", "loopback"],
		// Local-use NAT64 (RFC 8215) places the IPv4 by a network-chosen prefix
		// length, so it cannot be read back; it is never public either way.
		["64:ff9b:1::/48", "private"],
		// Teredo obfuscates its IPv4 and is a tunnel, never a plain destination.
		["2001::/32", "reserved"],
		["2001:2::/48", "benchmarking"],
		// Documentation.
		["2001:db8::/32", "reserved"],
		["fc00::/7", "private"],
		["fec0::/10", "private"],
		["fe80::/10", "link-local"],
		["ff00::/8", "multicast"],
	] as const
).map(([cidr, reason]) => ({ ...prefix(cidr), reason }));

const EMBEDDINGS: ReadonlyArray<
	Prefix & { readonly via: Ipv4Embedding; readonly offset: number }
> = (
	[
		["::ffff:0:0/96", "ipv4-mapped", 12],
		["64:ff9b::/96", "nat64", 12],
		["2002::/16", "6to4", 2],
		["::/96", "ipv4-compatible", 12],
	] as const
).map(([cidr, via, offset]) => ({ ...prefix(cidr), via, offset }));

// IANA hands out IPv6 global unicast from 2000::/3 only.
const GLOBAL_UNICAST = prefix("2000::/3");

const refused = (
	reason: AddressRefusalReason,
	via?: Ipv4Embedding,
): AddressVerdict =>
	via === undefined
		? { allowed: false, reason }
		: { allowed: false, reason, via };

const classifyBytes = (
	bytes: Bytes,
	own: ReadonlyArray<Bytes>,
): AddressVerdict => {
	const range = RANGES.find((candidate) => within(bytes, candidate));
	if (range !== undefined) return refused(range.reason);
	const embedding = EMBEDDINGS.find((candidate) => within(bytes, candidate));
	if (embedding !== undefined) {
		const ipv4 = bytes.slice(embedding.offset, embedding.offset + 4);
		const inner = classifyBytes(ipv4, own);
		if (!inner.allowed) return refused(inner.reason, embedding.via);
		// Deprecated (RFC 4291) and never a public destination.
		if (embedding.via === "ipv4-compatible") return refused("reserved");
	} else if (bytes.length === 16 && !within(bytes, GLOBAL_UNICAST)) {
		return refused("reserved");
	}
	const isOwn = own.some(
		(address) =>
			address.length === bytes.length &&
			address.every((byte, index) => byte === bytes[index]),
	);
	return isOwn ? refused("own-address") : { allowed: true };
};

/**
 * Whether the proxy may connect to `address`. Range reasons win over
 * own-address, so the host's loopback or LAN address still says which it is.
 * Anything that is not one canonical IPv4 or IPv6 address is refused.
 */
export const classifyAddress = (
	address: string,
	ownAddresses: ReadonlyArray<string>,
): AddressVerdict => {
	const bytes = parse(address);
	if (bytes === undefined) return refused("invalid");
	const own = ownAddresses
		.map(parse)
		.filter((entry): entry is Bytes => entry !== undefined);
	return classifyBytes(bytes, own);
};
