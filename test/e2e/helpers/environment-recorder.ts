import type { Page, TestInfo } from "@playwright/test";

type Alias = "A" | "B";
type Entry = {
	recipient: Alias;
	operation: string;
	correlation: string;
	event:
		| "open"
		| "close"
		| "sent"
		| "accepted"
		| "denied"
		| "cancelled"
		| "failed";
	background: boolean;
};
// Switching views can interrupt a subscription before its first Chunk.
function outcome(
	exit: { _tag: string; cause?: unknown } | undefined,
): Entry["event"] {
	if (exit?._tag !== "Failure") return "accepted";
	const reason = JSON.stringify(exit.cause ?? []);
	if (reason.includes("environment-forbidden")) return "denied";
	return reason.includes('"_tag":"Interrupt"') ? "cancelled" : "failed";
}
// Never persist requests, URL parameters, frame bodies, cookies or protocol headers.
export function recordEnvironment(page: Page, a: string, b: string) {
	const entries: Entry[] = [];
	const alias = (host: string) =>
		new URL(a).host === host ? "A" : new URL(b).host === host ? "B" : undefined;
	let next = 0;
	page.on("websocket", (socket) => {
		const url = new URL(socket.url()),
			recipient = alias(url.host);
		if (!recipient) return;
		const correlation = String(++next);
		const operation = url.pathname === "/rpc" ? "rpc" : "viewer";
		const connection = {
			recipient,
			operation,
			correlation,
			background: false,
		} as const;
		entries.push({ ...connection, event: "open" });
		socket.on("close", () => entries.push({ ...connection, event: "close" }));
		if (operation !== "rpc") return;
		const requests = new Map<string, Entry>();
		const record = (payload: string | Buffer) => {
			if (typeof payload !== "string" || !payload.startsWith("{")) return;
			const frame = JSON.parse(payload);
			if (
				frame._tag === "Request" &&
				/^(?:[A-Z][a-zA-Z0-9]*|input\.[a-zA-Z]+)$/.test(frame.tag)
			) {
				const entry: Entry = {
					recipient,
					correlation: `${correlation}-${frame.id}`,
					operation: frame.tag,
					background: /^(Subscribe|GetServerTime)/.test(frame.tag),
					event: "sent",
				};
				entries.push(entry);
				requests.set(frame.id, entry);
			}
			const request = requests.get(frame.requestId);
			if (request && ["Chunk", "Exit"].includes(frame._tag)) {
				entries.push({
					...request,
					event: outcome(frame.exit),
				});
				requests.delete(frame.requestId);
			}
		};
		socket.on("framesent", (event) => record(event.payload));
		socket.on("framereceived", (event) => record(event.payload));
	});
	page.on("response", (res) => {
		const url = new URL(res.url()),
			recipient = alias(url.host);
		if (!recipient || !url.pathname.startsWith("/environment/")) return;
		const operation = url.pathname.split("/")[2];
		if (
			!operation ||
			!["page", "attachment", "descriptor", "exchange", "ticket"].includes(
				operation,
			)
		)
			return;
		entries.push({
			recipient,
			operation,
			correlation: String(++next),
			event: res.ok()
				? "accepted"
				: [401, 403].includes(res.status())
					? "denied"
					: "failed",
			background: operation === "descriptor",
		});
	});
	return {
		since: (index = 0) => entries.slice(index),
		count: (recipient: Alias, operation: string) =>
			entries.filter(
				(e) =>
					e.recipient === recipient &&
					e.operation === operation &&
					e.event === "sent",
			).length,
		attach: (info: TestInfo) =>
			info.attach("environment-operations", {
				body: JSON.stringify(entries),
				contentType: "application/json",
			}),
	};
}
