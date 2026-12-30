import {
	createHmac,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	sign,
	timingSafeEqual,
	verify,
} from "node:crypto";
import { Option, Schema } from "effect";
import { EnrollmentGrant } from "../contracts/worker-pool.js";

/** An Ed25519 key pair as base64url JWK members. `x` is public. */
export const SigningKey = Schema.Struct({
	x: Schema.String,
	d: Schema.String,
});
export type SigningKey = typeof SigningKey.Type;

const curve = { kty: "OKP", crv: "Ed25519" } as const;
const decodeGrant = Schema.decodeUnknownOption(
	Schema.fromJsonString(EnrollmentGrant),
);

export function newSigningKey(): SigningKey {
	const { x, d } = generateKeyPairSync("ed25519").privateKey.export({
		format: "jwk",
	});
	return Schema.decodeUnknownSync(SigningKey)({ x, d });
}

export function signGrant(key: SigningKey, grant: EnrollmentGrant) {
	const body = Buffer.from(JSON.stringify(grant)).toString("base64url");
	const signer = createPrivateKey({ key: { ...curve, ...key }, format: "jwk" });
	return `${body}.${sign(null, Buffer.from(body), signer).toString("base64url")}`;
}

/** Undefined unless `key` signed exactly this grant. Never throws on hostile input. */
export function openGrant(
	key: string,
	token: string,
): EnrollmentGrant | undefined {
	const [body = "", signature = ""] = token.split(".");
	try {
		const signer = createPublicKey({
			key: { ...curve, x: key },
			format: "jwk",
		});
		if (
			!verify(
				null,
				Buffer.from(body),
				signer,
				Buffer.from(signature, "base64url"),
			)
		)
			return;
	} catch {
		return;
	}
	return Option.getOrUndefined(
		decodeGrant(Buffer.from(body, "base64url").toString()),
	);
}

/**
 * Single-use proof that a request is fresh. Anyone at the trusted origin can ask for one, so an
 * unanswered challenge takes no memory.
 */
export class Challenges {
	private readonly secret = randomBytes(32);
	private readonly used = new Map<string, number>();

	issue() {
		const body = `${Date.now() + 60_000}.${randomBytes(16).toString("base64url")}`;
		return `${body}.${this.mac(body).toString("base64url")}`;
	}
	/** True once, before the challenge expires. */
	take(challenge: string) {
		const now = Date.now();
		for (const [used, expiresAt] of this.used)
			if (expiresAt <= now) this.used.delete(used);
		const [expiry = "", nonce = "", mac = ""] = challenge.split(".");
		const body = `${expiry}.${nonce}`;
		const given = Buffer.from(mac, "base64url");
		const expected = this.mac(body);
		if (
			given.length !== expected.length ||
			!timingSafeEqual(given, expected) ||
			Number(expiry) <= now ||
			this.used.has(body)
		)
			return false;
		this.used.set(body, Number(expiry));
		return true;
	}
	private mac(body: string) {
		return createHmac("sha256", this.secret).update(body).digest();
	}
}
