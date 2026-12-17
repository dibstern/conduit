// Verifies that the daemon recovers an OpenCode project's pending permissions
// on stream connect: OpenCode Instances lists them from the OpenCode API and
// re-emits them as ordinary permission.asked events, whose pending_approvals
// rows browsers see through the approvals subscription (ni8.9). Uses a
// mock OpenCode server — no real OpenCode required.

import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";

// Returns one pending permission from GET /permission.

interface MockOpenCode {
	server: Server;
	port: number;
	/** POST paths OpenCode received, in order. */
	posts: string[];
	close(): Promise<void>;
}

async function createMockOpenCode(): Promise<MockOpenCode> {
	const sseClients = new Set<ServerResponse>();
	const posts: string[] = [];

	function handler(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "POST") posts.push(url.pathname);

		// SSE event stream
		if (url.pathname === "/global/event") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			});
			res.write(": heartbeat\n\n");
			// Real OpenCode's first SSE frame is always server.connected; conduit
			// treats the first yielded event as its connect signal.
			res.write(
				`data: ${JSON.stringify({ payload: { id: "evt_connected", type: "server.connected", properties: {} } })}\n\n`,
			);
			sseClients.add(res);
			req.on("close", () => sseClients.delete(res));
			return;
		}

		res.setHeader("Content-Type", "application/json");

		if (url.pathname === "/global/health" && req.method === "GET") {
			res.end(JSON.stringify({ healthy: true, version: "1.0.0" }));
			return;
		}

		// Project paths
		if (url.pathname === "/path") {
			res.end(
				JSON.stringify({
					state: "/test/state",
					config: "/test/config",
					worktree: "/test",
					directory: "/test",
				}),
			);
			return;
		}

		// Session list
		if (url.pathname === "/session" && req.method === "GET") {
			res.end(
				JSON.stringify([
					{
						id: "sess-1",
						projectID: "project-1",
						directory: "/test",
						title: "Session 1",
						version: "1.0.0",
						time: { created: 1, updated: 1 },
						modelID: "gpt-4",
						providerID: "openai",
					},
				]),
			);
			return;
		}

		// Session status
		if (url.pathname === "/session/status") {
			res.end(JSON.stringify({ "sess-1": { type: "idle" } }));
			return;
		}

		// Get specific session
		if (url.pathname.match(/^\/session\/[\w-]+$/) && req.method === "GET") {
			res.end(
				JSON.stringify({
					id: "sess-1",
					projectID: "project-1",
					directory: "/test",
					title: "Session 1",
					version: "1.0.0",
					time: { created: 1, updated: 1 },
					modelID: "gpt-4",
					providerID: "openai",
				}),
			);
			return;
		}

		// Get messages
		if (
			url.pathname.match(/^\/session\/[\w-]+\/message$/) &&
			req.method === "GET"
		) {
			res.end(JSON.stringify([]));
			return;
		}

		// Agents
		if (url.pathname === "/agent") {
			res.end(
				JSON.stringify([
					{
						name: "coder",
						description: "Main",
						mode: "primary",
						builtIn: true,
						permission: { edit: "ask", bash: {} },
						tools: {},
						options: {},
					},
				]),
			);
			return;
		}

		// Providers
		if (url.pathname === "/provider") {
			res.end(JSON.stringify({ all: [], default: {}, connected: [] }));
			return;
		}

		// Pending questions — empty
		if (url.pathname === "/question" && req.method === "GET") {
			res.end(JSON.stringify([]));
			return;
		}

		// Pending permissions — returns one permission to rehydrate
		if (url.pathname === "/permission" && req.method === "GET") {
			res.end(
				JSON.stringify([
					{
						id: "perm-rehydrate-1",
						permission: "Bash",
						sessionID: "sess-1",
						patterns: ["rm -rf /"],
						metadata: { command: "rm -rf /" },
						always: [],
					},
				]),
			);
			return;
		}

		// A permission reply, on the session-scoped route
		if (req.method === "POST" && url.pathname.includes("/permissions/")) {
			res.end("true");
			return;
		}

		// Fallback
		res.statusCode = 200;
		res.end("{}");
	}

	const server = createServer(handler);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;

	return {
		server,
		port,
		posts,
		async close() {
			for (const client of sseClients) {
				client.end();
			}
			sseClients.clear();
			await new Promise<void>((r) => server.close(() => r()));
		},
	};
}

const pendingRows = Effect.flatMap(
	SqlClient.SqlClient,
	(sql) => sql<{
		id: string;
		session_id: string;
		tool_name: string | null;
		status: string;
		provider_process_id: string | null;
		provider_request_id: string | null;
	}>`SELECT id, session_id, tool_name, status, provider_process_id, provider_request_id
		FROM pending_approvals WHERE type = 'permission'`,
);

describe("Permission rehydration on the daemon", () => {
	let mock: MockOpenCode;
	let project: DaemonProject;

	beforeAll(async () => {
		mock = await createMockOpenCode();
		// The mock OpenCode is the daemon's default instance; the harness opens
		// its event stream at start.
		project = await createDaemonProject("chat-simple", {
			opencodeUrl: `http://127.0.0.1:${mock.port}`,
			slug: "test-perm-rehydrate",
		});
		await vi.waitFor(async () => {
			expect(await project.run(pendingRows)).toHaveLength(1);
		});
	}, 15_000);

	afterAll(async () => {
		try {
			if (project) await project.stop();
		} finally {
			if (mock) await mock.close();
		}
	}, 10_000);

	it("rehydrates pending permissions from OpenCode API into pending_approvals on SSE connect", async () => {
		const rows = await project.run(pendingRows);
		expect(rows).toEqual([
			{
				id: expect.any(String),
				session_id: "sess-1",
				tool_name: "Bash",
				status: "pending",
				provider_process_id: expect.any(String),
				provider_request_id: "perm-rehydrate-1",
			},
		]);
		expect(rows[0]?.id).not.toBe("perm-rehydrate-1");
	});

	// No process waits on an OpenCode permission: its row alone makes it answerable.
	it("answers the rehydrated permission from its row once, and refuses a second answer", async () => {
		const [row] = await project.run(pendingRows);
		if (!row) throw new Error("Missing rehydrated permission");
		const browser = await project.connectWsClient();
		await browser.respondPermission(row.id, "allow");
		// The answer RPC returns once the reply is sent and the row resolved.
		expect((await project.run(pendingRows))[0]?.status).toBe("resolved");
		const replies = () =>
			mock.posts.filter((path) => path.includes("perm-rehydrate-1"));
		expect(replies()).toHaveLength(1);
		await expect(browser.respondPermission(row.id, "deny")).rejects.toThrow();
		expect(replies()).toHaveLength(1);
	});
});
