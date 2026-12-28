#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const configDir = process.env.CONDUIT_CONFIG_DIR;
if (!configDir || process.env.HOME !== join(configDir, "..", "home")) {
	throw new Error("Fake OpenCode requires the isolated process harness");
}
// While this file exists every start fails, as a broken OpenCode install would.
if (existsSync(join(configDir, "fake-opencode-fail-start"))) process.exit(1);
const args = process.argv.slice(2);
const portArg = args.find((arg) => arg.startsWith("--port="));
const port = Number(portArg?.split("=")[1] ?? args[args.indexOf("--port") + 1]);
const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode";
const password = process.env.OPENCODE_SERVER_PASSWORD;
writeFileSync(
	join(configDir, "fake-opencode-worktree-env.json"),
	JSON.stringify({
		OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
		CONDUIT_DAEMON_SOCKET: process.env.CONDUIT_DAEMON_SOCKET,
		CONDUIT_OPENCODE_INSTANCE_ID: process.env.CONDUIT_OPENCODE_INSTANCE_ID,
		CONDUIT_PAGE_TOOLS: process.env.CONDUIT_PAGE_TOOLS,
		CONDUIT_BROWSER_TOOLS: process.env.CONDUIT_BROWSER_TOOLS,
	}),
);
const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
const groupPid = Number(process.env.CONDUIT_OPENCODE_GROUP_PID ?? process.pid);
let healthy = true;
if (process.env.CONDUIT_TEST_OPENCODE_PAUSE_SUPERVISOR === "true") {
	healthy = false;
	setTimeout(() => {
		if (process.ppid !== groupPid) throw new Error("Supervisor must be parent");
		process.kill(process.ppid, "SIGSTOP");
	}, 200);
}
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
	stdio: "ignore",
});
appendFileSync(
	join(configDir, "fake-opencode-pids.jsonl"),
	`${JSON.stringify({ pid: process.pid, childPid: child.pid, groupPid })}\n`,
);
const streams = new Map();
let streamId = 0;
let silenceReconnect = false;
// While set, /session/status samples at arrival but answers only on release.
let statusHold;
// Multiple instances in one harness can opt into separate provider stores.
const statePrefix = process.env.CONDUIT_TEST_OPENCODE_STATE_PREFIX;
const stateStem = statePrefix
	? `fake-opencode-${statePrefix}`
	: "fake-opencode";
const sessionsFile = join(configDir, `${stateStem}-sessions.json`);
const sessions = () =>
	existsSync(sessionsFile)
		? JSON.parse(readFileSync(sessionsFile, "utf8"))
		: [];
// Per-directory status and pending prompts, kept in a file so they survive a
// managed restart like sessions do. Idle sessions are absent, as in OpenCode.
const stateFile = join(configDir, `${stateStem}-state.json`);
const readState = () =>
	existsSync(stateFile)
		? JSON.parse(readFileSync(stateFile, "utf8"))
		: { statuses: {}, permissions: {}, questions: {}, drops: [] };
const updateState = (update) => {
	const state = readState();
	update(state);
	writeFileSync(stateFile, JSON.stringify(state));
};
// OpenCode keeps session status in memory: a new process has no busy session.
if (existsSync(stateFile))
	updateState((state) => {
		state.statuses = {};
	});
const canonical = (directory) => {
	try {
		return realpathSync(directory);
	} catch {
		return directory;
	}
};
// A drop rule matches on event type and, for session.status, the status type.
const dropped = (payload) =>
	readState().drops.some(
		(rule) =>
			rule.type === payload.type &&
			(rule.status === undefined ||
				rule.status === payload.properties?.status?.type),
	);
const emit = (envelope) => {
	if (envelope?.payload && dropped(envelope.payload)) {
		appendFileSync(
			join(configDir, "fake-opencode-dropped-events.jsonl"),
			`${JSON.stringify({ pid: process.pid, at: Date.now(), ...envelope })}\n`,
		);
		return;
	}
	for (const [client, stream] of streams) {
		if (stream.path === "/global/event")
			client.write(`data: ${JSON.stringify(envelope)}\n\n`);
		else if (stream.directory === envelope.directory)
			client.write(`data: ${JSON.stringify(envelope.payload)}\n\n`);
	}
};
// Removes an answered prompt from whichever directory asked it; returns that
// directory.
const answerPrompt = (kind, requestID) => {
	let owner;
	updateState((state) => {
		for (const [directory, items] of Object.entries(state[kind])) {
			if (!items.some(({ id }) => id === requestID)) continue;
			owner = directory;
			state[kind][directory] = items.filter(({ id }) => id !== requestID);
		}
	});
	return owner;
};
const emitTyped = (directory, type, properties) =>
	emit({
		directory,
		payload: { id: `evt_${randomUUID()}`, type, properties },
	});
const streamLog = (action, stream) =>
	appendFileSync(
		join(configDir, "fake-opencode-stream-connections.jsonl"),
		`${JSON.stringify({ pid: process.pid, at: Date.now(), action, ...stream })}\n`,
	);
const server = createServer(async (request, response) => {
	// Log the request only once its body is in, so a request a test sees in
	// fake-opencode-requests.jsonl always has its body recorded (lnm8.26).
	let body = "";
	for await (const chunk of request) body += chunk;
	const path = new URL(request.url, "http://127.0.0.1").pathname;
	// Read before the body is logged: a test that sees the prompt's body may lift the hold
	// at once, and the prompt must still be held (82tn.61).
	const holdTurn = existsSync(join(configDir, "fake-opencode-hold-turn"));
	if (body)
		appendFileSync(
			join(configDir, "fake-opencode-request-bodies.jsonl"),
			`${JSON.stringify({ pid: process.pid, statePrefix, method: request.method, path, body })}\n`,
		);
	appendFileSync(
		join(configDir, "fake-opencode-requests.jsonl"),
		`${JSON.stringify({ pid: process.pid, at: Date.now(), method: request.method, url: request.url, directory: request.headers["x-opencode-directory"] })}\n`,
	);
	if (password && request.headers.authorization !== authorization) {
		response.writeHead(401).end();
		return;
	}
	response.setHeader("Content-Type", "application/json");
	const url = new URL(request.url, "http://127.0.0.1");
	let directory =
		url.searchParams.get("directory") ??
		request.headers["x-opencode-directory"];
	if (directory) {
		try {
			directory = realpathSync(decodeURIComponent(directory));
		} catch {
			/* Test directory may already be removed. */
		}
	}
	// OpenCode resolves an existing session's stored directory before query cwd.
	const sessionID = /^\/session\/([^/]+)/.exec(path)?.[1];
	const stored = sessionID && sessions().find(({ id }) => id === sessionID);
	if (stored?.directory) directory = stored.directory;
	if (path === "/test/emit-event" && request.method === "POST") {
		emit(JSON.parse(body));
		response.end("{}");
		return;
	}
	if (path === "/test/set-status" && request.method === "POST") {
		const input = JSON.parse(body);
		const target = canonical(input.directory);
		updateState((state) => {
			const statuses = (state.statuses[target] ??= {});
			if (input.status.type === "idle") delete statuses[input.sessionID];
			else statuses[input.sessionID] = input.status;
		});
		emitTyped(target, "session.status", {
			sessionID: input.sessionID,
			status: input.status,
		});
		response.end("{}");
		return;
	}
	if (
		(path === "/test/add-permission" || path === "/test/add-question") &&
		request.method === "POST"
	) {
		const input = JSON.parse(body);
		const target = canonical(input.directory);
		const kind = path === "/test/add-permission" ? "permissions" : "questions";
		updateState((state) => {
			state[kind][target] = [...(state[kind][target] ?? []), input.item];
		});
		emitTyped(
			target,
			kind === "permissions" ? "permission.asked" : "question.asked",
			input.item,
		);
		response.end("{}");
		return;
	}
	if (path === "/test/hold-status" && request.method === "POST") {
		let release;
		const released = new Promise((done) => {
			release = done;
		});
		statusHold = { released, release };
		response.end("{}");
		return;
	}
	if (path === "/test/release-status" && request.method === "POST") {
		statusHold?.release();
		statusHold = undefined;
		response.end("{}");
		return;
	}
	if (path === "/test/drop-events" && request.method === "POST") {
		const input = JSON.parse(body);
		updateState((state) => {
			state.drops = input.rules;
		});
		response.end("{}");
		return;
	}
	if (path === "/test/fail-create" && request.method === "POST") {
		const input = JSON.parse(body);
		updateState((state) => {
			state.failedCreates = [...(state.failedCreates ?? []), input.sessionID];
		});
		response.end("{}");
		return;
	}
	if (path === "/test/fail-delete" && request.method === "POST") {
		const input = JSON.parse(body);
		updateState((state) => {
			state.failedDeletes = [...(state.failedDeletes ?? []), input.sessionID];
		});
		response.end("{}");
		return;
	}
	if (path === "/test/close-streams" && request.method === "POST") {
		silenceReconnect = JSON.parse(body).silenceReconnect === true;
		for (const client of streams.keys()) client.end();
		response.end("{}");
		return;
	}
	if (request.url === "/test/fail-health" && request.method === "POST") {
		healthy = false;
		response.end("{}");
		return;
	}
	if (request.url === "/test/close-listener" && request.method === "POST") {
		response.end("{}", () => {
			server.close();
			server.closeAllConnections();
		});
		return;
	}
	if (
		path === "/session" ||
		(path === "/api/session" && request.method === "POST")
	) {
		if (request.method === "POST") {
			const input = JSON.parse(body || "{}");
			if ((readState().failedCreates ?? []).includes(input.id)) {
				updateState((state) => {
					state.failedCreates = state.failedCreates.filter(
						(id) => id !== input.id,
					);
				});
				response
					.writeHead(500)
					.end(JSON.stringify({ message: "Create failed" }));
				return;
			}
			// v2 creates a reserved id once; a repeat answers the existing session.
			const existing = sessions().find(({ id }) => id === input.id);
			if (existing) {
				response.end(JSON.stringify(existing));
				return;
			}
			const session = {
				id: input.id ?? `ses_${randomUUID()}`,
				slug: "fake-session",
				version: "1.18.34",
				projectID: "global",
				directory: input.location?.directory
					? canonical(input.location.directory)
					: directory,
				title: input.title ?? "Fake session",
				...(input.parentID ? { parentID: input.parentID } : {}),
				time: { created: Date.now(), updated: Date.now() },
			};
			writeFileSync(sessionsFile, JSON.stringify([...sessions(), session]));
			response.end(JSON.stringify(session));
			emitTyped(session.directory, "session.created", { info: session });
		} else {
			response.end(
				JSON.stringify(
					sessions().filter(
						(session) => !directory || session.directory === directory,
					),
				),
			);
		}
	} else if (
		/^\/session\/[^/]+\/fork$/.test(path) &&
		request.method === "POST"
	) {
		const parent = sessions().find(({ id }) => id === path.split("/")[2]);
		if (!parent) {
			response.writeHead(404).end("{}");
			return;
		}
		const session = {
			...parent,
			id: `ses_${randomUUID()}`,
			parentID: parent.id,
			time: { created: Date.now(), updated: Date.now() },
		};
		writeFileSync(sessionsFile, JSON.stringify([...sessions(), session]));
		response.end(JSON.stringify(session));
		emitTyped(directory, "session.created", { info: session });
	} else if (
		path === "/experimental/control-plane/move-session" &&
		request.method === "POST"
	) {
		const input = JSON.parse(body || "{}");
		const previous = sessions().find(({ id }) => id === input.sessionID);
		if (!previous) {
			response.writeHead(404).end("{}");
			return;
		}
		if (
			input.moveChanges !== false ||
			typeof input.destination?.directory !== "string"
		) {
			response.writeHead(400).end("{}");
			return;
		}
		const moved = {
			...previous,
			directory: canonical(input.destination.directory),
			time: { ...previous.time, updated: Date.now() },
		};
		writeFileSync(
			sessionsFile,
			JSON.stringify(
				sessions().map((session) =>
					session.id === moved.id ? moved : session,
				),
			),
		);
		response.writeHead(204).end();
	} else if (request.url === "/global/health") {
		if (!healthy || existsSync(join(configDir, `${stateStem}-hold-health`))) {
			response.writeHead(503).end("{}");
			return;
		}
		response.end(
			JSON.stringify({
				healthy: true,
				version: "fake-85kb.12",
				pid: process.pid,
				childPid: child.pid,
				groupPid,
			}),
		);
	} else if (path === "/global/event" || path === "/event") {
		if (existsSync(join(configDir, "fake-opencode-reject-events"))) {
			response.writeHead(503).end("{}");
			return;
		}
		const stream = {
			connectionId: ++streamId,
			path,
			...(directory ? { directory } : {}),
		};
		streams.set(response, stream);
		streamLog("open", stream);
		response.setHeader("Content-Type", "text/event-stream");
		response.flushHeaders();
		const write = (type) => {
			if (silenceReconnect) return;
			const payload = { id: `evt_${randomUUID()}`, type, properties: {} };
			response.write(
				`data: ${JSON.stringify(path === "/global/event" ? { payload } : payload)}\n\n`,
			);
		};
		write("server.connected");
		const heartbeat = setInterval(() => write("server.heartbeat"), 10_000);
		response.on("close", () => {
			clearInterval(heartbeat);
			streams.delete(response);
			streamLog("close", stream);
		});
	} else if (path === "/session/status") {
		const failure = join(configDir, "fake-opencode-status-failure");
		if (existsSync(failure)) {
			response
				.writeHead(Number(readFileSync(failure, "utf8")))
				.end('{"message":"Injected status failure"}');
			return;
		}
		const statuses = JSON.stringify(
			(directory && readState().statuses[directory]) || {},
		);
		if (statusHold) {
			appendFileSync(
				join(configDir, "fake-opencode-held-status.jsonl"),
				`${JSON.stringify({ pid: process.pid, at: Date.now(), directory, statuses })}\n`,
			);
			await statusHold.released;
		}
		response.end(statuses);
	} else if (
		(path === "/permission" || path === "/question") &&
		request.method === "GET"
	) {
		// OpenCode 1.18.34 scopes pending prompts by directory; none without one.
		const kind = path === "/permission" ? "permissions" : "questions";
		response.end(
			JSON.stringify((directory && readState()[kind][directory]) || []),
		);
	} else if (
		/^\/session\/[^/]+\/prompt_async$/.test(path) &&
		request.method === "POST"
	) {
		// The turn finishes at once: busy, then idle.
		const sessionID = path.split("/")[2];
		// A lost prompt: the client's request dies unanswered while OpenCode keeps
		// the prompt and runs it late (lane-live/opencode-dropped.json).
		if (existsSync(join(configDir, "fake-opencode-drop-prompt"))) {
			const { messageID } = JSON.parse(body || "{}");
			updateState((state) => {
				(state.lostPrompts ??= {})[messageID] = { sessionID, directory };
			});
			request.socket.destroy();
			return;
		}
		// A test holds the prompt received and not yet answered (82tn.32.51).
		while (existsSync(join(configDir, "fake-opencode-hold-prompt")))
			// test-waits-allow real-wait: the hold is a file the test removes; it has no event.
			await new Promise((resolve) => setTimeout(resolve, 50));
		response.writeHead(204).end();
		// Crash tests control the remaining stream and idle through /test routes.
		if (holdTurn) {
			updateState((state) => {
				(state.statuses[directory] ??= {})[sessionID] = { type: "busy" };
			});
			emitTyped(directory, "session.status", {
				sessionID,
				status: { type: "busy" },
			});
			return;
		}
		const prompt = JSON.parse(body || "{}");
		emitTyped(directory, "message.updated", {
			info: {
				id: prompt.messageID ?? prompt.messageId,
				sessionID,
				role: "user",
				time: { created: Date.now() },
			},
		});
		for (const type of ["busy", "idle"])
			emitTyped(directory, "session.status", { sessionID, status: { type } });
	} else if (
		/^\/session\/[^/]+\/permissions\/[^/]+$/.test(path) &&
		request.method === "POST"
	) {
		const requestID = path.split("/")[4];
		// A test holds the reply in flight, received and not yet answered (82tn.32.14).
		while (existsSync(join(configDir, "fake-opencode-hold-reply")))
			// test-waits-allow real-wait: the hold is a file the test removes; it has no event.
			await new Promise((resolve) => setTimeout(resolve, 50));
		const owner = answerPrompt("permissions", requestID);
		if (owner)
			emitTyped(owner, "permission.replied", {
				sessionID: path.split("/")[2],
				requestID,
				reply: JSON.parse(body || "{}").response,
			});
		response.end("true");
	} else if (
		/^\/question\/[^/]+\/(reply|reject)$/.test(path) &&
		request.method === "POST"
	) {
		const [, , requestID, action] = path.split("/");
		// A root question route uses its requested directory, or process cwd.
		const owner = directory ?? canonical(process.cwd());
		const pending = (readState().questions[owner] ?? []).find(
			({ id }) => id === requestID,
		);
		if (!pending) {
			response.writeHead(404).end("{}");
			return;
		}
		updateState((state) => {
			state.questions[owner] = state.questions[owner].filter(
				({ id }) => id !== requestID,
			);
		});
		emitTyped(
			owner,
			action === "reply" ? "question.replied" : "question.rejected",
			{ sessionID: pending.sessionID, requestID },
		);
		response.end("true");
	} else if (
		/^\/session\/[^/]+\/abort$/.test(path) &&
		request.method === "POST"
	) {
		response.end("true");
	} else if (
		/^\/session\/[^/]+\/message\/[^/]+$/.test(path) &&
		request.method === "GET"
	) {
		// One message by id; OpenCode answers 404 when it has none, and also when
		// the session is missing.
		const [, , sessionID, , messageID] = path.split("/");
		const historyFile = join(configDir, "fake-opencode-history.json");
		const history = existsSync(historyFile)
			? JSON.parse(readFileSync(historyFile, "utf8"))
			: {};
		const found = (history[sessionID] ?? []).find(
			({ info }) => info?.id === messageID,
		);
		if (found) {
			response.end(JSON.stringify(found));
			return;
		}
		response.writeHead(404).end(
			JSON.stringify({
				name: "NotFoundError",
				data: { message: `Message not found: ${messageID}` },
			}),
		);
		// The live order: a read finds the lost prompt absent, then its work
		// begins (user message, then busy) and runs until the test sets idle.
		const lost = readState().lostPrompts?.[messageID];
		if (!lost || lost.sessionID !== sessionID) return;
		const message = {
			info: {
				id: messageID,
				sessionID,
				role: "user",
				time: { created: Date.now() },
			},
			parts: [],
		};
		writeFileSync(
			historyFile,
			JSON.stringify({
				...history,
				[sessionID]: [...(history[sessionID] ?? []), message],
			}),
		);
		updateState((state) => {
			delete state.lostPrompts[messageID];
			(state.statuses[lost.directory] ??= {})[sessionID] = { type: "busy" };
		});
		emitTyped(lost.directory, "message.updated", { info: message.info });
		emitTyped(lost.directory, "session.status", {
			sessionID,
			status: { type: "busy" },
		});
	} else if (/^\/session\/[^/]+\/message$/.test(path)) {
		const sessionID = path.split("/")[2];
		if (request.method === "POST") {
			const input = JSON.parse(body || "{}");
			if (input.agent !== "title") {
				response
					.writeHead(400)
					.end('{"message":"Only title prompts are supported"}');
				return;
			}
			const id = `msg_${randomUUID()}`;
			response.end(
				JSON.stringify({
					info: {
						id,
						sessionID,
						role: "assistant",
						parentID: "title-input",
						modelID: input.model.modelID,
						providerID: input.model.providerID,
						mode: "title",
						path: { cwd: directory, root: directory },
						time: { created: Date.now(), completed: Date.now() },
						cost: 0,
						tokens: {
							input: 0,
							output: 0,
							reasoning: 0,
							cache: { read: 0, write: 0 },
						},
						finish: "stop",
					},
					parts: [
						{
							id: `prt_${randomUUID()}`,
							messageID: id,
							sessionID,
							type: "text",
							text: "Managed OpenCode title",
						},
					],
				}),
			);
			return;
		}
		const failureFile = join(configDir, "fake-opencode-history-failures.json");
		const failures = existsSync(failureFile)
			? JSON.parse(readFileSync(failureFile, "utf8"))
			: {};
		if (failures[sessionID] === "not-found") {
			response.writeHead(404).end('{"message":"Session not found"}');
			return;
		}
		// true and "rejected" keep failures active until the test removes the
		// entry. The API client retries a 503 for seconds; it never retries a 400.
		const rejected = failures[sessionID] === "rejected";
		if (failures[sessionID] === true || rejected || failures[sessionID] > 0) {
			if (failures[sessionID] !== true && !rejected) {
				failures[sessionID]--;
				writeFileSync(failureFile, JSON.stringify(failures));
			}
			appendFileSync(
				join(configDir, "fake-opencode-history-failures.jsonl"),
				`${JSON.stringify({ pid: process.pid, at: Date.now(), sessionID })}\n`,
			);
			response
				.writeHead(rejected ? 400 : 503)
				.end('{"message":"Injected history failure"}');
		} else {
			const historyFile = join(configDir, "fake-opencode-history.json");
			const history = existsSync(historyFile)
				? JSON.parse(readFileSync(historyFile, "utf8"))
				: {};
			const snapshot = JSON.stringify(history[sessionID] ?? []);
			const hold = join(configDir, "fake-opencode-hold-history");
			if (existsSync(hold)) {
				appendFileSync(
					join(configDir, "fake-opencode-held-history.jsonl"),
					`${JSON.stringify({ sessionID })}\n`,
				);
				while (existsSync(hold))
					await new Promise((done) => setTimeout(done, 10));
			}
			response.end(snapshot);
		}
	} else if (["/agent", "/command"].includes(path)) {
		const discoveryFile = join(configDir, "fake-opencode-discovery.json");
		const discovery = existsSync(discoveryFile)
			? JSON.parse(readFileSync(discoveryFile, "utf8"))
			: {};
		response.end(
			JSON.stringify(
				path === "/agent"
					? (discovery.agents ?? [])
					: (discovery.commands ?? []),
			),
		);
	} else if (/^\/session\/[^/]+$/.test(path)) {
		const session = sessions().find(({ id }) => path === `/session/${id}`);
		if (request.method === "PATCH" && session) {
			const input = JSON.parse(body || "{}");
			const updated = {
				...session,
				...(input.title !== undefined && { title: input.title }),
				...(input.permission !== undefined && { permission: input.permission }),
				time: { ...session.time, updated: Date.now() },
			};
			writeFileSync(
				sessionsFile,
				JSON.stringify(
					sessions().map((value) =>
						value.id === updated.id ? updated : value,
					),
				),
			);
			response.end(JSON.stringify(updated));
			return;
		}
		if (request.method === "DELETE") {
			if ((readState().failedDeletes ?? []).includes(session?.id)) {
				response
					.writeHead(503)
					.end(JSON.stringify({ message: "Delete failed" }));
				return;
			}
			if (!session) {
				response.writeHead(404).end("{}");
				return;
			}
			writeFileSync(
				sessionsFile,
				JSON.stringify(sessions().filter(({ id }) => id !== session.id)),
			);
			updateState((state) => {
				delete state.statuses[session.directory]?.[session.id];
				for (const kind of ["permissions", "questions"])
					state[kind][session.directory] = (
						state[kind][session.directory] ?? []
					).filter(({ sessionID }) => sessionID !== session.id);
			});
			response.end("true");
			emitTyped(session.directory, "session.deleted", { info: session });
			return;
		}
		const hold = join(configDir, "fake-opencode-hold-session");
		if (existsSync(hold)) {
			appendFileSync(
				join(configDir, "fake-opencode-held-session.jsonl"),
				`${JSON.stringify({ sessionID: session?.id })}\n`,
			);
			while (existsSync(hold))
				// test-waits-allow real-wait: the hold is a file the test removes; it has no event.
				await new Promise((done) => setTimeout(done, 10));
		}
		response.end(JSON.stringify(session ?? {}));
	} else if (path === "/file" || path === "/file/content") {
		try {
			const discoveryFile = join(configDir, "fake-opencode-discovery.json");
			const discovery = existsSync(discoveryFile)
				? JSON.parse(readFileSync(discoveryFile, "utf8"))
				: {};
			if (path === "/file" && discovery.files !== undefined) {
				response.end(JSON.stringify(discovery.files));
				return;
			}
			const target = join(
				directory ?? configDir,
				url.searchParams.get("path") ?? ".",
			);
			response.end(
				JSON.stringify(
					path === "/file"
						? readdirSync(target, { withFileTypes: true }).map((entry) => ({
								name: entry.name,
								path: entry.name,
								absolute: join(target, entry.name),
								type: entry.isDirectory() ? "directory" : "file",
								ignored: false,
							}))
						: { type: "text", content: readFileSync(target, "utf8") },
				),
			);
		} catch {
			response.writeHead(404).end(
				JSON.stringify({
					name: "NotFoundError",
					data: { message: "File not found" },
				}),
			);
		}
	} else if (path === "/path") {
		response.end(
			JSON.stringify({
				state: configDir,
				config: configDir,
				worktree: directory ?? configDir,
				directory: directory ?? configDir,
			}),
		);
	} else if (path === "/config") {
		const projectConfig = join(directory ?? process.cwd(), "opencode.json");
		response.end(
			existsSync(projectConfig) ? readFileSync(projectConfig, "utf8") : "{}",
		);
	} else if (path === "/provider" && request.method === "GET") {
		if (existsSync(join(configDir, `${stateStem}-reject-models`))) {
			response.writeHead(503).end("{}");
			return;
		}
		const catalogFile = join(configDir, `${stateStem}-model-catalog.json`);
		response.end(
			existsSync(catalogFile)
				? readFileSync(catalogFile, "utf8")
				: JSON.stringify({
						all: [
							{
								id: "fake",
								name: "Fake Provider",
								models: {
									"fake-model": {
										id: "fake-model",
										name: "Fake Model",
										limit: { context: 128000, output: 4096 },
									},
								},
							},
						],
						default: { fake: "fake-model" },
						connected: ["fake"],
					}),
		);
	} else {
		response.end("[]");
	}
});
server.on("error", (error) => {
	console.error(`${error.code ?? "UNKNOWN"}: ${error.message}`);
	process.exit(1);
});
const listen = () =>
	server.listen(port, "127.0.0.1", () => {
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing port");
		console.log(
			`opencode server listening on http://127.0.0.1:${address.port}`,
		);
		console.error("fake OpenCode stderr is captured");
	});
const listenDelay = Number(
	process.env.CONDUIT_TEST_OPENCODE_LISTEN_DELAY_MS ?? 0,
);
// While this file exists the process is up but not yet listening: its instance is starting.
const listenGate = join(configDir, "fake-opencode-hold-listen");
const listenWhenOpen = () =>
	existsSync(listenGate) ? setTimeout(listenWhenOpen, 20) : listen();
if (listenDelay > 0) setTimeout(listenWhenOpen, listenDelay);
else listenWhenOpen();
if (process.env.CONDUIT_TEST_OPENCODE_IGNORE_SIGTERM === "true") {
	process.on("SIGTERM", () => {});
}
