// Fragment handling and scoped references adapted from T3 Code. See third-party-notices.txt.
import { Schema } from "effect";
import {
	EnvironmentDescriptor,
	EnvironmentTicket,
	PairedDevice,
	serveOrigin,
} from "../../contracts/environment.js";
import { EnrollmentChallenge } from "../../contracts/worker-pool.js";
import { WS_PROTOCOL_VERSION } from "../../shared-types.js";

export const scopedKey = (environmentId: string, localId: string) =>
	JSON.stringify([environmentId, localId]);
const Target = Schema.Struct({
	environmentId: Schema.String.check(Schema.isUUID()),
	origin: Schema.String.check(Schema.makeFilter(serveOrigin)),
});
export type Target = typeof Target.Type;
export const Profile = Schema.Struct({
	...Target.fields,
	name: Schema.String,
	grantId: Schema.String.check(Schema.isUUID()),
	/** The worker pool that added this machine, and so may remove it. */
	pool: Schema.optionalKey(Schema.String),
});
export type Profile = typeof Profile.Type;
const Invitation = Schema.Struct({
	...Target.fields,
	invitation: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/)),
});
export type Invitation = typeof Invitation.Type & { readonly portable?: true };

export function invitationLink(
	app: string | undefined,
	{ origin, environmentId, invitation }: Invitation,
) {
	const url = new URL(app ?? origin);
	url.hash = new URLSearchParams({
		...(app ? { origin } : {}),
		environmentId,
		invitation,
	}).toString();
	return url.href;
}
export function parseInvitation(
	value: string,
	app: string,
): Invitation | undefined {
	if (!URL.canParse(value) || !serveOrigin(app)) return;
	const url = new URL(value);
	if (url.search || url.username || url.password) return;
	const params = new URLSearchParams(url.hash.slice(1));
	if (url.origin !== app) return portableInvitation(url, params);
	if (params.size !== 3) return;
	const candidate = Object.fromEntries(params);
	return Schema.is(Invitation)(candidate) && candidate.origin !== app
		? candidate
		: undefined;
}

function portableInvitation(
	url: URL,
	params: URLSearchParams,
): Invitation | undefined {
	if (url.pathname !== "/" || params.size !== 2) return;
	const target = {
		origin: url.origin,
		environmentId: params.get("environmentId"),
		invitation: params.get("invitation"),
	};
	return Schema.is(Invitation)(target)
		? { ...target, portable: true }
		: undefined;
}

export function captureInvitation(url: URL, replace: (href: string) => void) {
	const hash = new URLSearchParams(url.hash.slice(1));
	const secret = (p: URLSearchParams) =>
		["invitation", "credential", "ticket", "token"].some((key) => p.has(key));
	if (!secret(hash) && !secret(url.searchParams)) return;
	const result = parseInvitation(url.href, url.origin);
	replace(url.origin + url.pathname);
	return result;
}

async function request(
	target: Target,
	path: string,
	signal: AbortSignal,
	data?: object,
) {
	if (!Schema.is(Target)(target))
		throw new DOMException("Invalid host", "Incompatible");
	const response = await fetch(`${target.origin}/environment/${path}`, {
		method: data ? "POST" : "GET",
		signal,
		cache: "no-store",
		redirect: "error",
		credentials: "omit",
		referrerPolicy: "no-referrer",
		...(data
			? {
					headers: { "content-type": "application/json" },
					body: JSON.stringify(data),
				}
			: {}),
	});
	if (response.status === 403)
		throw new DOMException("Access denied", "Revoked");
	if (!response.ok) throw new DOMException("Host unavailable", "NetworkError");
	const reply: unknown = await response.json();
	if (
		!Schema.is(EnvironmentDescriptor)(reply) ||
		reply.environmentId !== target.environmentId ||
		reply.protocolVersion !== WS_PROTOCOL_VERSION
	)
		throw new DOMException("Machine or protocol changed", "Incompatible");
	return reply;
}

export async function redeem(
	invite: Invitation,
	app: string,
	signal: AbortSignal,
	previousCredential?: string | null,
) {
	const { environmentId, invitation } = invite;
	await request(
		invite,
		"descriptor",
		signal,
		invite.portable ? { environmentId, invitation } : undefined,
	);
	return exchange(invite, app, signal, {
		invitation,
		previousCredential: previousCredential ?? undefined,
	});
}
async function exchange(
	target: Target,
	app: string,
	signal: AbortSignal,
	proof: object,
) {
	const device = Schema.decodeUnknownSync(PairedDevice)(
		await request(target, "exchange", signal, {
			environmentId: target.environmentId,
			...proof,
		}),
	);
	if (device.origin !== app)
		throw new DOMException("Incorrect app", "Incompatible");
	return device;
}

async function sha256(value: string) {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace("=", "");
}

/** `approve` turns the digest of the worker's challenge into a signed grant for it. */
export async function enroll(
	target: Target,
	app: string,
	signal: AbortSignal,
	approve: (challenge: string) => Promise<string | undefined>,
) {
	const { challenge } = Schema.decodeUnknownSync(EnrollmentChallenge)(
		await request(target, "enroll", signal, {
			environmentId: target.environmentId,
		}),
	);
	const grant = await approve(await sha256(challenge));
	return exchange(target, app, signal, { challenge, grant });
}
export async function requestTicket(
	target: Target,
	credential: string,
	app: string,
	signal: AbortSignal,
	purpose = "rpc",
) {
	await request(target, "descriptor", signal);
	const ticket = Schema.decodeUnknownSync(EnvironmentTicket)(
		await request(target, "ticket", signal, {
			environmentId: target.environmentId,
			credential,
			purpose,
		}),
	);
	if (ticket.origin !== app)
		throw new DOMException("Incorrect app", "Incompatible");
	return ticket;
}
