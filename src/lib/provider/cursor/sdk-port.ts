export interface CursorModel {
	readonly id: string;
	readonly displayName: string;
	readonly parameters?:
		| readonly {
				readonly id: string;
				readonly displayName?: string | undefined;
				readonly values: readonly {
					readonly value: string;
					readonly displayName?: string | undefined;
				}[];
		  }[]
		| undefined;
	readonly variants?:
		| readonly {
				readonly params: readonly CursorModelParameter[];
				readonly displayName: string;
				readonly isDefault?: boolean | undefined;
		  }[]
		| undefined;
}

export interface CursorModelParameter {
	readonly id: string;
	readonly value: string;
}

export type CursorAuthStatus =
	| { readonly status: "logged-out" }
	| {
			readonly status: "logged-in";
			readonly backendUrl: string;
			readonly email?: string;
			readonly apiKeyExpiresAtMs?: number;
	  };

export interface CursorStoredCredential {
	readonly apiKey: string;
	readonly backendUrl: string;
	readonly createdAtMs: number;
	readonly apiKeyExpiresAtMs?: number;
	readonly email?: string;
}

export type { CursorCredential } from "./cursor-credential.js";

import type {
	CursorCredential,
	CursorCredentialEnvelope,
} from "./cursor-credential.js";

export interface CursorRuntimeProbe {
	readonly available: boolean;
	readonly reason?: string;
}

export interface CursorLoginOptions {
	readonly openBrowser: false;
	readonly apiKeyName: "conduit";
	readonly signal: AbortSignal;
	readonly onLoginUrl: (url: string) => void;
}

export interface CursorAgentOptions {
	readonly cwd: string;
	readonly dirs: readonly string[];
	readonly settingSources: readonly (
		| "project"
		| "user"
		| "team"
		| "mdm"
		| "plugins"
	)[];
	readonly storePath: string;
	readonly sandboxOptions: { readonly enabled: boolean };
	readonly autoReview: boolean;
	readonly tools: readonly string[];
	readonly disallowedTools: readonly string[];
	readonly customToolNames: readonly string[];
	readonly subagentInherit: { readonly reportedWorkspacePath: string };
	readonly credentialFingerprint: string;
}

export interface CursorSendOptions {
	readonly model: {
		readonly id: string;
		readonly params?: readonly CursorModelParameter[];
	};
	readonly mode: "agent" | "plan";
	readonly local?: { readonly force: true };
}

export interface CursorPersistedRun {
	readonly runId: string;
	readonly status:
		| "queued"
		| "running"
		| "finished"
		| "error"
		| "cancelled"
		| "expired";
	readonly requestId?: string | null;
	readonly startedAt?: number | null;
}

/** The SDK's custom tool result: text, or content items that may carry images. */
export type CursorCustomToolResult =
	| string
	| {
			readonly content: readonly (
				| { readonly type: "text"; readonly text: string }
				| {
						readonly type: "image";
						/** Base64 bytes, without a data URL prefix. */
						readonly data: string;
						readonly mimeType: string;
				  }
			)[];
			readonly isError?: boolean;
	  };

export interface CursorCustomTool {
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, CursorJsonValue>>;
	readonly execute: (
		args: Readonly<Record<string, unknown>>,
		context: { readonly toolCallId?: string; readonly sessionId?: string },
	) => Promise<CursorCustomToolResult>;
}

export type CursorJsonValue =
	| string
	| number
	| boolean
	| null
	| readonly CursorJsonValue[]
	| { readonly [key: string]: CursorJsonValue };

export interface CursorStore {
	dispose(): Promise<void>;
}

export interface CursorRun {
	readonly id: string;
	readonly stream: AsyncIterable<unknown>;
	wait(): Promise<unknown>;
	cancel(): Promise<void>;
	steer?(text: string): Promise<"complete_delivered" | "revert_to_followup">;
}

export interface CursorAgent {
	readonly id: string;
	send(
		prompt:
			| string
			| {
					readonly text: string;
					readonly images: {
						readonly data: string;
						readonly mimeType: string;
					}[];
			  },
		options: CursorSendOptions,
		onDelta: (update: unknown) => void,
	): Promise<CursorRun>;
	getUsage(): Promise<unknown>;
	close(): Promise<void>;
}

// All Cursor SDK operations cross this boundary, in either daemon or runner.
// Extend the real adapter and trace player together when adding an operation.
export interface CursorSdkPort {
	readonly replay?: true;
	probeRuntime(): Promise<CursorRuntimeProbe>;
	authLogin(options: CursorLoginOptions): Promise<void>;
	authStatus(): Promise<CursorAuthStatus>;
	authLogout(): Promise<void>;
	storedCredential(): Promise<CursorStoredCredential | undefined>;
	modelsList(credential: CursorCredential): Promise<readonly CursorModel[]>;
	openStore(path: string, cwd: string): Promise<CursorStore>;
	getActiveRun(
		agentId: string,
		store: CursorStore,
	): Promise<CursorPersistedRun | undefined>;
	deleteAgent(agentId: string, cwd: string, store: CursorStore): Promise<void>;
	primeSandbox(
		options: CursorAgentOptions,
		credential: CursorCredentialEnvelope,
		store: CursorStore,
	): Promise<void>;
	createAgent(
		options: CursorAgentOptions,
		credential: CursorCredentialEnvelope,
		store: CursorStore,
		customTools?: Readonly<Record<string, CursorCustomTool>>,
	): Promise<CursorAgent>;
	resumeAgent(
		id: string,
		options: CursorAgentOptions,
		credential: CursorCredentialEnvelope,
		store: CursorStore,
		customTools?: Readonly<Record<string, CursorCustomTool>>,
	): Promise<CursorAgent>;
}
