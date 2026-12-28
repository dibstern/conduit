import { assert, beforeEach, describe, expect, it } from "vitest";
import {
	answerKey,
	applyApprovalEnvelope,
	clearAll,
	clearAllPermissions,
	getDescendantSessionIds,
	getLocalPermissions,
	getRemotePermissions,
	isApprovalPending,
	pendingQuestionFor,
	permissionsState,
	sendAnswer,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { routerState } from "../../../src/lib/frontend/stores/router.svelte.js";
import { clearSessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import { openSessionForSetup } from "../../../src/lib/frontend/stories/session-setup.js";
import type { PermissionId } from "../../../src/lib/frontend/types.js";
import type { Approval } from "../../../src/lib/shared-types.js";
import { seedSessionsWithFamily } from "./session-fixtures.js";

/** Cast a plain string to PermissionId for test data. */
const pid = (s: string) => s as PermissionId;

// The approvals subscription is the store's only writer: seed it the same way.
let sequence = 0;
const upsert = (item: Approval) =>
	applyApprovalEnvelope({ _tag: "upsert", item, sequence: ++sequence });
const permissionAsked = (
	fields: Omit<Extract<Approval, { _tag: "permission" }>, "_tag">,
) => upsert({ _tag: "permission", ...fields });
const questionAsked = (
	fields: Omit<Extract<Approval, { _tag: "question" }>, "_tag">,
) => upsert({ _tag: "question", ...fields });

beforeEach(() => {
	clearAll();
	clearSessionState();
});

import { scopedId } from "../../../src/lib/frontend/stores/environment-session.svelte.js";
import {
	Machine,
	machines,
} from "../../../src/lib/frontend/transport/environments.svelte.js";
import { reduce } from "../../../src/lib/frontend/transport/subscription-state.js";

// T3 threadDetail: identical tool IDs and a rebase on another installation
// cannot settle or displace an unanswered question on this one.
it("isolates approval snapshots, tool correlations and in-flight replies", async () => {
	const host = new Machine({
		environmentId: crypto.randomUUID(),
		grantId: crypto.randomUUID(),
		name: "B",
		origin: "https://b.example.ts.net",
	});
	const key = (id: string) => scopedId(host.profile, id);
	const question = {
		_tag: "question",
		toolId: "ask",
		toolUseId: "tool",
		sessionId: "same",
		questions: [],
	} as const;
	const permission = {
		_tag: "permission",
		requestId: pid("allow"),
		toolName: "Bash",
		toolInput: {},
		sessionId: "same",
	} as const;
	upsert(question);
	upsert(permission);
	machines.set(host.id, host);
	try {
		const reset = (rows: Approval[], sequence: number) => {
			host.approvals = reduce(
				host.approvals,
				{ _tag: "snapshot", rows, sequence },
				(row) => (row._tag === "permission" ? row.requestId : row.toolId),
			);
		};
		reset([permission, question], 1);
		expect(getLocalPermissions("same")).toHaveLength(1);
		expect(getLocalPermissions(key("same"))).toHaveLength(1);
		const a = pendingQuestionFor("tool", "same"),
			b = pendingQuestionFor("tool", key("same"));
		assert(a && b);
		expect(answerKey(a)).not.toBe(answerKey(b));
		let replies = 0;
		const send = async () => {
			replies++;
		};
		await Promise.all([
			sendAnswer(answerKey(a), "submitted", send),
			sendAnswer(answerKey(b), "submitted", send),
			sendAnswer(answerKey(b), "submitted", send),
		]);
		expect(replies).toBe(2);
		reset([], 2);
		expect(isApprovalPending("allow")).toBe(true);
		expect(isApprovalPending(key("allow"))).toBe(false);
		expect(pendingQuestionFor("tool", "same")).toBeDefined();
		expect(pendingQuestionFor("tool", key("same"))).toBeUndefined();
	} finally {
		machines.delete(host.id);
		host.dispose();
	}
});
describe("applyApprovalEnvelope", () => {
	const question = {
		_tag: "question",
		sessionId: "s1",
		toolId: "que-1",
		toolUseId: "call-1",
		providerId: "opencode",
		questions: [
			{
				question: "Which?",
				header: "Pick",
				options: [{ label: "A" }],
				multiSelect: false,
			},
		],
	} as const;
	const permission = {
		_tag: "permission",
		sessionId: "child-1",
		requestId: pid("perm-1"),
		toolName: "Bash",
		toolInput: { command: "ls" },
		always: ["ls *"],
		permissionTitle: "Run ls",
	} as const;

	it("drives both lists from snapshot, upsert and remove, and reports what entered", () => {
		expect(
			applyApprovalEnvelope({
				_tag: "snapshot",
				rows: [question],
				sequence: 5,
			}),
		).toEqual([question]);
		expect(applyApprovalEnvelope({ _tag: "synchronized" })).toEqual([]);
		expect(permissionsState.pendingQuestions).toEqual([
			{
				toolId: "que-1",
				sessionId: "s1",
				toolUseId: "call-1",
				providerId: "opencode",
				questions: question.questions,
			},
		]);

		expect(
			applyApprovalEnvelope({ _tag: "upsert", item: permission, sequence: 6 }),
		).toEqual([permission]);
		expect(permissionsState.pendingPermissions).toEqual([
			{
				id: "perm-1",
				requestId: "perm-1",
				sessionId: "child-1",
				toolName: "Bash",
				toolInput: { command: "ls" },
				always: ["ls *"],
				permissionTitle: "Run ls",
			},
		]);

		// A replayed upsert at or below what we hold is not news.
		expect(
			applyApprovalEnvelope({ _tag: "upsert", item: permission, sequence: 6 }),
		).toEqual([]);

		applyApprovalEnvelope({ _tag: "remove", id: "perm-1", sequence: 7 });
		applyApprovalEnvelope({ _tag: "remove", id: "que-1", sequence: 8 });
		expect(permissionsState.pendingPermissions).toEqual([]);
		expect(permissionsState.pendingQuestions).toEqual([]);
	});

	it("a reconnect snapshot reports only approvals it did not already hold", () => {
		applyApprovalEnvelope({ _tag: "snapshot", rows: [question], sequence: 5 });
		applyApprovalEnvelope({ _tag: "synchronized" });
		expect(
			applyApprovalEnvelope({
				_tag: "snapshot",
				rows: [question, permission],
				sequence: 9,
			}),
		).toEqual([permission]);
		// And one that leaves an approval out has resolved it while we were away.
		applyApprovalEnvelope({
			_tag: "snapshot",
			rows: [permission],
			sequence: 10,
		});
		expect(permissionsState.pendingQuestions).toEqual([]);
		expect(permissionsState.pendingPermissions.map((p) => p.id)).toEqual([
			"perm-1",
		]);
	});

	it("stopping the feed forgets everything, so the next snapshot starts clean", () => {
		applyApprovalEnvelope({ _tag: "snapshot", rows: [question], sequence: 50 });
		clearAllPermissions();
		expect(permissionsState.pendingQuestions).toEqual([]);
		// A restarted feed may be at a lower sequence; it must still apply.
		expect(
			applyApprovalEnvelope({
				_tag: "snapshot",
				rows: [permission],
				sequence: 3,
			}),
		).toEqual([permission]);
	});
});

describe("clearAll", () => {
	it("clears all pending items", () => {
		permissionAsked({
			sessionId: "ses-1",
			requestId: pid("r1"),
			toolName: "Write",
			toolInput: {},
		});
		questionAsked({
			sessionId: "s1",
			toolId: "t1",
			questions: [
				{
					question: "Q",
					header: "H",
					options: [{ label: "A" }],
					multiSelect: false,
				},
			],
		});
		clearAll();
		expect(permissionsState.pendingPermissions).toHaveLength(0);
		expect(permissionsState.pendingQuestions).toHaveLength(0);
	});
});

describe("clearAllPermissions", () => {
	it("clears all pending items", () => {
		permissionAsked({
			sessionId: "ses-1",
			requestId: pid("r1"),
			toolName: "Write",
			toolInput: {},
		});
		questionAsked({
			sessionId: "s1",
			toolId: "t1",
			questions: [
				{
					question: "Q",
					header: "H",
					options: [{ label: "A" }],
					multiSelect: false,
				},
			],
		});
		clearAllPermissions();

		expect(permissionsState.pendingPermissions).toHaveLength(0);
		expect(permissionsState.pendingQuestions).toHaveLength(0);
	});
});

describe("getLocalPermissions", () => {
	it("returns only permissions matching the current session", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r2"),
			sessionId: "sess-2",
			toolName: "Bash",
			toolInput: {},
		});
		const local = getLocalPermissions("sess-1");
		expect(local).toHaveLength(1);
		const localPermission = local[0];
		assert.exists(localPermission, "expected local permission");
		expect(localPermission.requestId).toBe("r1");
	});

	it("returns empty array when currentSessionId is null", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		expect(getLocalPermissions(null)).toHaveLength(0);
	});

	it("returns empty array when no permissions match", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		expect(getLocalPermissions("sess-999")).toHaveLength(0);
	});
});

describe("getRemotePermissions", () => {
	it("returns only permissions NOT matching the current session", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r2"),
			sessionId: "sess-2",
			toolName: "Bash",
			toolInput: {},
		});
		const remote = getRemotePermissions("sess-1");
		expect(remote).toHaveLength(1);
		const remotePermission = remote[0];
		assert.exists(remotePermission, "expected remote permission");
		expect(remotePermission.requestId).toBe("r2");
	});

	it("returns all permissions when currentSessionId is null", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		expect(getRemotePermissions(null)).toHaveLength(1);
	});

	it("returns empty array when all permissions are local", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		expect(getRemotePermissions("sess-1")).toHaveLength(0);
	});
});

describe("session switch re-derives", () => {
	it("same permission list, different session → different local/remote split", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r2"),
			sessionId: "sess-2",
			toolName: "Bash",
			toolInput: {},
		});

		// Viewing sess-1: r1 is local, r2 is remote
		expect(getLocalPermissions("sess-1")).toHaveLength(1);
		expect(getRemotePermissions("sess-1")).toHaveLength(1);

		// Viewing sess-2: r2 is local, r1 is remote
		expect(getLocalPermissions("sess-2")).toHaveLength(1);
		expect(getRemotePermissions("sess-2")).toHaveLength(1);
		const localPermission = getLocalPermissions("sess-2")[0];
		const remotePermission = getRemotePermissions("sess-2")[0];
		assert.exists(localPermission, "expected local permission");
		assert.exists(remotePermission, "expected remote permission");
		expect(localPermission.requestId).toBe("r2");
		expect(remotePermission.requestId).toBe("r1");
	});
});

// Pending prompts stay with their sessions when this tab changes routes.
describe("pending prompts across a session switch", () => {
	it("keeps permissions and questions until their resolution events arrive", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		questionAsked({
			sessionId: "sess-1",
			toolId: "t1",
			questions: [
				{ question: "Q", header: "H", options: [], multiSelect: false },
			],
		});
		routerState.path = "/s/sess-2";
		openSessionForSetup("sess-2", "project-a");
		expect(
			permissionsState.pendingPermissions.map(
				(permission) => permission.requestId,
			),
		).toEqual(["r1"]);
		expect(
			permissionsState.pendingQuestions.map((question) => question.toolId),
		).toEqual(["t1"]);
	});
});

describe("getDescendantSessionIds", () => {
	it("returns empty set when no sessions exist", () => {
		expect(getDescendantSessionIds("parent")).toEqual(new Set());
	});

	it("returns direct child sessions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child-1",
				title: "Child 1",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
			{
				id: "child-2",
				title: "Child 2",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
			{ id: "unrelated", title: "Unrelated", status: "idle", updatedAt: 0 },
		]);
		const desc = getDescendantSessionIds("parent");
		expect(desc).toEqual(new Set(["child-1", "child-2"]));
	});

	it("returns multi-level descendants (grandchildren)", () => {
		seedSessionsWithFamily([
			{ id: "root", title: "Root", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "root",
				updatedAt: 0,
			},
			{
				id: "grandchild",
				title: "Grandchild",
				status: "idle",
				parentID: "child",
				updatedAt: 0,
			},
		]);
		const desc = getDescendantSessionIds("root");
		expect(desc).toEqual(new Set(["child", "grandchild"]));
	});

	it("does not include the parent itself", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
		]);
		const desc = getDescendantSessionIds("parent");
		expect(desc.has("parent")).toBe(false);
	});
});

describe("getLocalPermissions with subagent hierarchy", () => {
	it("includes permissions from direct child (subagent) sessions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "child",
			toolName: "Bash",
			toolInput: {},
		});

		const local = getLocalPermissions("parent");
		expect(local).toHaveLength(1);
		const localPermission = local[0];
		assert.exists(localPermission, "expected local permission");
		expect(localPermission.requestId).toBe("r1");
	});

	it("includes permissions from deeply nested subagent sessions", () => {
		seedSessionsWithFamily([
			{ id: "root", title: "Root", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "root",
				updatedAt: 0,
			},
			{
				id: "grandchild",
				title: "GC",
				status: "idle",
				parentID: "child",
				updatedAt: 0,
			},
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "grandchild",
			toolName: "Write",
			toolInput: {},
		});

		const local = getLocalPermissions("root");
		expect(local).toHaveLength(1);
		const localPermission = local[0];
		assert.exists(localPermission, "expected local permission");
		expect(localPermission.requestId).toBe("r1");
	});

	it("includes own permissions alongside descendant permissions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "parent",
			toolName: "Write",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r2"),
			sessionId: "child",
			toolName: "Bash",
			toolInput: {},
		});

		const local = getLocalPermissions("parent");
		expect(local).toHaveLength(2);
	});

	it("does not include permissions from unrelated sessions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
			{ id: "other", title: "Other", status: "idle", updatedAt: 0 },
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "other",
			toolName: "Write",
			toolInput: {},
		});

		const local = getLocalPermissions("parent");
		expect(local).toHaveLength(0);
	});
});

// Unknown session (sessionId="") permissions
// When the SSE event lacks sessionID, the server stores sessionId: "".
// These permissions need human attention and MUST be visible inline regardless
// of which session the user is viewing.

describe("getLocalPermissions with unknown session (sessionId='')", () => {
	it("includes permissions with empty sessionId in the current session", () => {
		permissionAsked({
			requestId: pid("r-unknown"),
			sessionId: "",
			toolName: "Bash",
			toolInput: { command: "rm -rf /" },
		});

		const local = getLocalPermissions("sess-1");
		expect(local).toHaveLength(1);
		const localPermission = local[0];
		assert.exists(localPermission, "expected local permission");
		expect(localPermission.requestId).toBe("r-unknown");
	});

	it("includes unknown-session permissions alongside session-matched ones", () => {
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "sess-1",
			toolName: "Write",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r-unknown"),
			sessionId: "",
			toolName: "Bash",
			toolInput: {},
		});

		const local = getLocalPermissions("sess-1");
		expect(local).toHaveLength(2);
	});
});

describe("getRemotePermissions with unknown session (sessionId='')", () => {
	it("excludes permissions with empty sessionId (they show as local)", () => {
		permissionAsked({
			requestId: pid("r-unknown"),
			sessionId: "",
			toolName: "Bash",
			toolInput: {},
		});

		const remote = getRemotePermissions("sess-1");
		expect(remote).toHaveLength(0);
	});

	it("keeps other-session permissions in remote while excluding empty-session ones", () => {
		permissionAsked({
			requestId: pid("r-unknown"),
			sessionId: "",
			toolName: "Bash",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r-other"),
			sessionId: "sess-2",
			toolName: "Write",
			toolInput: {},
		});

		const remote = getRemotePermissions("sess-1");
		expect(remote).toHaveLength(1);
		const remotePermission = remote[0];
		assert.exists(remotePermission, "expected remote permission");
		expect(remotePermission.requestId).toBe("r-other");
	});
});

describe("getRemotePermissions with subagent hierarchy", () => {
	it("excludes permissions from child (subagent) sessions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "child",
			toolName: "Bash",
			toolInput: {},
		});

		const remote = getRemotePermissions("parent");
		expect(remote).toHaveLength(0);
	});

	it("includes permissions from unrelated sessions", () => {
		seedSessionsWithFamily([
			{ id: "parent", title: "Parent", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "parent",
				updatedAt: 0,
			},
			{ id: "other", title: "Other", status: "idle", updatedAt: 0 },
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "other",
			toolName: "Write",
			toolInput: {},
		});

		const remote = getRemotePermissions("parent");
		expect(remote).toHaveLength(1);
		const remotePermission = remote[0];
		assert.exists(remotePermission, "expected remote permission");
		expect(remotePermission.requestId).toBe("r1");
	});

	it("excludes deeply nested descendant permissions from remote", () => {
		seedSessionsWithFamily([
			{ id: "root", title: "Root", status: "idle", updatedAt: 0 },
			{
				id: "child",
				title: "Child",
				status: "idle",
				parentID: "root",
				updatedAt: 0,
			},
			{
				id: "grandchild",
				title: "GC",
				status: "idle",
				parentID: "child",
				updatedAt: 0,
			},
		]);
		permissionAsked({
			requestId: pid("r1"),
			sessionId: "grandchild",
			toolName: "Bash",
			toolInput: {},
		});
		permissionAsked({
			requestId: pid("r2"),
			sessionId: "other-root",
			toolName: "Write",
			toolInput: {},
		});

		const remote = getRemotePermissions("root");
		expect(remote).toHaveLength(1);
		const remotePermission = remote[0];
		assert.exists(remotePermission, "expected remote permission");
		expect(remotePermission.requestId).toBe("r2");
	});
});
