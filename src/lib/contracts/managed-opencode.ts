import { Schema } from "effect";

/** Private generation identity for a detached, supervised OpenCode group. */
export const ManagedOpenCodeProcessIdentitySchema = Schema.Struct({
	supervisorPid: Schema.Number.pipe(
		Schema.check(Schema.isInt()),
		Schema.check(Schema.isGreaterThan(0)),
	),
	controlPort: Schema.Number.pipe(
		Schema.check(Schema.isInt()),
		Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
	),
	token: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
});

export type ManagedOpenCodeProcessIdentity =
	typeof ManagedOpenCodeProcessIdentitySchema.Type;

/**
 * The process conduit last saw behind an external OpenCode URL: the user's listener on its
 * loopback port, or none. `epoch` rises each time the label leaves the URL, so a URL label that
 * was retired never comes back.
 */
export const ObservedOpenCodeProcessSchema = Schema.Struct({
	listener: Schema.optionalKey(
		Schema.Struct({
			pid: Schema.Number.pipe(
				Schema.check(Schema.isInt()),
				Schema.check(Schema.isGreaterThan(0)),
			),
			startedAt: Schema.Number,
		}),
	),
	epoch: Schema.Number.pipe(
		Schema.check(Schema.isInt()),
		Schema.check(Schema.isGreaterThanOrEqualTo(0)),
	),
});

export type ObservedOpenCodeProcess = typeof ObservedOpenCodeProcessSchema.Type;
