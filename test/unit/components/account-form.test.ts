import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AccountForm from "../../../src/lib/frontend/components/overlays/AccountForm.svelte";
import {
	type AccountFormController,
	createAccountForm,
} from "../../../src/lib/frontend/components/overlays/account-form.svelte.js";
import { applyInstanceListResponse } from "../../../src/lib/frontend/stores/instance.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import type { InstanceListResponse } from "../../../src/lib/frontend/transport/ws-rpc.js";
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import type { OpenCodeInstance } from "../../../src/lib/frontend/types.js";

// Failure modes: a standalone host cannot open a chosen harness or account;
// edits or reverting edits report the wrong dirty state; Add reports an existing
// or concurrently added account; Save loses the edit id; failed/invalid saves
// close the form; an old response closes a newly opened form; Cancel fails to
// notify its host; unchanged environment overrides are accidentally erased.
vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: vi.fn(),
}));
vi.mock("../../../src/lib/frontend/stores/server-status.svelte.js", () => ({
	refreshServerStatus: vi.fn().mockResolvedValue(undefined),
}));

const account: OpenCodeInstance = {
	id: "work-claude",
	name: "Work Claude",
	driver: "claude",
	configDir: "/profiles/work",
	port: 0,
	managed: false,
	status: "healthy",
	restartCount: 0,
	createdAt: 1,
	env: { ANTHROPIC_BASE_URL: "http://localhost:8317" },
};

beforeEach(() => {
	vi.mocked(rpc).mockReset();
	uiState.toasts = [];
	applyInstanceListResponse({ instances: [account] });
});
afterEach(cleanup);

it.each([
	"claude",
	"codex",
	"opencode",
	"cursor",
] as const)("opens Add for %s outside the Instances list and reports reversible edits and Cancel", async (driver) => {
	const onclose = vi.fn();
	const form = createAccountForm({ onclose });
	form.openAdd(driver);
	const view = render(AccountForm, { props: { form } });
	expect(
		view
			.getByTestId(`instance-form-driver-${driver}`)
			.getAttribute("aria-checked"),
	).toBe("true");
	expect(form.dirty).toBe(false);
	await fireEvent.input(view.getByTestId("instance-form-name"), {
		target: { value: "Changed" },
	});
	expect(form.dirty).toBe(true);
	await fireEvent.input(view.getByTestId("instance-form-name"), {
		target: { value: "" },
	});
	expect(form.dirty).toBe(false);
	await fireEvent.click(view.getByTestId("instance-form-cancel"));
	expect(onclose).toHaveBeenCalledOnce();
	expect(view.queryByTestId("instance-form")).toBeNull();
	expect(form.dirty).toBe(false);
});

it.each([
	false,
	true,
])("reports the newly added account id from the response list with id hint %s", async (hasIdHint) => {
	const onsave = vi.fn();
	const onclose = vi.fn();
	const form = createAccountForm({ onsave, onclose });
	form.openAdd("codex");
	const view = render(AccountForm, { props: { form } });
	await fireEvent.input(view.getByTestId("instance-form-name"), {
		target: { value: "New Codex" },
	});
	const added = {
		...account,
		id: "new-codex",
		name: "New Codex",
		driver: "codex",
	};
	vi.mocked(rpc).mockResolvedValueOnce({
		instances: [
			account,
			{ ...(hasIdHint ? added : account), id: "concurrent" },
			added,
		],
		...(hasIdHint ? { addedInstanceId: added.id } : {}),
	});
	await fireEvent.submit(view.getByTestId("instance-form"));
	await waitFor(() => expect(onsave).toHaveBeenCalledWith("new-codex"));
	expect(onclose).toHaveBeenCalledOnce();
	expect(form.dirty).toBe(false);
});

it("opens an account, tracks all editable fields, and saves its id without clearing unchanged env", async () => {
	const onsave = vi.fn();
	const form = createAccountForm({ onsave });
	form.openEdit(account);
	const view = render(AccountForm, { props: { form } });
	expect(view.getByRole("heading", { name: "Edit Work Claude" })).toBeDefined();
	expect(form.dirty).toBe(false);
	await fireEvent.input(view.getByTestId("instance-form-configdir"), {
		target: { value: "/profiles/other" },
	});
	expect(form.dirty).toBe(true);
	await fireEvent.input(view.getByTestId("instance-form-configdir"), {
		target: { value: account.configDir },
	});
	expect(form.dirty).toBe(false);
	await fireEvent.input(view.getByTestId("instance-form-name"), {
		target: { value: "Renamed" },
	});
	vi.mocked(rpc).mockResolvedValueOnce({
		instances: [{ ...account, name: "Renamed" }],
	});
	await fireEvent.submit(view.getByTestId("instance-form"));
	await waitFor(() => expect(onsave).toHaveBeenCalledWith(account.id));
	expect(rpc).toHaveBeenCalledWith("UpdateInstance", {
		instanceId: account.id,
		name: "Renamed",
		configDir: account.configDir,
	});
});

it("keeps invalid and failed saves open without emitting saved or closed", async () => {
	const onsave = vi.fn();
	const onclose = vi.fn();
	const form = createAccountForm({ onsave, onclose });
	form.openAdd("claude");
	const view = render(AccountForm, { props: { form } });
	await fireEvent.submit(view.getByTestId("instance-form"));
	expect(rpc).not.toHaveBeenCalled();
	await fireEvent.input(view.getByTestId("instance-form-name"), {
		target: { value: "New" },
	});
	vi.mocked(rpc).mockRejectedValueOnce(new Error("Failed"));
	await fireEvent.submit(view.getByTestId("instance-form"));
	await waitFor(() =>
		expect(
			view.getByTestId("instance-form-save").hasAttribute("disabled"),
		).toBe(false),
	);
	expect(view.getByTestId("instance-form")).toBeDefined();
	expect(form.dirty).toBe(true);
	expect(onsave).not.toHaveBeenCalled();
	expect(onclose).not.toHaveBeenCalled();
});

it("does not close a newly opened form when an older save finishes", async () => {
	const onclose = vi.fn();
	const form = createAccountForm({ onclose });
	form.openEdit(account);
	const view = render(AccountForm, { props: { form } });
	let resolveSave: (response: InstanceListResponse) => void = () => {};
	vi.mocked(rpc).mockReturnValueOnce(
		new Promise<InstanceListResponse>((resolve) => {
			resolveSave = resolve;
		}),
	);
	await fireEvent.submit(view.getByTestId("instance-form"));
	form.openAdd("codex");
	resolveSave({ instances: [account] });
	await waitFor(() =>
		expect(view.getByTestId("instance-form-save").textContent?.trim()).toBe(
			"Add instance",
		),
	);
	expect(onclose).not.toHaveBeenCalled();
	expect(form.dirty).toBe(false);
});

type Driver = Parameters<AccountFormController["openAdd"]>[0];
type Fields = Partial<AccountFormController["state"]>;

const toastTitles = () => uiState.toasts.map((toast) => toast.title);

function openAddWith(driver: Driver, fields: Fields) {
	const form = createAccountForm();
	form.openAdd(driver);
	Object.assign(form.state, fields);
	return form;
}

function openEditOf(edited: OpenCodeInstance) {
	const form = createAccountForm();
	form.openEdit(edited);
	return form;
}

const { configDir: _configDir, env: _env, ...bare } = account;

it("starts closed, with no mode, id or unsaved edits", () => {
	const form = createAccountForm();
	expect([form.mode, form.editingId, form.dirty]).toEqual([null, null, false]);
});

it("exposes the chosen driver's traits and presentation, and the edited id", () => {
	const form = openAddWith("opencode", {});
	expect([form.mode, form.editingId]).toEqual(["add", null]);
	expect(form.traits?.accountKind).toBe("server");
	expect(form.presentation.label).toBe("OpenCode");
	form.openEdit(account);
	expect([form.mode, form.editingId]).toEqual(["edit", account.id]);
	expect(form.traits?.accountKind).toBe("config-directory");
});

it.each([
	["a blank name", { formName: "  " }, "Instance name is required"],
	[
		"a port over 65535",
		{ formName: "S", formPort: "65536" },
		"Port must be a whole number between 1 and 65535",
	],
	[
		"port 0",
		{ formName: "S", formPort: "0" },
		"Port must be a whole number between 1 and 65535",
	],
	[
		"a fractional port",
		{ formName: "S", formPort: "1.5" },
		"Port must be a whole number between 1 and 65535",
	],
	[
		"a non-numeric port",
		{ formName: "S", formPort: "4x" },
		"Port must be a whole number between 1 and 65535",
	],
	[
		"a blank URL for a server it does not start",
		{ formName: "S", formManaged: false, formUrl: "  " },
		"URL is required",
	],
])("refuses to save an OpenCode server with %s", async (_case, fields, toast) => {
	const form = openAddWith("opencode", fields);
	await form.save();
	expect(rpc).not.toHaveBeenCalled();
	expect(toastTitles()).toEqual([toast]);
	expect([form.mode, form.state.formSaving]).toEqual(["add", false]);
});

it.each([
	[
		"a started server with its port and parsed environment",
		"opencode",
		{
			formName: " S ",
			formPort: " 65535 ",
			formEnv: "A=1\n# comment\n\n=skip\nnoeq\n B = 2 ",
		},
		{ managed: true, port: 65535, env: { A: "1", B: "2" } },
	],
	[
		"a started server on the lowest port",
		"opencode",
		{ formName: "S", formPort: "1" },
		{ managed: true, port: 1 },
	],
	[
		"a started server on any port",
		"opencode",
		{ formName: "S" },
		{ managed: true },
	],
	[
		"a server it connects to by URL",
		"opencode",
		{
			formName: "S",
			formManaged: false,
			formUrl: " http://h:1 ",
			formEnv: "A=1",
		},
		{ managed: false, url: "http://h:1" },
	],
	[
		"a server it connects to by port",
		"opencode",
		{ formName: "S", formManaged: false, formUrl: "4100" },
		{ managed: false, port: 4100 },
	],
	[
		"a Claude account, ignoring server fields",
		"claude",
		{ formName: "S", formConfigDir: " /p ", formPort: "65536", formEnv: "A=1" },
		{ managed: false, configDir: "/p" },
	],
	[
		"a Claude account in the default folder",
		"claude",
		{ formName: "S", formConfigDir: "  " },
		{ managed: false },
	],
	[
		"a Cursor account with an environment",
		"cursor",
		{ formName: "S", formEnv: "CURSOR_AUTH_TOKEN=x" },
		{ managed: false, env: { CURSOR_AUTH_TOKEN: "x" } },
	],
	[
		"a Cursor account with only comments in its environment",
		"cursor",
		{ formName: "S", formEnv: "# none" },
		{ managed: false, env: {} },
	],
	[
		"a Cursor account with no environment",
		"cursor",
		{ formName: "S" },
		{ managed: false },
	],
] as const)("adds %s", async (_case, driver, fields, request) => {
	const onsave = vi.fn();
	const onclose = vi.fn();
	const form = createAccountForm({ onsave, onclose });
	form.openAdd(driver);
	Object.assign(form.state, fields);
	vi.mocked(rpc).mockResolvedValueOnce({ instances: [account] });
	await form.save();
	expect(rpc).toHaveBeenCalledWith("AddInstance", {
		name: "S",
		driver,
		...request,
	});
	expect(onsave).not.toHaveBeenCalled();
	expect(onclose).toHaveBeenCalledWith({ mode: "add" });
	expect(form.mode).toBeNull();
});

const server: OpenCodeInstance = {
	...bare,
	id: "oc",
	driver: "opencode",
	port: 4096,
	managed: true,
	env: { A: "1" },
};

it.each<[string, OpenCodeInstance, Fields, object]>([
	["a started server unchanged", server, {}, { port: 4096, env: { A: "1" } }],
	[
		"a started server with its port and environment cleared",
		server,
		{ formPort: "", formEnv: "" },
		{ env: {} },
	],
	[
		"a server it connects to",
		{ ...server, managed: false, url: "http://h:1" },
		{},
		{},
	],
	["a Claude account in the default folder", bare, {}, { configDir: "" }],
	[
		"a Cursor account with its environment unchanged",
		{ ...account, driver: "cursor" },
		{},
		{ configDir: account.configDir },
	],
	[
		"a Cursor account with its environment cleared",
		{ ...account, driver: "cursor", configDir: "/c" },
		{ formEnv: "" },
		{ configDir: "/c", env: {} },
	],
])("updates %s", async (_case, edited, fields, request) => {
	const onsave = vi.fn();
	const form = createAccountForm({ onsave });
	form.openEdit(edited);
	Object.assign(form.state, fields);
	vi.mocked(rpc).mockResolvedValueOnce({ instances: [account] });
	await form.save();
	expect(rpc).toHaveBeenCalledWith("UpdateInstance", {
		instanceId: edited.id,
		name: account.name,
		...request,
	});
	expect(onsave).toHaveBeenCalledWith(edited.id);
	expect(form.mode).toBeNull();
});

it("fills the form from an account, defaulting what it leaves out", () => {
	const unknown = openEditOf({
		...bare,
		driver: "mystery",
		port: 0,
		managed: undefined as unknown as boolean,
	});
	expect(unknown.state).toMatchObject({
		formDriver: "opencode",
		formName: account.name,
		formConfigDir: "",
		formManaged: false,
		formPort: "",
		formUrl: "http://127.0.0.1:0",
		formEnv: "",
		initialFormEnv: "",
	});
	const full = openEditOf({
		...account,
		driver: "opencode",
		port: 4096,
		managed: true,
		url: "http://h:2",
		env: { A: "1", B: "2" },
	});
	expect(full.state).toMatchObject({
		formDriver: "opencode",
		formConfigDir: account.configDir,
		formManaged: true,
		formPort: "4096",
		formUrl: "http://h:2",
		formEnv: "A=1\nB=2",
		initialFormEnv: "A=1\nB=2",
	});
	expect(full.dirty).toBe(false);
});

it("ignores Save when the form is closed or already saving", async () => {
	await createAccountForm().save();
	expect(rpc).not.toHaveBeenCalled();
	const form = openAddWith("claude", { formName: "S" });
	let resolveSave: (response: InstanceListResponse) => void = () => {};
	vi.mocked(rpc).mockReturnValueOnce(
		new Promise<InstanceListResponse>((resolve) => {
			resolveSave = resolve;
		}),
	);
	const first = form.save();
	expect(form.state.formSaving).toBe(true);
	await form.save();
	expect(rpc).toHaveBeenCalledOnce();
	resolveSave({ instances: [account] });
	await first;
	expect(form.mode).toBeNull();
});

it.each([
	["update", () => openEditOf(account)],
	["add", () => openAddWith("claude", { formName: "S" })],
] as const)("names the failed %s in its toast and stays open", async (verb, open) => {
	const form = open();
	vi.mocked(rpc).mockRejectedValueOnce(new Error("Nope"));
	await form.save();
	expect(toastTitles()).toEqual([`Failed to ${verb} instance`]);
	expect(form.state.formSaving).toBe(false);
	expect(form.mode).not.toBeNull();
});

it.each([
	["another driver's account of the same name", { driver: "codex" }, undefined],
	["an OpenCode account with no driver", { driver: undefined }, "new"],
	["an account of another name", { name: "Other" }, undefined],
] as const)("reports the added OpenCode server's id only from a matching account: %s", async (_case, listed, savedId) => {
	const onsave = vi.fn();
	const form = createAccountForm({ onsave });
	form.openAdd("opencode");
	form.state.formName = "S";
	vi.mocked(rpc).mockResolvedValueOnce({
		instances: [{ ...account, id: "new", name: "S", ...listed }],
	});
	await form.save();
	expect(onsave.mock.calls).toEqual(savedId ? [[savedId]] : []);
});
