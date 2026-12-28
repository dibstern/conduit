import { Schema } from "effect";

export const pairedProtocol = "conduit.paired.v1";
export const EnvironmentRights = Schema.Struct({
	interactive: Schema.Boolean,
	administrative: Schema.Boolean,
});
export type EnvironmentRights = typeof EnvironmentRights.Type;
export const EnvironmentAction = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("list") }),
	Schema.Struct({
		kind: Schema.Literal("invite"),
		origin: Schema.String,
		rights: EnvironmentRights,
	}),
	Schema.Struct({
		kind: Schema.Literal("change"),
		grantId: Schema.String,
		rights: EnvironmentRights,
	}),
	Schema.Struct({ kind: Schema.Literal("revoke"), grantId: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("reset") }),
]);
export type EnvironmentAction = typeof EnvironmentAction.Type;
export const EnvironmentGrant = Schema.Struct({
	grantId: Schema.String,
	origin: Schema.String,
	rights: EnvironmentRights,
	version: Schema.Number,
	expiresAt: Schema.Number,
});
export const EnvironmentManagement = Schema.Struct({
	environmentId: Schema.String,
	grants: Schema.Array(EnvironmentGrant),
	invitation: Schema.optional(Schema.String),
	origin: Schema.optional(Schema.String),
});
export type EnvironmentManagement = typeof EnvironmentManagement.Type;
export const EnvironmentDescriptor = Schema.Struct({
	environmentId: Schema.String,
	protocolVersion: Schema.Number,
});
export const PairedDevice = Schema.Struct({
	...EnvironmentDescriptor.fields,
	...EnvironmentGrant.fields,
	credential: Schema.String,
});
export const EnvironmentTicket = Schema.Struct({
	...EnvironmentDescriptor.fields,
	...EnvironmentGrant.fields,
	ticket: Schema.String,
});
export const EnvironmentExchange = Schema.Struct({
	environmentId: Schema.String,
	invitation: Schema.String,
	previousCredential: Schema.optional(Schema.String),
});
export const TicketRequest = Schema.Struct({
	environmentId: Schema.String,
	credential: Schema.String,
	// "rpc" or the exact canonical resource path. The daemon validates
	// and authorizes this path before issuing a capability.
	purpose: Schema.NonEmptyString,
});
