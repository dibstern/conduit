// T3 remote.test and session.test cases. Failures include ambiguous secrets,
// credential leakage to another origin, duplicate local IDs and stale grants.
import { expect, it, vi } from "vitest";
import {
	localId,
	scopedId,
	sessionRef,
} from "../../../src/lib/frontend/stores/environment-session.svelte.js";
import {
	getCurrentRoute,
	getSessionHref,
	routerState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import {
	captureInvitation,
	enroll,
	invitationLink,
	parseInvitation,
	redeem,
	requestTicket,
	scopedKey,
} from "../../../src/lib/frontend/transport/pairing.js";
import { WS_PROTOCOL_VERSION } from "../../../src/lib/shared-types.js";

const app = "https://a.test.ts.net:3443";
const profile = {
	environmentId: "dca3c174-ed32-4758-bffa-1c6b0be6c246",
	origin: "https://b.test.ts.net:7443",
};
// Adapted from T3 threadRoutes.test.ts. No unpaired remote route can
// open a same-ID local session, even on reload or with a copied URL.
it("keeps the grant off links and scopes the same ID on each installation", () => {
	const address = { ...profile, grantId: crypto.randomUUID() };
	const key = scopedId(address, "ses_same");
	expect(localId(key)).toBe("ses_same");
	expect(localId("ses_same")).toBe("ses_same");
	expect(sessionRef(key)?.environmentId).toBe(address.environmentId);
	expect(
		scopedId({ ...address, grantId: crypto.randomUUID() }, "ses_same"),
	).not.toEqual(key);
	expect(getSessionHref(key)).toBe("/s/ses_same?env=" + address.environmentId);
	expect(getSessionHref("ses_same")).toBe("/s/ses_same");
	const previous = { ...routerState };
	try {
		routerState.path = "/s/ses_same/";
		routerState.search = "?env=" + address.environmentId;
		expect(getCurrentRoute()).not.toMatchObject({ sessionId: "ses_same" });
		routerState.search = "";
		expect(getCurrentRoute()).toMatchObject({ sessionId: "ses_same" });
	} finally {
		Object.assign(routerState, previous);
	}
});
const invitation = "a".repeat(43);
const link = () => invitationLink(app, { ...profile, invitation });
it("scrubs a single fragment before consent, retaining both explicit ports", () => {
	const replace = vi.fn();
	expect(captureInvitation(new URL(link()), replace)).toEqual({
		...profile,
		invitation,
	});
	expect(replace).toHaveBeenCalledWith(`${app}/`);
	expect(parseInvitation(link(), app)).toEqual({ ...profile, invitation });
	expect(parseInvitation(link(), profile.origin)).toBeUndefined();
	expect(scopedKey("a:b", "c")).not.toEqual(scopedKey("a", "b:c"));
});
it("pastes a full host link into another Serve app without rewriting either port", () => {
	const value = invitationLink(undefined, { ...profile, invitation });
	const url = new URL(value);
	expect(url.origin).toBe(profile.origin);
	expect(url.search).toBe("");
	expect(url.hash).toContain("invitation=");
	expect(parseInvitation(value, app)).toEqual({
		...profile,
		invitation,
		portable: true,
	});
	expect(parseInvitation(value, profile.origin)).toBeUndefined();
	for (const invalid of [
		value + "&invitation=x",
		value.replace("#", "?invitation=x#"),
		value.replace("https:", "http:"),
		value.replace("#", "other#"),
	])
		expect(parseInvitation(invalid, app)).toBeUndefined();
});
it("rejects ambiguous, fallback and insecure links without retaining their secrets", () => {
	for (const url of [
		`${link()}&invitation=extra`,
		`${link()}&fallback=x`,
		link().replace("#", "?token=other#"),
		link().replace("https:", "conduit:"),
		link().replace("https%3A", "http%3A"),
		link().replace("b.test.ts.net", "b.test.ts.net.example.com"),
		link().replace(invitation, ""),
	]) {
		const replace = vi.fn();
		expect(captureInvitation(new URL(url), replace)).toBeUndefined();
		expect(JSON.stringify(replace.mock.calls)).not.toContain(invitation);
	}
	expect(parseInvitation("broken", app)).toBeUndefined();
	expect(
		captureInvitation(new URL(`${app}/#section`), vi.fn()),
	).toBeUndefined();
});
it("verifies installation before sending any credential and requires a fresh ticket", async () => {
	const descriptor = {
		environmentId: profile.environmentId,
		protocolVersion: WS_PROTOCOL_VERSION,
	};
	const grant = {
		...descriptor,
		grantId: "grant",
		version: 1,
		origin: app,
		rights: { interactive: false, administrative: false },
		expiresAt: Date.now() + 60000,
	};
	const fetcher = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", fetcher);
	try {
		const signal = new AbortController().signal;
		const ticket = () => requestTicket(profile, "secret", app, signal);
		for (const invalid of [
			{ ...descriptor, environmentId: "other" },
			{ ...descriptor, protocolVersion: -1 },
		]) {
			fetcher.mockResolvedValueOnce(Response.json(invalid));
			await expect(ticket()).rejects.toMatchObject({ name: "Incompatible" });
		}
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(fetcher.mock.calls)).not.toContain("secret");
		fetcher
			.mockResolvedValueOnce(Response.json(descriptor))
			.mockResolvedValueOnce(Response.json({ ...grant, credential: "secret" }));
		await expect(
			redeem({ ...profile, invitation }, app, signal),
		).resolves.toMatchObject({ credential: "secret" });
		fetcher
			.mockResolvedValueOnce(Response.json(descriptor))
			.mockResolvedValueOnce(Response.json({ ...grant, ticket: "single" }));
		await expect(ticket()).resolves.toMatchObject({ ticket: "single" });
		expect(fetcher).toHaveBeenLastCalledWith(
			`${profile.origin}/environment/ticket`,
			expect.objectContaining({
				credentials: "omit",
				redirect: "error",
				cache: "no-store",
				signal,
			}),
		);
		fetcher
			.mockResolvedValueOnce(Response.json(descriptor))
			.mockResolvedValueOnce(new Response(null, { status: 403 }));
		await expect(ticket()).rejects.toMatchObject({ name: "Revoked" });
		fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
		await expect(ticket()).rejects.toThrow();
	} finally {
		vi.unstubAllGlobals();
	}
});

// A machine at an approved address may not be the approved machine. It must get no grant, and
// the approving machine must see the challenge's digest only, or it could use the grant itself.
it("asks for an enrollment grant only once the approved machine has answered", async () => {
	const descriptor = {
		environmentId: profile.environmentId,
		protocolVersion: WS_PROTOCOL_VERSION,
	};
	const fetcher = vi.fn<typeof fetch>();
	const approve = vi.fn(async (_digest: string) => "signed");
	const signal = new AbortController().signal;
	const add = () => enroll(profile, app, signal, approve);
	vi.stubGlobal("fetch", fetcher);
	try {
		fetcher.mockResolvedValueOnce(
			Response.json({
				...descriptor,
				environmentId: crypto.randomUUID(),
				challenge: "raw",
			}),
		);
		await expect(add()).rejects.toMatchObject({ name: "Incompatible" });
		fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
		await expect(add()).rejects.toMatchObject({ name: "Revoked" });
		expect(approve).not.toHaveBeenCalled();

		const device = {
			...descriptor,
			grantId: "grant",
			version: 1,
			rights: { interactive: false, administrative: false },
			expiresAt: Date.now() + 60000,
			credential: "secret",
		};
		const answer = (origin: string) =>
			fetcher
				.mockResolvedValueOnce(
					Response.json({ ...descriptor, challenge: "raw" }),
				)
				.mockResolvedValueOnce(Response.json({ ...device, origin }));
		answer(app);
		await expect(add()).resolves.toMatchObject({ credential: "secret" });
		expect(approve).toHaveBeenCalledWith(
			"10Ob7iR3O8v6LQqXlH7jYiexDRAisaVYR-kollu2v94",
		);
		answer("https://other.test.ts.net");
		await expect(add()).rejects.toMatchObject({ name: "Incompatible" });
	} finally {
		vi.unstubAllGlobals();
	}
});
