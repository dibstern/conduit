#!/usr/bin/env node
// A scripted Daemon Generation for Keeper E2E tests. It speaks the Keeper
// link, answers HTTP on handed main and onboarding connections and a line on
// handed CLI connections, and appends each step to keeper-timeline.jsonl.
// It holds the store from takeover until it exits. Warming and listening are
// also marked to the test, through the Keeper's relay.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const configDir = process.env.CONDUIT_CONFIG_DIR;
if (!configDir) throw new Error("Fake daemon requires CONDUIT_CONFIG_DIR");
const record = (event, detail = {}) => {
	const entry = { at: Date.now(), pid: process.pid, event, ...detail };
	appendFileSync(
		join(configDir, "keeper-timeline.jsonl"),
		`${JSON.stringify(entry)}\n`,
	);
	return entry;
};
const endpoints = Object.fromEntries(
	[
		["main", process.env.CONDUIT_FAKE_DAEMON_PORT],
		["onboarding", process.env.CONDUIT_FAKE_DAEMON_ONBOARDING_PORT],
	]
		.filter(([, port]) => port !== undefined)
		.map(([endpoint, port]) => [
			endpoint,
			{ port: Number(port), host: "127.0.0.1" },
		]),
);
const http = createServer((request, response) =>
	response.end(`${process.pid} ${request.socket.localPort}`),
);

process.on("message", (message, socket) => {
	if (message?.keeper === "takeOver") {
		record("holds");
		process.send({ keeper: "serving", endpoints });
	} else if (message?.keeper === "listening") {
		process.send({
			mark: record("listening", { endpoints: message.endpoints }),
		});
		// Like the real daemon, a port it could not get fails its start.
		const failed = Object.values(message.endpoints).find((b) => b.bindError);
		if (failed) {
			process.stderr.write(`Server failed: ${failed.bindError}\n`);
			process.exit(1);
		}
	} else if (message?.keeper === "connection") {
		// A probe may hang up before its answer is written.
		socket.on("error", () => socket.destroy());
		if (message.endpoint === "cli") socket.end(`${process.pid}\n`);
		else http.emit("connection", socket);
	}
});
// The interim daemon keeps its own signal handling: SIGTERM restarts.
process.on("SIGTERM", () => {
	record("sigterm");
	process.exit(75);
});
process.on("SIGINT", () => record("sigint"));
process.on("exit", (code) => record("exit", { code }));
process.send({ mark: record("warming") });
setTimeout(
	() => process.send({ keeper: "warmed", buildId: "fake" }),
	Number(process.env.CONDUIT_FAKE_DAEMON_WARM_MS ?? 0),
);
