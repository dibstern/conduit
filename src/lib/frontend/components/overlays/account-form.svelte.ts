import {
	isKnownDriverKind,
	type KnownProviderDriverKind,
} from "../../../contracts/provider-instance.js";
import {
	applyInstanceListResponse,
	getCachedInstances,
	getDriverTraits,
} from "../../stores/instance.svelte.js";
import { refreshServerStatus } from "../../stores/server-status.svelte.js";
import { showToast } from "../../stores/ui.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import type { InstanceListResponse } from "../../transport/ws-rpc.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import type { OpenCodeInstance } from "../../types.js";
import { PROVIDER_PRESENTATION } from "../../utils/provider-presentation.js";

type AccountFormTarget = { mode: "add" } | { mode: "edit"; accountId: string };

type AccountFormHooks = {
	onclose?: (target: AccountFormTarget) => void;
	onsave?: (accountId: string) => void;
};

const EMPTY = {
	formDriver: "claude" as KnownProviderDriverKind,
	formName: "",
	formConfigDir: "",
	formManaged: true,
	formPort: "",
	formUrl: "",
	formEnv: "",
	initialFormEnv: "",
	formEnvOpen: false,
	formSaving: false,
};

type FormState = typeof EMPTY;

/** Parse KEY=VALUE lines; blank lines and comments are ignored. */
function parseEnv(text: string): Record<string, string> | undefined {
	const env: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
	}
	return Object.keys(env).length > 0 ? env : undefined;
}

function accountFields(account: OpenCodeInstance): Partial<FormState> {
	return {
		formDriver: isKnownDriverKind(account.driver) ? account.driver : "opencode",
		formName: account.name,
		formConfigDir: account.configDir ?? "",
		formManaged: account.managed ?? false,
		formPort: account.port ? String(account.port) : "",
		formUrl: account.url ?? `http://127.0.0.1:${account.port}`,
		formEnv: Object.entries(account.env ?? {})
			.map(([k, v]) => `${k}=${v}`)
			.join("\n"),
	};
}

/** A server conduit starts takes a port; one it connects to, a URL or a bare port. */
function endpointFields(state: FormState) {
	const endpoint = state.formUrl.trim();
	const portText = state.formManaged
		? state.formPort.trim()
		: /^\d+$/.test(endpoint)
			? endpoint
			: "";
	const port = portText ? Number(portText) : undefined;
	const url =
		!state.formManaged && port === undefined
			? endpoint || undefined
			: undefined;
	return { port, url };
}

/** `configEnv` carries the environment only when the user edited it. */
function envFields(
	state: FormState,
	runsServer: boolean,
	hasEnvironment: boolean,
) {
	const env =
		(runsServer && state.formManaged) || hasEnvironment
			? parseEnv(state.formEnv)
			: undefined;
	const configEnv =
		hasEnvironment && state.formEnv !== state.initialFormEnv
			? { env: env ?? {} }
			: {};
	return { env, configEnv };
}

function submission(
	state: FormState,
	traits: ReturnType<typeof getDriverTraits>,
	hasEnvironment: boolean,
) {
	return {
		name: state.formName.trim(),
		driver: state.formDriver,
		managed: state.formManaged,
		usesConfigDirectory: traits?.accountKind === "config-directory",
		configDir: state.formConfigDir.trim() || undefined,
		...endpointFields(state),
		...envFields(state, traits?.runsOpenCodeServer === true, hasEnvironment),
	};
}

type Submission = ReturnType<typeof submission>;

function isValidPort(port: number | undefined): boolean {
	return (
		port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535)
	);
}

/** The warning that stops a save, if any. */
function saveProblem(
	state: FormState,
	runsServer: boolean | undefined,
	port: number | undefined,
): string | undefined {
	if (!state.formName.trim()) return "Instance name is required";
	if (!runsServer) return undefined;
	if (!isValidPort(port))
		return "Port must be a whole number between 1 and 65535";
	if (!state.formManaged && !state.formUrl.trim()) return "URL is required";
	return undefined;
}

function updateFields(fields: Submission) {
	if (fields.usesConfigDirectory) {
		return { configDir: fields.configDir ?? "", ...fields.configEnv };
	}
	if (!fields.managed) return {};
	return {
		...(fields.port !== undefined ? { port: fields.port } : {}),
		env: fields.env ?? {},
	};
}

function addFields(fields: Submission) {
	if (fields.usesConfigDirectory) {
		return {
			managed: false,
			...(fields.configDir !== undefined
				? { configDir: fields.configDir }
				: {}),
			...fields.configEnv,
		};
	}
	return {
		managed: fields.managed,
		...(fields.port !== undefined ? { port: fields.port } : {}),
		...(fields.url !== undefined ? { url: fields.url } : {}),
		...(fields.env !== undefined ? { env: fields.env } : {}),
	};
}

import type { SettingsTarget } from "../../stores/settings-target.svelte.js";

const local = {
	rpc,
	getDriverTraits,
	getCachedInstances,
	applyInstanceListResponse,
	server: { refreshServerStatus },
};
type FormAPI = Pick<
	SettingsTarget,
	"rpc" | "getDriverTraits" | "getCachedInstances" | "applyInstanceListResponse"
> & { server: typeof local.server };
function sendSave(
	rpc: typeof local.rpc,
	submitted: AccountFormTarget,
	fields: Submission,
): Promise<InstanceListResponse> {
	return submitted.mode === "edit"
		? rpc("UpdateInstance", {
				instanceId: submitted.accountId,
				name: fields.name,
				...updateFields(fields),
			})
		: rpc("AddInstance", {
				name: fields.name,
				driver: fields.driver,
				...addFields(fields),
			});
}

/** An added account is the new one matching the form, preferring the server's id hint. */
function savedAccountId(
	submitted: AccountFormTarget,
	response: InstanceListResponse,
	previousIds: ReadonlySet<string>,
	fields: Submission,
): string | undefined {
	if (submitted.mode === "edit") return submitted.accountId;
	return response.instances.find(
		(account) =>
			!previousIds.has(account.id) &&
			account.name === fields.name &&
			(account.driver ?? "opencode") === fields.driver &&
			(response.addedInstanceId === undefined ||
				account.id === response.addedInstanceId),
	)?.id;
}

class AccountFormStore {
	readonly state = $state({ ...EMPTY });
	private target = $state.raw<AccountFormTarget | null>(null);
	private initialValues = $state("");
	private readonly hooks: AccountFormHooks;
	readonly traits = $derived.by(() =>
		this.api.getDriverTraits(this.state.formDriver),
	);
	readonly presentation = $derived(
		PROVIDER_PRESENTATION[this.state.formDriver],
	);
	readonly editingId = $derived(
		this.target?.mode === "edit" ? this.target.accountId : null,
	);
	readonly dirty = $derived(
		this.target !== null && this.fieldValues() !== this.initialValues,
	);

	constructor(
		hooks: AccountFormHooks,
		private readonly api: FormAPI,
	) {
		this.hooks = hooks;
		// AccountForm.svelte hands close to its Cancel button as a bare callback.
		this.close = this.close.bind(this);
	}

	get mode(): AccountFormTarget["mode"] | null {
		return this.target?.mode ?? null;
	}

	private fieldValues(): string {
		return JSON.stringify([
			this.state.formDriver,
			this.state.formName,
			this.state.formConfigDir,
			this.state.formManaged,
			this.state.formPort,
			this.state.formUrl,
			this.state.formEnv,
		]);
	}

	openAdd(driver: KnownProviderDriverKind): void {
		Object.assign(this.state, EMPTY, { formDriver: driver });
		this.target = { mode: "add" };
		this.initialValues = this.fieldValues();
	}

	openEdit(account: OpenCodeInstance): void {
		Object.assign(this.state, EMPTY, accountFields(account));
		this.state.initialFormEnv = this.state.formEnv;
		this.target = { mode: "edit", accountId: account.id };
		this.initialValues = this.fieldValues();
	}

	close(): void {
		const closed = this.target;
		this.target = null;
		Object.assign(this.state, EMPTY);
		if (closed) this.hooks.onclose?.(closed);
	}

	async save(): Promise<void> {
		const submitted = this.target;
		if (this.state.formSaving || submitted === null) return;
		const fields = submission(
			this.state,
			this.traits,
			this.presentation.environment !== undefined,
		);
		const problem = saveProblem(
			this.state,
			this.traits?.runsOpenCodeServer,
			fields.port,
		);
		if (problem) {
			showToast(problem, { variant: "warn" });
			return;
		}
		const previousIds = new Set(
			this.api.getCachedInstances().map((account) => account.id),
		);
		this.state.formSaving = true;
		try {
			const response = await sendSave(this.api.rpc, submitted, fields);
			this.api.applyInstanceListResponse(response);
			await this.api.server.refreshServerStatus();
			this.saved(
				submitted,
				savedAccountId(submitted, response, previousIds, fields),
			);
		} catch (error: unknown) {
			toastFailure(
				`Failed to ${submitted.mode === "edit" ? "update" : "add"} instance`,
				"warn",
			)(error);
		} finally {
			if (this.target === submitted) this.state.formSaving = false;
		}
	}

	private saved(submitted: AccountFormTarget, savedId: string | undefined) {
		if (savedId) this.hooks.onsave?.(savedId);
		if (this.target === submitted) this.close();
	}
}

/** Each host owns a controller, and mounts AccountForm wherever it needs it. */
export function createAccountForm(
	hooks: AccountFormHooks = {},
	api: FormAPI = local,
) {
	return new AccountFormStore(hooks, api);
}

export type AccountFormController = ReturnType<typeof createAccountForm>;
