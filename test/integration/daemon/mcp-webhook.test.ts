/* MCP webhooks end to end, on a built daemon with the fake Claude SDK and a
 * local HTTP receiver. The CLI mints a drive token with --webhook-url and
 * prints its webhook secret once; `token list` shows the URL, never a secret.
 * The token launches three sessions:
 * - with notify: false, it goes idle and the receiver hears nothing of it;
 * - a plain brief goes idle: exactly one idle POST, its X-Conduit-Signature an
 *   HMAC-SHA256 of the exact body with the printed secret;
 * - an AskUserQuestion: exactly one needs_answer POST.
 * Every CLI call, tool call and reply, and every delivery (headers and body), is
 * written to test-results/mcp-webhook/report.json.
 */

import { createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");

interface Delivery {
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
}

/** A webhook receiver on an ephemeral local port that answers every POST 200. */
async function listen(deliveries: Delivery[]) {
	const arrivals = new EventEmitter();
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			deliveries.push({
				path: request.url ?? "",
				headers: request.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			});
			response.writeHead(200).end();
			arrivals.emit("delivery");
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/hook`,
		/** Resolves once a delivery passes `arrived`. */
		async received(arrived: () => boolean) {
			while (!arrived()) await once(arrivals, "delivery");
		},
		close: () => {
			server.closeAllConnections();
			return new Promise<void>((done) => server.close(() => done()));
		},
	};
}

describe("MCP webhooks", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];
	const deliveries: Delivery[] = [];
	const evidence: Record<string, unknown> = {};

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/mcp-webhook", { recursive: true });
			writeFileSync(
				"test-results/mcp-webhook/report.json",
				JSON.stringify(
					{ evidence, exchanges, deliveries, proof: harness?.proof(), logs },
					null,
					2,
				),
			);
			harness = undefined;
		}
	});

	it("POSTs one signed webhook per transition for sessions the token launched with notify", async () => {
		const receiver = await listen(deliveries);
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{ id: "sonnet", name: "Sonnet", providerId: "claude", variants: {} },
			],
		});
		harness = fixture;
		try {
			await fixture.restart({ skipBrowserProbe: true });
			const cli = async (args: string[]) => {
				const reply = await fixture.runCli(["mcp", "token", ...args]);
				exchanges.push({ call: "cli", request: args, reply });
				return reply;
			};
			const created = await cli([
				"create",
				"--name",
				"bot",
				"--access",
				"drive",
				"--ceiling",
				"ask",
				"--webhook-url",
				receiver.url,
			]);
			const token = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
			const secret = created.output.match(
				/^webhook secret: ([A-Za-z0-9_-]{43})$/m,
			)?.[1];
			if (!token || !secret)
				throw new Error(`no token or secret in: ${created.output}`);
			const listed = (await cli(["list"])).output;
			expect(listed).toMatch(
				/bot\s+drive\s+ask\s+never\s+http:\/\/127\.0\.0\.1:\d+\/hook/,
			);
			expect(listed).not.toContain(secret);
			expect(listed).not.toContain(token);

			const bot = await connectMcp(fixture.baseUrl, token, exchanges);
			try {
				const capabilities = await bot.callTool("conduit_capabilities", {
					projectSlug: "process-test",
				});
				const provider = (
					capabilities.structuredContent as {
						providers: { id: string; driver: string }[];
					}
				).providers.find(({ driver }) => driver === "claude")?.id;
				if (!provider) throw new Error("no Claude account in capabilities");
				/** Launches a brief and waits on its input. */
				const launchAndWait = async (
					brief: string,
					launch: { notify?: boolean } = {},
				) => {
					const launched = await bot.callTool("conduit_session_launch", {
						projectSlug: "process-test",
						brief,
						provider,
						model: "sonnet",
						workspace: "local",
						clientRequestId: brief,
						...launch,
					});
					expect(launched.isError).not.toBe(true);
					const ids = launched.structuredContent as {
						sessionId: string;
						inputId: string;
					};
					const waited = await bot.callTool("conduit_session_wait", {
						sessionId: ids.sessionId,
						afterInputId: ids.inputId,
						timeoutSeconds: 20,
					});
					return {
						sessionId: ids.sessionId,
						state: (waited.structuredContent as { state: string }).state,
					};
				};
				const posted = (sessionId: string) =>
					deliveries
						.map((delivery) => ({
							...delivery,
							json: JSON.parse(delivery.body) as Record<string, unknown>,
						}))
						.filter(({ json }) => json["sessionId"] === sessionId);

				// The notifier reads commits in order, so once a later launch's POST
				// lands, a POST for an earlier session's commits would have been sent.
				const quiet = await launchAndWait("Stay quiet", { notify: false });
				expect(quiet.state).toBe("idle");
				const done = await launchAndWait("Summarise this repository");
				expect(done.state).toBe("idle");
				await receiver.received(() => posted(done.sessionId).length > 0);
				const asked = await launchAndWait("question-webhook");
				expect(asked.state).toBe("needs_answer");
				await receiver.received(() => posted(asked.sessionId).length > 0);

				expect(posted(quiet.sessionId)).toEqual([]);
				const [idle, ...idleAgain] = posted(done.sessionId);
				const [question, ...questionAgain] = posted(asked.sessionId);
				evidence["sessions"] = { quiet, done, asked };
				expect(idleAgain).toEqual([]);
				expect(questionAgain).toEqual([]);
				expect(deliveries).toHaveLength(2);
				for (const delivery of [idle, question]) {
					expect(delivery?.path).toBe("/hook");
					expect(delivery?.headers["content-type"]).toBe("application/json");
					expect(delivery?.headers["x-conduit-signature"]).toBe(
						`sha256=${createHmac("sha256", secret)
							.update(delivery?.body ?? "")
							.digest("hex")}`,
					);
					expect(delivery?.body).not.toContain(secret);
					expect(delivery?.body).not.toContain(token);
				}
				expect(idle?.json).toEqual({
					eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
					kind: "idle",
					sessionId: done.sessionId,
					projectSlug: "process-test",
					token: "bot",
					runOutcome: "completed",
					title: expect.any(String),
				});
				expect(question?.json).toEqual({
					eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
					kind: "needs_answer",
					sessionId: asked.sessionId,
					projectSlug: "process-test",
					token: "bot",
					title: expect.any(String),
				});
			} finally {
				await bot.close();
			}
		} finally {
			await receiver.close();
		}
	});
});
