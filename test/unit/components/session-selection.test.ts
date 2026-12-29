// @vitest-environment jsdom
import { ManagedRuntime, Stream } from "effect";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WsRpcError } from "../../../src/lib/contracts/ws-rpc.js";
import { getSessionCommands } from "../../../src/lib/frontend/components/session/session-commands.js";
import type { SavedTranscript } from "../../../src/lib/frontend/stores/saved-transcripts.js";
import { initSWMessageListener } from "../../../src/lib/frontend/stores/ws-notifications.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import { makeWsRpcClientsLayer } from "../../../src/lib/frontend/transport/shared-client.js";
import * as rpcClient from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import { makeRpcWire } from "../../helpers/rpc-wire.js";
import type { StubTable } from "../../helpers/stub-ws-rpc.js";

const runtimeMock = vi.hoisted(() => ({
	getRuntime: vi.fn(),
	runTransportEffect: vi.fn(),
}));
const savedMock = vi.hoisted(() => ({
	openSavedTranscript: vi.fn<() => Promise<SavedTranscript | undefined>>(),
	saveTranscript: vi.fn(() => Promise.resolve()),
	forgetTranscript: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../../src/lib/frontend/transport/runtime.js", () => runtimeMock);
vi.mock(
	"../../../src/lib/frontend/transport/connection-status.svelte.js",
	() => ({ getIsConnected: () => true }),
);
vi.mock(
	"../../../src/lib/frontend/stores/saved-transcripts.js",
	() => savedMock,
);
vi.mock("../../../src/lib/frontend/utils/markdown.js", () => ({
	renderMarkdown: (text: string) => text,
}));

import {
	currentChat,
	getOrCreateSessionMessages,
	sessionActivity,
	sessionMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import {
	applyGetModelsResponse,
	chooseVariant,
	clearDiscoveryState,
	discoveryState,
	getDraftPick,
	getEffectiveInstanceId,
	handleDefaultModelInfo,
	handleHarnessDefaults,
	handleModelList,
	selectInstance,
	watchCatalogs,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { fileTreeState } from "../../../src/lib/frontend/stores/file-tree.svelte.js";
import { applyInputDraft } from "../../../src/lib/frontend/stores/input-draft.js";
import {
	applyInstanceListResponse,
	instanceState,
} from "../../../src/lib/frontend/stores/instance.svelte.js";
import {
	getDraftProject,
	projectState,
} from "../../../src/lib/frontend/stores/project-state.svelte.js";
import {
	replaceRoute,
	routerState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import {
	clearSessionState,
	sessionState,
} from "../../../src/lib/frontend/stores/session.svelte.js";
import { setSessionScope } from "../../../src/lib/frontend/stores/session-scope.js";
import { todoState } from "../../../src/lib/frontend/stores/todo.svelte.js";
import { savedDraw } from "../../../src/lib/frontend/stores/transcript.svelte.js";
import { turn } from "../../../src/lib/frontend/stores/turn.svelte.js";
import { drawSavedShell } from "../../../src/lib/frontend/transport/session-subscription.svelte.js";
import { detailRowsOf } from "../../helpers/detail-rows.js";
import {
	applyFamilyFeedChange,
	applySessionRemoved,
	seedSessions,
} from "../stores/session-fixtures.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((finish) => {
		resolve = finish;
	});
	return { promise, resolve };
}
let table: { -readonly [K in keyof StubTable]: StubTable[K] };
let wire: ReturnType<typeof makeRpcWire>;
let runtime: ManagedRuntime.ManagedRuntime<
	import("../../../src/lib/frontend/transport/shared-client.js").WsRpcClients,
	never
>;

import * as module from "../../../src/lib/frontend/stores/selection.svelte.js";

let stop: (() => void) | undefined;
let stopCatalogs: (() => void) | undefined;
let pendingTransports = 0;
const originalRpc = rpcClient.rpc;
const rpcSpy = vi.spyOn(rpcClient, "rpc");
const serviceWorker = new EventTarget();
const calls = (tag: string) =>
	wire.requests.filter((request) => request.tag === tag);
const settle = async (pending = 0) => {
	flushSync();
	await tick();
	await vi.waitFor(() => expect(pendingTransports).toBe(pending), {
		interval: 1,
	});
	flushSync();
	await tick();
};
function start() {
	stop = module.watchSelection();
	stopCatalogs = watchCatalogs();
	flushSync();
}

beforeEach(async () => {
	replaceRoute("/?");
	routerState.sessionNotFound = false;
	clearSessionState();
	projectState.projects = [];
	projectState.projectsLoaded = false;
	projectState.newSessionProject = null;
	savedDraw.sessionId = null;
	savedMock.openSavedTranscript.mockResolvedValue(undefined);
	table = {
		ResolveSession: () => ({ projectSlug: "A" }),
		ViewSession: () => ({ ok: true }),
		GetFileTree: () => ({ projectSlug: "A", entries: [] }),
	};
	wire = makeRpcWire(table);
	runtime = ManagedRuntime.make(makeWsRpcClientsLayer(wire.connect));
	runtimeMock.getRuntime.mockResolvedValue(runtime);
	rpcSpy.mockImplementation((tag, payload) => {
		if (!table[tag]) return originalRpc(tag, payload);
		pendingTransports++;
		return originalRpc(tag, payload).finally(() => pendingTransports--);
	});
	runtimeMock.runTransportEffect.mockImplementation((effect) =>
		runtime.runPromise(effect),
	);
});

describe("turn readiness for the shown scope", () => {
	beforeEach(() => {
		clearDiscoveryState();
		openSessionForSetup(null);
		projectState.projects = [
			{ slug: "ready", title: "Ready", folders: ["/ready"] },
		];
		projectState.newSessionProject = "ready";
		replaceRoute("/new?project=ready");
		applyInstanceListResponse({
			instances: ["ready-account", "ready-other"].map((id) => ({
				id,
				name: id,
				driver: "opencode",
				isDefault: id === "ready-account",
				port: 0,
				managed: false,
				status: "healthy",
				restartCount: 0,
				createdAt: 0,
				capabilities: { supportsMultiFolder: false, supportsWorktree: false },
			})),
		});
	});
	afterEach(() => {
		clearDiscoveryState();
		applyInstanceListResponse({ instances: [] });
	});

	function pickModel() {
		const providers = [
			{
				id: "openai",
				name: "OpenAI",
				configured: true,
				models: [{ id: "gpt", name: "GPT", provider: "openai" }],
			},
		];
		handleDefaultModelInfo({ model: "gpt", provider: "openai" });
		handleModelList({ providers });
		applyGetModelsResponse({
			projectSlug: "ready",
			instanceId: "ready-account",
			providers,
			active: { model: "gpt", provider: "openai" },
		});
	}

	it("a placed session is ready without a draft model pick", () => {
		seedSessions([
			{ id: "ready-placed", title: "Ready", projectSlug: "ready" },
		]);
		module.selection.open("ready-placed");
		expect(getDraftPick()).toBeUndefined();
		expect(turn().ready).toBe(true);
	});
	it.each([
		"placing",
		"drawn",
	] as const)("an unplaced %s session is not ready", (kind) => {
		const sessionId = `ready-${kind}`;
		module.selection.open(sessionId);
		if (kind === "drawn") savedDraw.sessionId = sessionId;
		expect(module.selection.shown.kind).toBe(kind);
		expect(turn().ready).toBe(false);
	});
	it("a draft without its account's model pick is not ready", () => {
		expect(getEffectiveInstanceId()).toBe("ready-account");
		expect(getDraftPick()).toBeUndefined();
		expect(turn().ready).toBe(false);
	});
	it("a supported draft with its account's model pick is ready", () => {
		pickModel();
		expect(getDraftPick()?.instanceId).toBe("ready-account");
		expect(turn().ready).toBe(true);
	});
	it("another account's model pick does not make the draft ready", () => {
		pickModel();
		selectInstance("ready-other");
		expect(getEffectiveInstanceId()).toBe("ready-other");
		expect(getDraftPick()).toBeUndefined();
		expect(turn().ready).toBe(false);
	});
	it.each([
		false,
		true,
	])("a multifolder draft is ready only when supported: %s", (supported) => {
		pickModel();
		projectState.projects = [
			{
				slug: "ready",
				title: "Ready",
				folders: ["/ready", "/second"],
			},
		];
		const account = instanceState.instances.find(
			(item) => item.id === "ready-account",
		);
		if (!account) throw new Error("missing account");
		account.capabilities = {
			supportsMultiFolder: supported,
			supportsWorktree: false,
		};
		expect(getDraftPick()).toBeDefined();
		expect(turn().ready).toBe(supported);
	});
	it("a loaded directory with no account stays ready for the actionable send failure", () => {
		applyInstanceListResponse({ instances: [] });
		expect(instanceState.loaded).toBe(true);
		expect(getEffectiveInstanceId()).toBeUndefined();
		expect(turn().ready).toBe(true);
	});
	it("an account directory still loading cannot make a draft ready", () => {
		applyInstanceListResponse({ instances: [] });
		instanceState.loaded = false;
		expect(turn().ready).toBe(false);
	});
});
afterEach(async () => {
	stop?.();
	stop = undefined;
	stopCatalogs?.();
	stopCatalogs = undefined;
	await settle(pendingTransports);
	if (runtime) await runtime.dispose();
	runtimeMock.getRuntime.mockReset();
	runtimeMock.runTransportEffect.mockReset();
	sessionActivity.clear();
	sessionMessages.clear();
	replaceRoute("/?");
});

describe("session selection at the browser RPC wire", () => {
	it("setup opens a placed session in its project and clearing returns home", async () => {
		start();
		openSessionForSetup("setup-session", "setup-project");
		expect(module.selection.shown).toEqual({
			kind: "placed",
			sessionId: "setup-session",
			project: "setup-project",
		});
		expect(routerState.path).toBe("/s/setup-session");
		await settle();
		await vi.waitFor(() =>
			expect(
				calls("ViewSession").map((request) => request.payload),
			).toMatchObject([{ sessionId: "setup-session" }]),
		);
		openSessionForSetup(null);
		expect(module.selection.shown).toEqual({ kind: "none" });
		expect(routerState.path).toBe("/");
	});
	it.each([
		"A",
		"B",
	])("a notification naming project %s opens its session through selection", async (slug) => {
		Object.defineProperty(navigator, "serviceWorker", {
			configurable: true,
			value: serviceWorker,
		});
		initSWMessageListener();
		seedSessions([
			{ id: `notification-${slug}`, title: "Notification", projectSlug: slug },
		]);
		start();
		serviceWorker.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "navigate_to_session",
					sessionId: `notification-${slug}`,
					slug,
					url: `/p/${slug}/s/notification-${slug}?legacy=1`,
				},
			}),
		);
		expect(routerState.path).toBe(`/s/notification-${slug}`);
		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: slug,
			sessionId: `notification-${slug}`,
		});
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(1));
		expect(calls("ViewSession")[0]?.payload).toEqual({
			_tag: "ViewSession",
			sessionId: `notification-${slug}`,
			originId: expect.any(String),
		});
		expect(calls("ResolveSession")).toHaveLength(0);
		// 9: the session's own project is marked here, with no round trip.
		expect(module.selection.scope?.project).toBe(slug);
		expect(calls("AttachProject")).toHaveLength(0);
	});
	it.each([
		false,
		true,
	])("a fork reply follows only the scope at press, moved away: %s", async (moved) => {
		const parent = {
			id: `fork-parent-${moved}`,
			title: "Parent",
			projectSlug: "A",
			accountId: null,
			status: "idle" as const,
		};
		const other = {
			id: `fork-other-${moved}`,
			title: "Other",
			projectSlug: "A",
		};
		seedSessions([parent, other]);
		module.selection.open(parent.id);
		const pending = deferred<{
			projectSlug: string;
			sessionId: string;
			forkedFrom: string;
		}>();
		table.ForkSession = () => pending.promise;
		start();
		const command = getSessionCommands(
			parent,
			Date.now(),
			{ rename() {} },
			"center",
		).find((item) => "testId" in item && item.testId === "session-ctx-fork");
		if (!command || !("run" in command))
			throw new Error("missing fork command");
		command.run();
		await vi.waitFor(() => expect(calls("ForkSession")).toHaveLength(1));
		expect(calls("ForkSession")[0]?.payload).toEqual({
			_tag: "ForkSession",
			sessionId: parent.id,
			originId: expect.any(String),
		});
		if (moved) module.selection.open(other.id);
		await settle(1);
		const viewsBeforeReply = calls("ViewSession").length;
		// The reply names the fork's project, which a fork into another project changes (m379.11).
		pending.resolve({
			projectSlug: "B",
			sessionId: `fork-reply-${moved}`,
			forkedFrom: parent.id,
		});
		await settle();
		expect(routerState.path).toBe(
			`/s/${moved ? other.id : `fork-reply-${moved}`}`,
		);
		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: moved ? "A" : "B",
			sessionId: moved ? other.id : `fork-reply-${moved}`,
		});
		if (moved) expect(calls("ViewSession")).toHaveLength(viewsBeforeReply);
		else {
			await vi.waitFor(() =>
				expect(calls("ViewSession")).toHaveLength(viewsBeforeReply + 1),
			);
			expect(sessionState.currentFork?.forkedFrom).toBe(parent.id);
		}
		expect(calls("ResolveSession")).toHaveLength(0);
	});
	it("follow without a captured scope neither places a session nor moves the route", () => {
		replaceRoute("/?");
		module.selection.follow(null, "follow-no-scope", "push");
		expect(routerState.path).toBe("/");
		module.selection.open("follow-no-scope");
		expect(module.selection.shown).toEqual({
			kind: "placing",
			sessionId: "follow-no-scope",
		});
	});
	it("follow places a draft's new session before showing it, without a resolve", () => {
		replaceRoute("/new?project=follow-project");
		const from = module.selection.scope;
		expect(from).toEqual({ project: "follow-project", sessionId: null });
		if (!from) throw new Error("draft has no scope");

		module.selection.follow(from, "follow-created", "push");

		expect(routerState.path).toBe("/s/follow-created");
		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: "follow-project",
			sessionId: "follow-created",
		});
		expect(calls("ResolveSession")).toHaveLength(0);
	});
	it("follow compares the scope's project and session values", () => {
		seedSessions([{ id: "follow-parent", title: "Parent", projectSlug: "A" }]);
		module.selection.open("follow-parent");
		const from = { project: "A", sessionId: "follow-parent" };
		expect(module.selection.scope).toEqual(from);
		expect(module.selection.scope).not.toBe(from);

		module.selection.follow(from, "follow-side", "push");

		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: "A",
			sessionId: "follow-side",
		});
	});
	it.each([
		"session",
		"project",
		"draft",
		"home",
	] as const)("a follow after opening another %s places only its reply's session and leaves the route alone", (destination) => {
		const suffix = `follow-late-${destination}`;
		seedSessions([
			{ id: `${suffix}-parent`, title: "Parent", projectSlug: "A" },
			{ id: `${suffix}-other`, title: "Other", projectSlug: "B" },
		]);
		module.selection.open(`${suffix}-parent`);
		const from = module.selection.scope;
		if (!from) throw new Error("parent has no scope");
		if (destination === "session") module.selection.open(`${suffix}-other`);
		else if (destination === "project") module.selection.openDraft("B");
		else if (destination === "draft") module.selection.openDraft("A");
		else replaceRoute("/?");
		const path = routerState.path;
		const search = routerState.search;
		const shown = module.selection.shown;

		module.selection.follow(from, `${suffix}-reply`, "replace");

		expect(routerState.path).toBe(path);
		expect(routerState.search).toBe(search);
		expect(module.selection.shown).toEqual(shown);
		module.selection.open(`${suffix}-reply`);
		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: "A",
			sessionId: `${suffix}-reply`,
		});
		module.selection.open(`${suffix}-unrelated`);
		expect(module.selection.shown).toEqual({
			kind: "placing",
			sessionId: `${suffix}-unrelated`,
		});
		expect(calls("ResolveSession")).toHaveLength(0);
	});
	it("a draft follow cannot replace a newly selected project's draft", () => {
		replaceRoute("/new?project=follow-A");
		const from = module.selection.scope;
		if (!from) throw new Error("draft has no scope");
		module.selection.openDraft("follow-B");

		module.selection.follow(from, "follow-draft-late", "push");

		expect(module.selection.shown).toEqual({
			kind: "draft",
			project: "follow-B",
			draftId: expect.any(String),
		});
		module.selection.open("follow-draft-late");
		expect(module.selection.shown).toEqual({
			kind: "placed",
			project: "follow-A",
			sessionId: "follow-draft-late",
		});
	});
	it("a late cold-link resolve never moves the session now shown or its project", async () => {
		const pending = deferred<{ projectSlug: string | null }>();
		table.ResolveSession = () => pending.promise;
		replaceRoute("/s/attach-old");
		start();
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		seedSessions([{ id: "attach-new", title: "New", projectSlug: "B" }]);
		module.selection.open("attach-new");
		await settle(1);
		pending.resolve({ projectSlug: "A" });
		await settle();
		expect(module.selection.shown).toEqual({
			kind: "placed",
			sessionId: "attach-new",
			project: "B",
		});
		expect(routerState.path).toBe("/s/attach-new");
		expect(module.selection.scope?.project).toBe("B");
		expect(calls("AttachProject")).toHaveLength(0);
	});
	it("a late resolve never moves another session or its route", async () => {
		const pending = deferred<{ projectSlug: string | null }>();
		table.ResolveSession = () => pending.promise;
		start();
		module.selection.open("resolve-old");
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		seedSessions([{ id: "resolve-new", title: "New", projectSlug: "A" }]);
		module.selection.open("resolve-new");
		await settle(1);
		pending.resolve({ projectSlug: null });
		await settle();
		expect(module.selection.shown).toEqual({
			kind: "placed",
			sessionId: "resolve-new",
			project: "A",
		});
		expect(routerState.sessionNotFound).toBe(false);
		expect(routerState.path).toBe("/s/resolve-new");
	});
	it("two quick new drafts in different projects finish on the second project with no round trip", async () => {
		projectState.projects = ["A", "B", "C"].map((slug) => ({
			slug,
			title: slug,
			folders: [`/${slug}`],
		}));
		projectState.projectsLoaded = true;
		start();
		module.selection.openDraft("B");
		flushSync();
		expect(module.selection.scope?.project).toBe("B");
		module.selection.openDraft("C");
		await settle();
		expect(calls("AttachProject")).toHaveLength(0);
		expect(module.selection.scope?.project).toBe("C");
		expect(module.selection.scope).toEqual({
			project: "C",
			sessionId: null,
			draftId: expect.any(String),
		});
	});
	it("places a live sidebar session immediately without attach or resolve", async () => {
		seedSessions([{ id: "sidebar", title: "Sidebar", projectSlug: "A" }]);
		start();
		module.selection.open("sidebar");
		expect(module.selection.shown).toEqual({
			kind: "placed",
			sessionId: "sidebar",
			project: "A",
		});
		await settle();
		expect(calls("ResolveSession")).toHaveLength(0);
		expect(calls("AttachProject")).toHaveLength(0);
	});
	it("an unknown session goes home with the not-found notice", async () => {
		table.ResolveSession = () => ({ projectSlug: null });
		start();
		module.selection.open("unknown");
		await vi.waitFor(() => expect(routerState.path).toBe("/"));
		expect(routerState.sessionNotFound).toBe(true);
		expect(module.selection.shown).toEqual({ kind: "none" });
		// 10: an unknown session names no project; with none listed, home shows none.
		expect(module.selection.scope).toBeNull();
		expect(calls("AttachProject")).toHaveLength(0);
	});
	it("draws a saved cold page while every scoped read and feed waits for placement", async () => {
		const pending = deferred<{ projectSlug: string | null }>();
		table.ResolveSession = () => pending.promise;
		savedMock.openSavedTranscript.mockResolvedValue({
			schema: 1,
			sessionId: "saved",
			project: "A",
			protocolVersion: 1,
			openedAt: 1,
			snapshot: { _tag: "snapshot", sequence: 1, rows: [], hasMore: false },
		});
		replaceRoute("/s/saved");
		start();
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		await settle(1);
		expect(module.selection.shown).toEqual({
			kind: "drawn",
			sessionId: "saved",
		});
		expect(module.selection.scope).toBeNull();
		expect(wire.requests.map((request) => request.tag)).toEqual([
			"ResolveSession",
		]);
		pending.resolve({ projectSlug: "A" });
		await vi.waitFor(() =>
			expect(module.selection.shown).toEqual({
				kind: "placed",
				sessionId: "saved",
				project: "A",
			}),
		);
		await vi.waitFor(() => expect(calls("GetFileTree")).toHaveLength(1));
		expect(savedDraw.sessionId).toBeNull();
	});
	it("saved sidebar rows never place a session", async () => {
		const pending = deferred<{ projectSlug: string | null }>();
		table.ResolveSession = () => pending.promise;
		replaceRoute("/s/saved-sidebar");
		drawSavedShell({
			schema: 2,
			protocolVersion: 1,
			savedAt: 1,
			rows: [
				{
					id: "saved-sidebar",
					title: "Saved",
					status: "idle",
					projectSlug: "stale",
					accountId: null,
				},
			],
		});
		start();
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		await settle(1);
		expect(module.selection.shown).toEqual({
			kind: "placing",
			sessionId: "saved-sidebar",
		});
		expect(module.selection.scope).toBeNull();
		pending.resolve({ projectSlug: "A" });
		await vi.waitFor(() =>
			expect(module.selection.shown).toEqual({
				kind: "placed",
				sessionId: "saved-sidebar",
				project: "A",
			}),
		);
	});
	it.each([
		"B",
		null,
	])("discards a saved page placed in %s instead of its saved project", async (project) => {
		const pending = deferred<{ projectSlug: string | null }>();
		table.ResolveSession = () => pending.promise;
		savedMock.openSavedTranscript.mockResolvedValue({
			schema: 1,
			sessionId: `foreign-saved-${project}`,
			project: "A",
			protocolVersion: 1,
			openedAt: 1,
			snapshot: {
				_tag: "snapshot",
				sequence: 1,
				rows: detailRowsOf({
					id: "saved-message",
					role: "user",
					time: { created: 1 },
					parts: [
						{ id: "saved-text", type: "text", text: "provisional saved text" },
					],
				}),
				hasMore: false,
			},
		});
		replaceRoute(`/s/foreign-saved-${project}`);
		start();
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		await settle(1);
		expect(currentChat().messages).toHaveLength(1);
		pending.resolve({ projectSlug: project });
		await settle();
		expect(currentChat().messages).toHaveLength(0);
		expect(savedDraw.sessionId).toBeNull();
	});
	it("a late file-tree reply never appears under the next scope", async () => {
		const first = deferred<{ projectSlug: string; entries: string[] }>();
		table.GetFileTree = (payload) =>
			"sessionId" in payload && payload.sessionId === "tree-old"
				? first.promise
				: { projectSlug: "A", entries: ["new.txt"] };
		seedSessions([
			{ id: "tree-old", title: "Old", projectSlug: "A" },
			{ id: "tree-new", title: "New", projectSlug: "A" },
		]);
		module.selection.open("tree-old");
		start();
		await vi.waitFor(() => expect(calls("GetFileTree")).toHaveLength(1));
		module.selection.open("tree-new");
		await vi.waitFor(() => expect(fileTreeState.entries).toEqual(["new.txt"]));
		first.resolve({ projectSlug: "A", entries: ["old.txt"] });
		await settle();
		expect(fileTreeState.entries).toEqual(["new.txt"]);
	});
	it("a cold session link places and marks its project in one resolve", async () => {
		table.ResolveSession = () => ({ projectSlug: "B" });
		replaceRoute("/s/cold");
		start();
		await vi.waitFor(() =>
			expect(module.selection.shown).toEqual({
				kind: "placed",
				sessionId: "cold",
				project: "B",
			}),
		);
		await settle();
		expect(module.selection.scope?.project).toBe("B");
		expect(calls("ResolveSession")).toHaveLength(1);
		expect(calls("AttachProject")).toHaveLength(0);
	});
	describe("the project a home page marks", () => {
		beforeEach(() => {
			projectState.projects = ["A", "B"].map((slug) => ({
				slug,
				title: slug,
				folders: [`/${slug}`],
			}));
			projectState.projectsLoaded = true;
		});
		it("choosing a project scope from home marks that project with no round trip", async () => {
			start();
			setSessionScope("B");
			flushSync();
			expect(module.selection.scope?.project).toBe("B");
			expect(module.selection.scope).toEqual({ project: "B", sessionId: null });
			await settle();
			expect(calls("AttachProject")).toHaveLength(0);
		});
		it("11: a scope naming a project the daemon no longer holds shows the home draft's project, the first", async () => {
			start();
			setSessionScope("gone");
			await settle();
			expect(module.selection.scope?.project).toBe("A");
			expect(calls("AttachProject")).toHaveLength(0);
		});
		it("12: nothing is marked before the project list loads; the first project is marked once it does", async () => {
			const projects = projectState.projects;
			projectState.projects = [];
			projectState.projectsLoaded = false;
			start();
			await settle();
			expect(module.selection.scope).toBeNull();
			projectState.projects = projects;
			projectState.projectsLoaded = true;
			await settle();
			expect(module.selection.scope?.project).toBe("A");
			expect(calls("AttachProject")).toHaveLength(0);
		});
	});
	it("home reads the attached project's catalogs and files and keeps its draft send ready", async () => {
		clearDiscoveryState();
		projectState.projects = [
			{ slug: "B", title: "Project B", folders: ["/B"] },
		];
		projectState.newSessionProject = "B";
		applyInstanceListResponse({
			instances: [
				{
					id: "home-opencode",
					name: "OpenCode",
					driver: "opencode",
					isDefault: true,
					port: 0,
					managed: false,
					status: "healthy",
					restartCount: 0,
					createdAt: 0,
				},
			],
		});
		const models = {
			projectSlug: "B",
			instanceId: "home-opencode",
			providers: [
				{
					id: "openai",
					name: "OpenAI",
					configured: true,
					models: [{ id: "gpt", name: "GPT", provider: "openai" }],
				},
			],
			active: { model: "gpt", provider: "openai" },
		};
		table.GetModels = () => models;
		table.GetAgents = () => ({
			projectSlug: "B",
			providerScope: { id: "opencode", name: "OpenCode" },
			agents: [{ id: "build", name: "Build" }],
		});
		table.GetCommands = () => ({
			projectSlug: "B",
			commands: [{ name: "compact" }],
		});
		table.GetFileTree = () => ({ projectSlug: "B", entries: ["home.ts"] });
		table.SubscribeDraftModels = () => Stream.make(models);
		handleDefaultModelInfo({ model: "gpt", provider: "openai" });
		try {
			start();
			await vi.waitFor(() => expect(calls("GetModels")).toHaveLength(1));
			await vi.waitFor(() =>
				expect(getDraftPick()).toMatchObject({
					instanceId: "home-opencode",
					model: { modelId: "gpt", providerId: "openai" },
				}),
			);
			expect(module.selection.shown).toEqual({ kind: "none" });
			expect(module.selection.scope).toEqual({ project: "B", sessionId: null });
			expect(getDraftProject()).toBe("B");
			for (const tag of [
				"GetModels",
				"GetAgents",
				"GetCommands",
				"SubscribeDraftModels",
				"GetFileTree",
			])
				expect(calls(tag)[0]?.payload).toMatchObject({
					projectSlug: getDraftProject(),
				});
			expect(fileTreeState.entries).toEqual(["home.ts"]);
			for (const tag of [
				"ViewSession",
				"SubscribeSessionDetail",
				"SubscribeSessionTodos",
				"SubscribeSessionFamily",
				"SubscribeRootTasks",
				"SubscribeInputDraft",
			])
				expect(calls(tag)).toHaveLength(0);
		} finally {
			projectState.projects = [];
			projectState.newSessionProject = null;
			clearDiscoveryState();
			applyInstanceListResponse({ instances: [] });
		}
	});
	it.each([
		"shell",
		"family",
	])("deleting the open %s session selects the next filtered session with no notice", async (source) => {
		replaceRoute("/?p=A");
		const id = `${source}-deleted`;
		const survivor = `${source}-survivor`;
		const deleted = { id, title: "Deleted", projectSlug: "A" };
		seedSessions([
			...(source === "shell" ? [deleted] : []),
			{ id: "other-project", title: "Other", projectSlug: "B" },
			{ id: survivor, title: "Survivor", projectSlug: "A" },
		]);
		start();
		if (source === "family")
			applyFamilyFeedChange({
				_tag: "snapshot",
				rows: [{ ...deleted, parentID: survivor }],
			});
		module.selection.open(id);
		await settle();
		expect(module.selection.shown).toEqual({
			kind: "placed",
			sessionId: id,
			project: "A",
		});
		if (source === "family")
			applyFamilyFeedChange({ _tag: "remove", id, deleted: true });
		else applySessionRemoved(id);
		await vi.waitFor(() => expect(routerState.path).toBe(`/s/${survivor}`));
		expect(routerState.sessionNotFound).toBe(false);
	});
	it("deleting the last session goes home and clears the shown session", async () => {
		seedSessions([{ id: "last", title: "Last", projectSlug: "A" }]);
		start();
		module.selection.open("last");
		await settle();
		todoState.items = [{ id: "old", subject: "Old todo", status: "pending" }];
		getOrCreateSessionMessages("last").contextPercent = 75;
		applySessionRemoved("last");
		await vi.waitFor(() => expect(routerState.path).toBe("/"));
		expect(sessionState.currentId).toBeNull();
		expect(routerState.sessionNotFound).toBe(false);
		expect(todoState.items).toEqual([]);
		expect(currentChat().contextPercent).toBe(0);
	});
	it("a session deleted with its draft handed back follows to that draft, not the next session", async () => {
		seedSessions([
			{ id: "other", title: "Other", projectSlug: "A" },
			{ id: "preparing", title: "Preparing", projectSlug: "A" },
		]);
		start();
		module.selection.open("preparing");
		await settle();
		applySessionRemoved("preparing", {
			returnedTo: "draft-1",
			projectSlug: "A",
		});
		await settle();
		expect(routerState.path).toBe("/draft/draft-1");
		expect(new URLSearchParams(routerState.search).get("project")).toBe("A");
		expect(routerState.sessionNotFound).toBe(false);
	});
	it.each([
		"after",
		"before",
	])("a view following a promotion lands on the draft its failed launch hands back, deleted %s the promotion arrives", async (deletion) => {
		table.ResolveSession = () => {
			throw new WsRpcError({
				message: "Unknown session: launched",
				code: "unknown-session",
			});
		};
		start();
		replaceRoute("/draft/draft-1?project=A");
		await settle();
		const deleted = () =>
			applySessionRemoved("launched", {
				returnedTo: "draft-1",
				projectSlug: "A",
			});
		if (deletion === "before") deleted();
		// The promotion beats the session's row, and the view follows it there.
		applyInputDraft(
			{
				_tag: "promoted",
				sessionId: "launched",
				projectSlug: "A",
				text: "hi",
			},
			{ draft: "draft-1" },
		);
		replaceRoute("/s/launched");
		await settle();
		if (deletion === "after") deleted();
		await settle();
		expect(routerState.path).toBe("/draft/draft-1");
		expect(routerState.sessionNotFound).toBe(false);
	});
	it("sends one view after placement and keeps the current route when an earlier view completes", async () => {
		const pending = deferred<{ projectSlug: string | null }>();
		const draft = deferred<{ ok: true }>();
		const secondVisit = deferred<{ ok: true }>();
		let oldVisits = 0;
		table.ResolveSession = () => pending.promise;
		table.ViewSession = ({ sessionId }) => {
			if (sessionId !== "view-old") return { ok: true };
			oldVisits++;
			if (oldVisits === 1) return draft.promise;
			if (oldVisits === 2) return secondVisit.promise;
			return { ok: true };
		};
		seedSessions([{ id: "view-new", title: "New", projectSlug: "A" }]);
		start();
		module.selection.open("view-old");
		await vi.waitFor(() => expect(calls("ResolveSession")).toHaveLength(1));
		expect(calls("ViewSession")).toHaveLength(0);
		pending.resolve({ projectSlug: "A" });
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(1));
		module.selection.open("view-new");
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(2));
		draft.resolve({ ok: true });
		await settle();
		expect(routerState.path).toBe("/s/view-new");
		expect(module.selection.shown).toMatchObject({
			kind: "placed",
			sessionId: "view-new",
		});
		expect(
			calls("ViewSession").filter(
				(request) =>
					(request.payload as { sessionId: string }).sessionId === "view-old",
			),
		).toHaveLength(1);
		module.selection.open("view-old");
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(3));
		module.selection.open("view-new");
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(4));
		module.selection.open("view-old");
		await vi.waitFor(() => expect(calls("ViewSession")).toHaveLength(5));
		secondVisit.resolve({ ok: true });
		await settle();
		expect(routerState.path).toBe("/s/view-old");
		expect(module.selection.shown).toMatchObject({
			kind: "placed",
			sessionId: "view-old",
		});
		expect(
			calls("ViewSession").filter(
				(request) =>
					(request.payload as { sessionId: string }).sessionId === "view-old",
			),
		).toHaveLength(3);
	});
	it("consumes the pick on session bind so the next draft starts on the default", async () => {
		clearDiscoveryState();
		openSessionForSetup(null);
		applyInstanceListResponse({
			instances: ["claude", "claude-2", "opencode"].map((id) => ({
				id,
				name: id,
				port: 0,
				managed: false,
				status: "healthy",
				restartCount: 0,
				createdAt: 0,
				driver: id === "opencode" ? "opencode" : "claude",
				isDefault: id === "claude" || id === "opencode",
			})),
			providerCapabilities: {},
		});
		const defaults = {
			projectSlug: "conduit",
			providers: [
				{
					id: "claude",
					name: "Claude",
					configured: true,
					models: [
						{
							id: "sonnet",
							name: "Sonnet",
							provider: "claude",
							variants: ["high"],
						},
					],
				},
				{
					id: "openai",
					name: "OpenAI",
					configured: true,
					models: [{ id: "gpt", name: "GPT", provider: "openai" }],
				},
			],
			instanceId: "claude",
			active: { model: "sonnet", provider: "claude" },
		};
		handleDefaultModelInfo({ model: "sonnet", provider: "claude" });
		handleModelList({ providers: defaults.providers });
		applyGetModelsResponse({
			projectSlug: "conduit",
			instanceId: "opencode",
			providers: defaults.providers.filter(
				(provider) => provider.id !== "claude",
			),
		});
		handleHarnessDefaults({
			_tag: "harnessDefaults",
			claude: {
				status: "ok",
				pick: {
					modelId: "sonnet",
					providerId: "claude",
					effort: "",
					contextWindow: "",
				},
			},
			opencode: {
				status: "ok",
				pick: {
					modelId: "gpt",
					providerId: "openai",
					effort: "",
					contextWindow: "",
				},
			},
		});
		applyGetModelsResponse(defaults);
		seedSessions([
			{
				id: "picked-session",
				title: "Picked",
				projectSlug: "conduit",
				accountId: "opencode",
			},
		]);
		stop = module.watchSelection();
		flushSync();
		try {
			selectInstance("opencode");
			expect(discoveryState.hasInstanceChoice).toBe(true);
			module.selection.open("picked-session");
			await settle();
			expect(discoveryState.hasInstanceChoice).toBe(false);
			openSessionForSetup(null);
			await settle();
			expect(discoveryState.hasModelChoice).toBe(false);
			expect(getEffectiveInstanceId()).toBe("claude");
			openSessionForSetup("picked-session", "conduit");
			await settle();
			applyGetModelsResponse({
				...defaults,
				active: { model: "gpt", provider: "openai" },
			});
			openSessionForSetup(null);
			await settle();
			expect(getEffectiveInstanceId()).toBe("claude");
			applyGetModelsResponse(defaults);
			chooseVariant("high");
			expect(getEffectiveInstanceId()).toBe("claude");
			expect(getDraftPick()).toMatchObject({
				instanceId: "claude",
				model: { modelId: "sonnet", providerId: "claude", variant: "high" },
			});
			selectInstance("opencode");
			expect(getDraftPick()).toMatchObject({
				instanceId: "opencode",
				model: { modelId: "gpt", providerId: "openai" },
			});
		} finally {
			stop();
			stop = undefined;
			clearDiscoveryState();
			applyInstanceListResponse({ instances: [] });
		}
	});
});
