// T3 remote.test and session.test cases. Failures include ambiguous secrets,
// credential leakage to another origin, duplicate local IDs and stale grants.
import { expect, it, vi } from "vitest";
import {
	captureInvitation,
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
