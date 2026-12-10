// The certificate a tab's proxy opens TLS with, so it can read every HTTPS
// and WSS request to a session Server (conduit-test-6zn97.25). Made once per
// browser launch, which trusts it through its SPKI pin alone; only the
// daemon's memory holds the key.
import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	sign,
	X509Certificate,
} from "node:crypto";

export type ProxyCertificate = {
	readonly key: string;
	readonly cert: string;
	/** For `--ignore-certificate-errors-spki-list`: base64 SHA-256 of the public key. */
	readonly spkiPin: string;
};

/** A DER length: one byte below 128, else its fewest big-endian bytes after a count. */
const lengthOf = (size: number) => {
	if (size < 0x80) return Buffer.from([size]);
	const bytes: number[] = [];
	for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
};
/** One DER element: its tag, its length, then its content. */
const der = (tag: number, ...content: ReadonlyArray<Buffer>) => {
	const body = Buffer.concat(content);
	return Buffer.concat([Buffer.from([tag]), lengthOf(body.length), body]);
};
const hex = (bytes: string) => Buffer.from(bytes.replaceAll(" ", ""), "hex");
const sequence = (...content: ReadonlyArray<Buffer>) => der(0x30, ...content);

const ECDSA_WITH_SHA256 = sequence(hex("06 08 2a 86 48 ce 3d 04 03 02"));
const NAME = sequence(
	der(0x31, sequence(hex("06 03 55 04 03"), der(0x0c, Buffer.from("conduit")))),
);
/** UTCTime, YYMMDDHHMMSSZ. */
const utcTime = (at: number) =>
	der(
		0x17,
		Buffer.from(new Date(at).toISOString().replace(/^\d\d|[-:T]|\.\d+/g, "")),
	);
const DAY_MS = 86_400_000;

/** A self-signed P-256 certificate for localhost, 127.0.0.1 and ::1. */
export const makeProxyCertificate = (now = Date.now()): ProxyCertificate => {
	const { privateKey, publicKey } = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
	});
	const spki = publicKey.export({ type: "spki", format: "der" });
	// A positive serial: the top bit clear, the first byte not zero.
	const serial = randomBytes(16);
	serial[0] = ((serial[0] ?? 0) & 0x7f) | 1;
	const subjectAltName = sequence(
		der(0x82, Buffer.from("localhost")),
		der(0x87, hex("7f 00 00 01")),
		der(0x87, hex("00000000 00000000 00000000 00000001")),
	);
	const toBeSigned = sequence(
		hex("a0 03 02 01 02"), // v3
		der(0x02, serial),
		ECDSA_WITH_SHA256,
		NAME,
		sequence(utcTime(now - DAY_MS), utcTime(now + 365 * DAY_MS)),
		NAME,
		spki,
		der(
			0xa3,
			sequence(sequence(hex("06 03 55 1d 11"), der(0x04, subjectAltName))),
		),
	);
	const signature = sign("sha256", toBeSigned, {
		key: privateKey,
		dsaEncoding: "der",
	});
	return {
		key: privateKey.export({ type: "pkcs8", format: "pem" }),
		cert: new X509Certificate(
			sequence(
				toBeSigned,
				ECDSA_WITH_SHA256,
				der(0x03, Buffer.from([0]), signature),
			),
		).toString(),
		spkiPin: createHash("sha256").update(spki).digest("base64"),
	};
};
