// A session's dev server for the Browser Tools: a page with a button that counts its clicks,
// served on a free loopback port by a process the port watcher credits to the session.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const COUNTER_PAGE = `<!doctype html><title>Counter fixture</title><h1>Counter fixture</h1>
<button onclick="document.getElementById('count').textContent = 'Clicked ' + ++window.clicks + ' time(s)'">Add one</button>
<p id="count">Not clicked yet</p><script>window.clicks = 0</script>`;
const SERVER = `const server = require("node:http").createServer((req, res) => {
	if (req.url !== "/") { res.statusCode = 404; return res.end(); }
	res.setHeader("content-type", "text/html");
	res.end(process.env.PAGE);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ pid: process.pid, port: server.address().port })));`;

/** What the counter reads after one click on Add one. */
export const COUNTER_CLICKED = "Clicked 1 time(s)";

/**
 * Serves the counter page as `sessionId`'s dev server. Orphaned through a shell that exits, so
 * its ancestry carries no marker of a session this test may itself run inside.
 */
export const serveCounter = async (
	sessionId: string,
): Promise<{ readonly pid: number; readonly port: number }> => {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		SERVER,
		PAGE: COUNTER_PAGE,
		CONDUIT_SESSION_ID: sessionId,
	};
	for (const marker of ["CODEX_THREAD_ID", "CONDUIT_OPENCODE_SESSION_ID"])
		delete env[marker];
	const shell = spawn(
		"/bin/sh",
		["-c", `"${process.execPath}" -e "$SERVER" &`],
		{ env, detached: true, stdio: ["ignore", "pipe", "inherit"] },
	);
	const { value } = await createInterface({
		input: shell.stdout ?? process.stdin,
	})
		[Symbol.asyncIterator]()
		.next();
	return JSON.parse(String(value));
};
