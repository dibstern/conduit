import { Schema } from "effect";
import { RpcSchema } from "effect/rpc";
import { describe, expect, it } from "vitest";
import * as Contracts from "../../../src/lib/contracts/ws-rpc.js";
import * as Frontend from "../../../src/lib/frontend/transport/ws-rpc.js";

describe("subscription RPC contracts", () => {
	it("exposes a resumable detail stream requiring a session and yielding detail envelopes", () => {
		const member = Contracts.SubscribeSessionDetail;
		expect(member).toBeDefined();
		expect(Contracts.WsRpcGroup.requests.get("SubscribeSessionDetail")).toBe(
			member,
		);
		expect(Frontend.SubscribeSessionDetail).toBe(member);
		const decodePayload = Schema.decodeUnknownSync(member.payloadSchema);
		for (const payload of [
			{ sessionId: "session-1" },
			{
				sessionId: "session-1",
				resumeFromSequence: 42,
			},
		]) {
			expect(decodePayload(payload)).toEqual(payload);
		}
		for (const payload of [
			{},
			{ sessionId: "" },
			{
				sessionId: "session-1",
				resumeFromSequence: "42",
			},
		]) {
			expect(() => decodePayload(payload)).toThrow();
		}
		expect(RpcSchema.isStreamSchema(member.successSchema)).toBe(true);
		expect(member.successSchema.error).toBe(Contracts.WsRpcError);
		const decode = Schema.decodeUnknownSync(member.successSchema.success);
		const message = {
			_tag: "message",
			message: { id: "message-1", role: "assistant" },
		};
		const part = {
			_tag: "part",
			messageId: "message-1",
			sortOrder: 0,
			part: { id: "part-1", type: "text", text: "Hello" },
		};
		for (const envelope of [
			{ _tag: "snapshot", rows: [message, part], sequence: 43 },
			{ _tag: "synchronized" },
			{ _tag: "upsert", item: message, sequence: 44 },
			{ _tag: "upsert", item: part, sequence: 45 },
			{ _tag: "remove", id: '["message-1","part-1"]', sequence: 46 },
			{ _tag: "remove", id: "message-1", sequence: 47 },
		]) {
			expect(decode(envelope)).toEqual(envelope);
		}
		for (const invalid of [
			message,
			{ _tag: "upsert", item: [message], sequence: 44 },
			{ _tag: "upsert", item: message },
			{ _tag: "snapshot", rows: [{ _tag: "part", part: {} }], sequence: 43 },
			{ _tag: "upsert", item: { ...part, sortOrder: 0.5 }, sequence: 45 },
		]) {
			expect(() => decode(invalid)).toThrow();
		}
	});

	it("streams one root's Task Runs, scoped by a session argument", () => {
		const member = Contracts.WsRpcGroup.requests.get("SubscribeRootTasks");
		expect(member).toBe(Contracts.SubscribeRootTasks);
		const decodePayload = Schema.decodeUnknownSync(
			Contracts.SubscribeRootTasks.payloadSchema,
		);
		expect(
			decodePayload({ sessionId: "session-1", resumeFromSequence: 7 }),
		).toEqual({ sessionId: "session-1", resumeFromSequence: 7 });
		expect(() => decodePayload({})).toThrow();
		expect(
			RpcSchema.isStreamSchema(Contracts.SubscribeRootTasks.successSchema),
		).toBe(true);
	});

	it("exposes a session-scoped todo stream through the frontend", () => {
		const member = Contracts.SubscribeSessionTodos;
		expect(Contracts.WsRpcGroup.requests.get("SubscribeSessionTodos")).toBe(
			member,
		);
		expect(Frontend.SubscribeSessionTodos).toBe(member);
		const decodePayload = Schema.decodeUnknownSync(member.payloadSchema);
		const payload = { sessionId: "session-1" };
		expect(decodePayload(payload)).toEqual(payload);
		// Scope is an argument, never ambient: no session, no subscription.
		expect(() => decodePayload({})).toThrow();
		expect(RpcSchema.isStreamSchema(member.successSchema)).toBe(true);
		const decode = Schema.decodeUnknownSync(member.successSchema.success);
		const item = {
			sessionId: "session-1",
			items: [{ id: "t1", subject: "Plan", status: "pending" }],
		};
		expect(decode({ _tag: "upsert", item, sequence: 3 })).toEqual({
			_tag: "upsert",
			item,
			sequence: 3,
		});
		expect(() =>
			decode({
				_tag: "upsert",
				item: { ...item, items: [{ id: "t1", subject: "x", status: "nope" }] },
				sequence: 3,
			}),
		).toThrow();
	});

	it("exposes a project-scoped PTY stream through the frontend", () => {
		const member = Contracts.SubscribePtys;
		expect(Contracts.WsRpcGroup.requests.get("SubscribePtys")).toBe(member);
		expect(Frontend.SubscribePtys).toBe(member);
		const decodePayload = Schema.decodeUnknownSync(member.payloadSchema);
		expect(decodePayload({ projectSlug: "project" })).toEqual({
			projectSlug: "project",
		});
		// Scope is an argument, never ambient: no project, no subscription.
		expect(() => decodePayload({})).toThrow();
		expect(RpcSchema.isStreamSchema(member.successSchema)).toBe(true);
		const decode = Schema.decodeUnknownSync(member.successSchema.success);
		expect(decode({ _tag: "output", ptyId: "pty-1", data: "x" })).toEqual({
			_tag: "output",
			ptyId: "pty-1",
			data: "x",
		});
		expect(() => decode({ _tag: "output", ptyId: "pty-1" })).toThrow();
	});

	it("exposes a resumable shell stream of session envelopes through the frontend", () => {
		const member = Contracts.SubscribeShell;
		expect(member).toBeDefined();
		expect(Contracts.WsRpcGroup.requests.get("SubscribeShell")).toBe(member);
		expect(Frontend.SubscribeShell).toBe(member);
		const decodePayload = Schema.decodeUnknownSync(member.payloadSchema);
		for (const payload of [{}, { resumeFromSequence: 42 }]) {
			expect(decodePayload(payload)).toEqual(payload);
		}
		expect(() => decodePayload({ resumeFromSequence: "42" })).toThrow();
		expect(RpcSchema.isStreamSchema(member.successSchema)).toBe(true);
		expect(member.successSchema.error).toBe(Contracts.WsRpcError);
		const decode = Schema.decodeUnknownSync(member.successSchema.success);
		const session = {
			id: "session-1",
			accountId: null,
			title: "Session",
			status: "idle",
			projectSlug: "project",
		};
		for (const envelope of [
			{ _tag: "snapshot", rows: [session], sequence: 42 },
			{ _tag: "synchronized" },
			{ _tag: "upsert", item: session, sequence: 43 },
			{ _tag: "remove", id: "session-1", sequence: 44 },
		]) {
			expect(decode(envelope)).toEqual(envelope);
		}
		expect(() => decode(session)).toThrow();
		expect(() => decode({ _tag: "upsert", item: session })).toThrow();
		expect(() =>
			decode({ _tag: "snapshot", rows: [{ id: "session-1" }], sequence: 42 }),
		).toThrow();
	});
	it("exposes a project-scoped settings stream through the frontend", () => {
		const member = Contracts.SubscribeProjectSettings;
		expect(Contracts.WsRpcGroup.requests.get("SubscribeProjectSettings")).toBe(
			member,
		);
		expect(Frontend.SubscribeProjectSettings).toBe(member);
		const decodePayload = Schema.decodeUnknownSync(member.payloadSchema);
		expect(decodePayload({ projectSlug: "project" })).toEqual({
			projectSlug: "project",
		});
		// Scope is an argument, never ambient: no project, no subscription.
		expect(() => decodePayload({})).toThrow();
		expect(() => decodePayload({ projectSlug: "" })).toThrow();
		expect(RpcSchema.isStreamSchema(member.successSchema)).toBe(true);
		expect(member.successSchema.error).toBe(Contracts.WsRpcError);
		const decode = Schema.decodeUnknownSync(member.successSchema.success);
		const visibility = {
			_tag: "visibility",
			hiddenModels: ["anthropic/claude-haiku"],
			hiddenAgents: [],
		};
		expect(decode({ _tag: "upsert", item: visibility, sequence: 2 })).toEqual({
			_tag: "upsert",
			item: visibility,
			sequence: 2,
		});
		for (const mode of ["local", "worktree"]) {
			const item = { _tag: "defaultSessionMode", mode };
			expect(decode({ _tag: "upsert", item, sequence: 3 })).toEqual({
				_tag: "upsert",
				item,
				sequence: 3,
			});
		}
		expect(() =>
			decode({
				_tag: "upsert",
				item: { _tag: "defaultSessionMode", mode: "sometimes" },
				sequence: 3,
			}),
		).toThrow();
		expect(() =>
			decode({
				_tag: "upsert",
				item: { _tag: "defaultPermissionMode", mode: "sometimes" },
				sequence: 2,
			}),
		).toThrow();
	});
});
