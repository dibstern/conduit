import { Schema } from "effect";

export const pairedProtocol = "conduit.paired.v1";

export function serveOrigin(value: string) {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	return (
		value === url.origin &&
		url.protocol === "https:" &&
		url.hostname.endsWith(".ts.net")
	);
}

/** A Tailscale Serve mapping that another service owns. Conduit only reads its status file. */
export const ExternalServe = Schema.Struct({
	origin: Schema.String.check(Schema.makeFilter(serveOrigin)),
	statusFile: Schema.String.check(Schema.isStartingWith("/")),
});
export type ExternalServe = typeof ExternalServe.Type;

export const EnvironmentRights = Schema.Struct({
	interactive: Schema.Boolean,
	administrative: Schema.Boolean,
	terminalRead: Schema.optionalKey(Schema.Boolean),
	terminalWrite: Schema.optionalKey(Schema.Boolean),
	files: Schema.optionalKey(Schema.Boolean),
	sourceControl: Schema.optionalKey(Schema.Boolean),
	previews: Schema.optionalKey(Schema.Boolean),
	providers: Schema.optionalKey(Schema.Boolean),
	diagnostics: Schema.optionalKey(Schema.Boolean),
	maintenance: Schema.optionalKey(Schema.Boolean),
	projects: Schema.optionalKey(Schema.Boolean),
	manageAccess: Schema.optionalKey(Schema.Boolean),
});
export type EnvironmentRights = typeof EnvironmentRights.Type;
export const instanceReaders = [
	"interactive",
	"administrative",
	"providers",
	"diagnostics",
] as const;

// Older devices stored just two switches. Explicit restrictions always win.
export function devicePermissions(
	rights: EnvironmentRights,
): Required<EnvironmentRights> {
	const { manageAccess = false, ...tools } = rights;
	const { interactive, administrative } = tools;
	const resolved = {
		terminalRead: interactive,
		terminalWrite: interactive,
		files: interactive,
		sourceControl: interactive,
		previews: interactive,
		providers: administrative,
		diagnostics: administrative,
		maintenance: administrative,
		projects: administrative,
		...tools,
	};
	if (!resolved.terminalRead) resolved.terminalWrite = false;
	if (!resolved.files) resolved.sourceControl = false;
	// Delegation can mint another Admin, so it requires explicit full access.
	return {
		...resolved,
		manageAccess: manageAccess && Object.values(resolved).every(Boolean),
	};
}

export const EnvironmentAction = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("list") }),
	Schema.Struct({
		kind: Schema.Literal("invite"),
		origin: Schema.optionalKey(Schema.String),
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
	/** The machine whose browsers can add this one without an invitation. */
	enrollFrom: Schema.optional(Schema.String),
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
