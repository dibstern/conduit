#!/usr/bin/env node
// A scripted Daemon Generation for Keeper E2E tests. It speaks the Keeper
// link, answers HTTP on handed main and onboarding connections and a line on
// handed CLI connections, and appends each step to keeper-timeline.jsonl.
// From takeover it holds the real server lease, or records leaseBusy and exits
// 1 when another generation still holds it. Warming, holding, listening and
// stepping down are also marked to the test, through the Keeper's relay.
//
// Each CONDUIT_FAKE_DAEMON_* setting is a comma list, one value per generation
// in spawn order; the last value repeats. WARM_MS "crash" exits during Warm-up;
// START "fail" exits once listening, before saying it started, as a failed
// recovery does.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const configDir = process.env.CONDUIT_CONFIG_DIR;
if (!configDir) throw new Error("Fake daemon requires CONDUIT_CONFIG_DIR");
const timelinePath = join(configDir, "keeper-timeline.jsonl");
// The test sees this connection close when the daemon dies, however it dies.
const lifeline = process.env.CONDUIT_FAKE_DAEMON_LIFELINE;
if (lifeline) createConnection(lifeline);
const generation =
	1 +
	(existsSync(timelinePath)
		? readFileSync(timelinePath, "utf8")
				.split("\n")
				.filter((line) => line.includes('"event":"warming"')).length
		: 0);
/** This generation's value of a setting. */
const pick = (name) => {
	const values = process.env[`CONDUIT_FAKE_DAEMON_${name}`]?.split(",");
	return values?.[Math.min(generation, values.length) - 1];
};
const record = (event, detail = {}) => {
	const entry = {
		at: Date.now(),
		pid: process.pid,
		generation,
		event,
		...detail,
	};
	appendFileSync(timelinePath, `${JSON.stringify(entry)}\n`);
	return entry;
};
const mark = (event, detail) => process.send({ mark: record(event, detail) });
const endpoints = Object.fromEntries(
	[
		["main", pick("PORT")],
		["onboarding", pick("ONBOARDING_PORT")],
	]
		.filter(([, port]) => port !== undefined)
		.map(([endpoint, port]) => [
			endpoint,
			{ port: Number(port), host: "127.0.0.1" },
		]),
);
// GET /replace or /stop asks it of the Keeper, as the real daemon's RPCs do;
// GET /crash exits unasked, unanswered.
const http = createServer((request, response) => {
	const ask = request.url?.slice(1);
	if (ask === "crash") process.exit(1);
	if (ask === "replace" || ask === "stop") process.send({ keeper: "ask", ask });
	response.end(`${process.pid} ${request.socket.localPort}`);
});

/** Like the real daemon, it holds the store only once it has the lease. */
const holdLease = () => {
	const lease = new DatabaseSync(join(configDir, "server.lock.sqlite"), {
		timeout: 0,
	});
	try {
		lease.exec("BEGIN IMMEDIATE");
		mark("holds");
		return lease;
	} catch (error) {
		record("leaseBusy", { error: String(error) });
		process.exit(1);
	}
};
let lease;
// Like the real daemon, it steps down only once its start has heard listening.
let started;
const listened = new Promise((resolve) => {
	started = resolve;
});

process.on("message", (message, socket) => {
	if (message?.keeper === "takeOver") {
		lease = holdLease();
		setTimeout(
			() => process.send({ keeper: "serving", endpoints }),
			Number(pick("SERVE_MS") ?? 0),
		);
	} else if (message?.keeper === "listening") {
		mark("listening", { endpoints: message.endpoints });
		started();
		// Like the real daemon, a port it could not get fails its start.
		if (Object.values(message.endpoints).some((b) => !("port" in b)))
			process.exit(1);
		if (pick("START") === "fail") process.exit(1);
		process.send({ keeper: "started" });
		// A Shutdown or a restart is asked of the Keeper, as the real daemon does.
		const ask = pick("ASK");
		if (ask) process.send({ keeper: "ask", ask });
	} else if (message?.keeper === "connection") {
		// A probe may hang up before its answer is written.
		socket.on("error", () => socket.destroy());
		if (message.endpoint === "cli") socket.end(`${process.pid}\n`);
		else http.emit("connection", socket);
	} else if (message?.keeper === "replaceFailed") {
		mark("replaceFailed");
	} else if (message?.keeper === "stepDown") {
		mark("stepDown", { keepChildren: message.keepChildren });
		void listened.then(() =>
			setTimeout(
				() => {
					lease?.close();
					process.exit(0);
				},
				Number(pick("STEP_DOWN_MS") ?? 0),
			),
		);
	}
});
// Like the real daemon, it stops only when its Keeper says so.
for (const signal of ["SIGINT", "SIGTERM"])
	process.on(signal, () => mark(signal.toLowerCase()));
process.on("exit", (code) => record("exit", { code }));
mark("warming");
const warmMs = pick("WARM_MS") ?? "0";
setTimeout(
	() =>
		warmMs === "crash"
			? process.exit(1)
			: process.send({ keeper: "warmed", buildId: `fake-${generation}` }),
	warmMs === "crash" ? 0 : Number(warmMs),
);
