// Ways the page-itself address could go wrong, listed before the code:
// 1 it frames a page that forbids framing, which shows blank
// 2 it frames a plain http page inside an https conduit, which the browser blocks
// 3 it frames conduit inside itself
// 4 it sends another device to its own localhost instead of the Preview Gate
// 5 it uses the gate where conduit is open under another name, whose origin the gate refuses to be framed by
// 6 it opens a localhost page that isn't one of the session's servers
// 7 it frames something that isn't a web page
// 8 it frames the address you sent, though the page that redirects to can't be framed here
// 9 it follows a redirect from one gated server to another, which the first gate can't rewrite
// 10 it frames where the redirect ended, so cookies the redirect sets are lost
// 11 it takes a paired machine's localhost for this device's own, or frames that machine's gate, which refuses this conduit
import { describe, expect, it } from "vitest";
import {
	deviceAddress,
	landingHere,
} from "../../../src/lib/frontend/utils/links.js";

const TAILNET = new URL("https://devbox.tail1234.ts.net:2633/");
const LOCAL = new URL("http://localhost:2633/");
const gated = [{ port: 5173, gateUrl: "https://devbox.tail1234.ts.net:5173" }];
const ungated = [{ port: 5173 }];
/** Conduit's own machine, where the session's servers are at localhost. */
const HERE = { conduit: LOCAL, serversHere: true };
const AWAY = { conduit: TAILNET, serversHere: false };
const cart = "http://localhost:5173/cart?a=1#top";

describe("deviceAddress", () => {
	it.each([
		["https://shop.example/a", TAILNET, true, "https://shop.example/a"],
		["https://shop.example/a", TAILNET, false, undefined],
		["http://shop.example/a", TAILNET, true, undefined],
		["http://shop.example/a", LOCAL, true, "http://shop.example/a"],
		["https://devbox.tail1234.ts.net:2633/p/x", TAILNET, true, undefined],
		["about:blank", LOCAL, true, undefined],
		["", LOCAL, true, undefined],
	])("a page off this machine: %s", (url, conduit, frameable, expected) => {
		expect(
			deviceAddress(url, {
				frameable,
				servers: [],
				conduit,
				serversHere: conduit === LOCAL,
			}),
		).toBe(expected);
	});

	it.each<[string, Parameters<typeof deviceAddress>[1], string | undefined]>([
		[
			"through the gate on the tailnet, whatever its own headers say",
			{ servers: gated, ...AWAY, frameable: false },
			"https://devbox.tail1234.ts.net:5173/cart?a=1#top",
		],
		[
			"through the gate from the tailnet even when frameable",
			{ servers: gated, ...AWAY, frameable: true },
			"https://devbox.tail1234.ts.net:5173/cart?a=1#top",
		],
		[
			"nowhere on the tailnet with no gate",
			{ servers: ungated, ...AWAY, frameable: true },
			undefined,
		],
		[
			"as itself on its own machine",
			{ servers: gated, ...HERE, frameable: true },
			cart,
		],
		[
			"nowhere on its own machine when it forbids framing",
			{ servers: ungated, ...HERE, frameable: false },
			undefined,
		],
		[
			"not through a gate under another name",
			{ servers: gated, ...HERE, frameable: false },
			undefined,
		],
		[
			"nowhere from a paired machine, though conduit is at localhost",
			{ servers: ungated, conduit: LOCAL, serversHere: false, frameable: true },
			undefined,
		],
		[
			"nowhere through a paired machine's gate",
			{
				servers: [
					{ port: 5173, gateUrl: "https://laptop.tail1234.ts.net:5173" },
				],
				...AWAY,
				frameable: true,
			},
			undefined,
		],
		[
			"nowhere when it isn't the session's",
			{ servers: [], ...HERE, frameable: true },
			undefined,
		],
	])("a localhost page loads %s", (_, options, expected) => {
		expect(deviceAddress(cart, options)).toBe(expected);
	});
});

describe("landingHere", () => {
	const two = [
		...gated,
		{ port: 4000, gateUrl: "https://devbox.tail1234.ts.net:4000" },
	];
	const app = "http://localhost:5173/";
	it.each([
		["within its gate", AWAY, `${app}login`, false, `${gated[0]?.gateUrl}/`],
		[
			"to a page any site may frame",
			AWAY,
			"https://id.example/",
			true,
			`${gated[0]?.gateUrl}/`,
		],
		[
			"to a page that forbids framing",
			AWAY,
			"https://id.example/",
			false,
			undefined,
		],
		[
			"to another server's gate",
			AWAY,
			"http://localhost:4000/",
			false,
			undefined,
		],
		[
			"to another server on this machine",
			HERE,
			"http://localhost:4000/",
			true,
			app,
		],
	])("a server that redirects %s", (_, where, url, frameable, expected) => {
		expect(
			landingHere(
				{ sentUrl: app, landed: { url, frameable } },
				{ servers: two, ...where },
			),
		).toBe(expected);
	});

	it("waits for a page to land", () => {
		expect(
			landingHere({ sentUrl: app, landed: null }, { servers: two, ...HERE }),
		).toBeUndefined();
	});
});
