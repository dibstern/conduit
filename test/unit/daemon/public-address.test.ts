// Isolated tests for the public-only proxy's address classifier
// (conduit-test-1h0n3.4). Written before the classifier.
//
// Ways the classifier could fail, each covered below:
//  1. It misses a refused IPv4 range: unspecified 0/8, private 10/8,
//     172.16/12 and 192.168/16, CGNAT 100.64/10, loopback 127/8, link-local
//     169.254/16, benchmarking 198.18/15 (where fake-IP DNS proxies answer),
//     IETF protocol assignments 192.0.0/24 (whole, though 192.0.0.9 and
//     192.0.0.10 are anycast services), documentation 192.0.2/24,
//     198.51.100/24 and 203.0.113/24, multicast 224/4, reserved 240/4,
//     broadcast 255.255.255.255.
//  2. Off by one at a CIDR edge: it refuses the public neighbour just outside
//     a range, or allows the last address inside it.
//  3. It names the wrong reason (CGNAT reported as private, broadcast as
//     reserved), so a blocked request is explained wrongly.
//  4. It misses an IPv6 range: ::, ::1, ULA fc00::/7 (fc and fd), link-local
//     fe80::/10 (up to febf), old site-local fec0::/10, multicast ff00::/8,
//     Teredo 2001::/32, local-use NAT64 64:ff9b:1::/48, benchmarking
//     2001:2::/48, documentation 2001:db8::/32, or anything outside global
//     unicast 2000::/3 that is not a decoded IPv4 embedding (discard-only
//     100::/64, RFC 6145 translated ::ffff:0:a.b.c.d).
//  5. It treats two spellings of one IPv6 address differently: uncompressed,
//     leading zeros, upper case, a zone id (fe80::1%lo0).
//  6. It misses an IPv4 address embedded in IPv6: IPv4-mapped (dotted and
//     hex), IPv4-compatible, NAT64 64:ff9b::/96 and 6to4 2002::/16. The
//     refusal should name the embedded reason and how it was embedded.
//  7. It over-refuses: NAT64, 6to4 or mapped forms of a public IPv4 are how
//     IPv6-only networks reach the internet, so they must stay allowed.
//  8. It reads the embedded IPv4 from the wrong bits: 6to4 carries it in bits
//     16-47, NAT64 and mapped in the last 32.
//  9. Own addresses: it misses an exact match (IPv4 or IPv6), misses one in an
//     embedded form, matches a neighbour, trips on a zone id or a junk entry
//     in the host's list.
// 10. Precedence: own-address hides the range reason. The host's loopback or
//     LAN address must still say loopback or private.
// 11. It fails open on input that is not one canonical IP address: empty,
//     host names, the short and numeric forms getaddrinfo accepts (127.1,
//     2130706433, 0x7f.0.0.1), out-of-range octets, too many groups, padding.
//     Anything it cannot parse is refused.
// 12. It refuses ordinary public addresses, for example letting the Teredo
//     prefix 2001::/32 swallow 2001:4860::/32.

import { describe, expect, it } from "vitest";
import { classifyAddress } from "../../../src/lib/domain/daemon/Services/public-address.js";

const refused = (reason: string, via?: string) =>
	via === undefined
		? { allowed: false, reason }
		: { allowed: false, reason, via };
const allowed = { allowed: true };

const expectAll = (
	cases: ReadonlyArray<readonly [string, object]>,
	own: ReadonlyArray<string> = [],
) => {
	for (const [address, verdict] of cases) {
		expect({ address, verdict: classifyAddress(address, own) }).toEqual({
			address,
			verdict,
		});
	}
};

describe("classifyAddress", () => {
	it("refuses every non-public IPv4 range with its own reason (1, 3)", () => {
		expectAll([
			["0.0.0.0", refused("unspecified")],
			["0.1.2.3", refused("unspecified")],
			["10.0.0.1", refused("private")],
			["172.16.0.1", refused("private")],
			["192.168.1.1", refused("private")],
			["100.64.0.1", refused("cgnat")],
			["127.0.0.1", refused("loopback")],
			["127.255.255.254", refused("loopback")],
			["169.254.169.254", refused("link-local")],
			["198.18.0.1", refused("benchmarking")],
			["192.0.0.0", refused("reserved")],
			["192.0.0.9", refused("reserved")],
			["192.0.0.170", refused("reserved")],
			["192.0.2.0", refused("reserved")],
			["198.51.100.0", refused("reserved")],
			["203.0.113.0", refused("reserved")],
			["203.0.113.7", refused("reserved")],
			["224.0.0.251", refused("multicast")],
			["239.255.255.250", refused("multicast")],
			["240.0.0.1", refused("reserved")],
			["255.255.255.255", refused("broadcast")],
		]);
	});

	it("holds every IPv4 CIDR edge (2)", () => {
		expectAll([
			["9.255.255.255", allowed],
			["10.255.255.255", refused("private")],
			["11.0.0.0", allowed],
			["100.63.255.255", allowed],
			["100.127.255.255", refused("cgnat")],
			["100.128.0.0", allowed],
			["126.255.255.255", allowed],
			["128.0.0.0", allowed],
			["169.253.255.255", allowed],
			["169.254.255.255", refused("link-local")],
			["169.255.0.0", allowed],
			["191.255.255.255", allowed],
			["192.0.0.255", refused("reserved")],
			["192.0.1.0", allowed],
			["192.0.1.255", allowed],
			["192.0.2.255", refused("reserved")],
			["192.0.3.0", allowed],
			["172.15.255.255", allowed],
			["172.31.255.255", refused("private")],
			["172.32.0.0", allowed],
			["192.167.255.255", allowed],
			["192.168.255.255", refused("private")],
			["192.169.0.0", allowed],
			["198.17.255.255", allowed],
			["198.19.255.255", refused("benchmarking")],
			["198.20.0.0", allowed],
			["198.51.99.255", allowed],
			["198.51.100.255", refused("reserved")],
			["198.51.101.0", allowed],
			["203.0.112.255", allowed],
			["203.0.113.255", refused("reserved")],
			["203.0.114.0", allowed],
			["223.255.255.255", allowed],
			["224.0.0.0", refused("multicast")],
			["255.255.255.254", refused("reserved")],
		]);
	});

	it("refuses every non-public IPv6 range (4)", () => {
		expectAll([
			["::", refused("unspecified")],
			["::1", refused("loopback")],
			["fc00::1", refused("private")],
			["fd03:cf02:9272:48c7:c11:7b26:e92c:b749", refused("private")],
			["fe80::1", refused("link-local")],
			["febf:ffff::1", refused("link-local")],
			["fec0::1", refused("private")],
			["ff02::fb", refused("multicast")],
			["2001::1", refused("reserved")],
			["2001:0:4136:e378:8000:63bf:3fff:fdd2", refused("reserved")],
			["64:ff9b:1::a00:1", refused("private")],
			["2001:2::1", refused("benchmarking")],
			["2001:db8::1", refused("reserved")],
			["100::1", refused("reserved")],
			["::ffff:0:7f00:1", refused("reserved")],
			["1fff:ffff::1", refused("reserved")],
			["4000::1", refused("reserved")],
			["2001:3::1", allowed],
		]);
	});

	it("reads every spelling of an IPv6 address the same way (5)", () => {
		expectAll([
			["0:0:0:0:0:0:0:1", refused("loopback")],
			["0000:0000::0001", refused("loopback")],
			["0:0:0:0:0:0:0:0", refused("unspecified")],
			["FE80::1", refused("link-local")],
			["fe80::1%lo0", refused("link-local")],
			["fe80::1%en0", refused("link-local")],
			["FD7A:115C:A1E0::F401:628E", refused("private")],
		]);
	});

	it("refuses IPv4 embedded in IPv6 with the embedded reason (6, 8)", () => {
		expectAll([
			["::ffff:127.0.0.1", refused("loopback", "ipv4-mapped")],
			["::ffff:7f00:1", refused("loopback", "ipv4-mapped")],
			["::FFFF:A9FE:A9FE", refused("link-local", "ipv4-mapped")],
			["0:0:0:0:0:ffff:c0a8:101", refused("private", "ipv4-mapped")],
			["::7f00:1", refused("loopback", "ipv4-compatible")],
			["::10.0.0.1", refused("private", "ipv4-compatible")],
			["64:ff9b::7f00:1", refused("loopback", "nat64")],
			["64:ff9b::10.0.0.1", refused("private", "nat64")],
			["64:ff9b::6440:1", refused("cgnat", "nat64")],
			["64:ff9b::a9fe:a9fe", refused("link-local", "nat64")],
			["2002:7f00:1::", refused("loopback", "6to4")],
			["2002:c0a8:101::1", refused("private", "6to4")],
			["2002:a9fe:a9fe:1:2:3:4:5", refused("link-local", "6to4")],
			["2002:7f00:1::808:808", refused("loopback", "6to4")],
			["2002::", refused("unspecified", "6to4")],
			["::ffff:192.0.2.1", refused("reserved", "ipv4-mapped")],
			["::ffff:c000:9", refused("reserved", "ipv4-mapped")],
			["64:ff9b::c633:6401", refused("reserved", "nat64")],
			["2002:cb00:7101::1", refused("reserved", "6to4")],
		]);
	});

	it("allows embedded forms of public IPv4 (7, 8)", () => {
		expectAll([
			["::ffff:8.8.8.8", allowed],
			["64:ff9b::808:808", allowed],
			["64:ff9b::1.1.1.1", allowed],
			["2002:808:808::7f00:1", allowed],
		]);
	});

	it("refuses an IPv4-compatible address even when its IPv4 is public (6)", () => {
		// ::/96 is deprecated and never a public destination.
		expectAll([["::808:808", refused("reserved")]]);
	});

	it("refuses the host's own public addresses, exactly (9)", () => {
		const own = [
			"8.8.4.4",
			"2a01:4f8:1:2::7",
			"fe80::aede:48ff:fe00:1122%en0",
			"not an address",
			"",
		];
		expectAll(
			[
				["8.8.4.4", refused("own-address")],
				["2a01:4f8:1:2:0:0:0:7", refused("own-address")],
				["2A01:4F8:1:2::7", refused("own-address")],
				["::ffff:8.8.4.4", refused("own-address", "ipv4-mapped")],
				["64:ff9b::808:404", refused("own-address", "nat64")],
				["2002:808:404::1", refused("own-address", "6to4")],
				["8.8.4.5", allowed],
				["8.8.4.3", allowed],
				["2a01:4f8:1:2::8", allowed],
				["8.8.8.8", allowed],
			],
			own,
		);
	});

	it("names the range before own-address (10)", () => {
		expectAll(
			[
				["127.0.0.1", refused("loopback")],
				["192.168.1.164", refused("private")],
				["100.80.98.50", refused("cgnat")],
				["::1", refused("loopback")],
				["fd7a:115c:a1e0::f401:628e", refused("private")],
			],
			[
				"127.0.0.1",
				"192.168.1.164",
				"100.80.98.50",
				"::1",
				"fd7a:115c:a1e0::f401:628e",
			],
		);
	});

	it("refuses anything that is not one canonical IP address (11)", () => {
		expectAll(
			[
				"",
				"localhost",
				"example.com",
				"127.1",
				"2130706433",
				"0x7f.0.0.1",
				"0177.0.0.1",
				"010.0.0.1",
				"1.2.3.4.5",
				"256.0.0.1",
				" 8.8.8.8",
				"8.8.8.8 ",
				"::ffff:999.0.0.1",
				"1:2:3:4:5:6:7:8:9",
				"1::2::3",
				"[::1]",
				"%lo0",
			].map((address) => [address, refused("invalid")] as const),
		);
	});

	it("allows ordinary public addresses (12)", () => {
		expectAll([
			["1.1.1.1", allowed],
			["8.8.8.8", allowed],
			["93.184.215.14", allowed],
			["2606:4700:4700::1111", allowed],
			["2001:4860:4860::8888", allowed],
			["2001:db9::1", allowed],
		]);
	});
});
