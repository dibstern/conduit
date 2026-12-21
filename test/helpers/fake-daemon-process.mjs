#!/usr/bin/env node
// A scripted Daemon Generation for Keeper E2E tests. It speaks the Keeper
// link, answers HTTP on handed main and onboarding connections and a line on
// handed CLI connections, and appends each step to keeper-timeline.jsonl.
// It holds the store from takeover until it exits. Warming and listening are
// also marked to the test, through the Keeper's relay.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";

const configDir = process.env.CONDUIT_CONFIG_DIR;
if (!configDir) throw new Error("Fake daemon requires CONDUIT_CONFIG_DIR");
// The test sees this connection close when the daemon dies, however it dies.
const lifeline = process.env.CONDUIT_FAKE_DAEMON_LIFELINE;
if (lifeline) createConnection(lifeline);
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
		if (Object.values(message.endpoints).some((b) => b.bindError))
			process.exit(1);
		// A Shutdown or a restart is asked of the Keeper, as the real daemon does.
		const ask = process.env.CONDUIT_FAKE_DAEMON_ASK;
		if (ask) process.send({ keeper: "ask", ask });
	} else if (message?.keeper === "connection") {
		// A probe may hang up before its answer is written.
		socket.on("error", () => socket.destroy());
		if (message.endpoint === "cli") socket.end(`${process.pid}\n`);
		else http.emit("connection", socket);
	} else if (message?.keeper === "stepDown") {
		process.send({
			mark: record("stepDown", { keepChildren: message.keepChildren }),
		});
		setTimeout(
			() => process.exit(0),
			Number(process.env.CONDUIT_FAKE_DAEMON_STEP_DOWN_MS ?? 0),
		);
	}
});
// Like the real daemon, it stops only when its Keeper says so.
for (const signal of ["SIGINT", "SIGTERM"])
	process.on(signal, () =>
		process.send({ mark: record(signal.toLowerCase()) }),
	);
process.on("exit", (code) => record("exit", { code }));
process.send({ mark: record("warming") });
setTimeout(
	() => process.send({ keeper: "warmed", buildId: "fake" }),
	Number(process.env.CONDUIT_FAKE_DAEMON_WARM_MS ?? 0),
);
