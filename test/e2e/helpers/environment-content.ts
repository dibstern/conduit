import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type TestInfo } from "@playwright/test";
import { Effect, Stream } from "effect";
import type { BrowserDriver } from "../../../src/lib/contracts/browser.js";
import { BrowserTabs } from "../../../src/lib/domain/daemon/Services/browser-tabs.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import type { ReplayHarness } from "./e2e-harness.js";

export function publish(path: string, session: string) {
	const db = new DatabaseSync(path, { timeout: 5000 });
	function blob(mime: string, bytes: Buffer) {
		const hash = createHash("sha256")
			.update(`${mime}\0`)
			.update(bytes)
			.digest("hex");
		db.prepare(
			"INSERT INTO attachment_blobs(hash,mime,size,bytes,created_at) VALUES(?,?,?,?,?)",
		).run(hash, mime, bytes.length, bytes, Date.now());
		return hash;
	}
	try {
		const hash = blob(
			"text/html",
			Buffer.from(
				"<!doctype html><html><head></head><body>Published on B</body></html>",
			),
		);
		const mime = "image/png";
		const png = blob(
			mime,
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
				"base64",
			),
		);
		db.prepare("UPDATE sessions SET history_complete=1 WHERE id=?").run(
			session,
		);
		db.prepare(
			"INSERT INTO turns(id,session_id,state,user_message_id,requested_at) VALUES('media',?,'completed','request',1)",
		).run(session);
		db.prepare(
			"INSERT INTO messages(id,session_id,turn_id,role,text,created_at,updated_at,completed_at) VALUES('request',?,'media','user','Render',1,1,1),('answer',?,'media','assistant','Done',2,2,2)",
		).run(session, session);
		db.prepare(`INSERT INTO message_parts(id,message_id,type,text,sort_order,created_at,updated_at,metadata) VALUES
 ('text','request','text','Render',0,1,1,NULL),('png','request','file','',1,1,1,?),('done','answer','text','Done',1,2,2,NULL)`).run(
			JSON.stringify({
				mime,
				filename: "paired.png",
				source: { mime, attachmentHash: png },
			}),
		);
		db.prepare(
			`INSERT INTO message_parts(id,message_id,type,tool_name,call_id,input,result,status,sort_order,created_at,updated_at,metadata) VALUES('render','answer','tool','html_render','call','{}','Rendered.','completed',0,2,2,?)`,
		).run(JSON.stringify({ refs: { _tag: "page", pageId: hash } }));
		// A page row survives retention. Only its publication event pins the
		// content, so include that owner when the fixture survives a restart.
		const empty = { entries: [], dropped: 0 };
		db.prepare(`INSERT INTO events(event_id,session_id,stream_version,type,data,provider,created_at)
			SELECT 'publish',?,COALESCE(MAX(stream_version),0)+1,'page.published',?,'opencode',?
			FROM events WHERE session_id=?`).run(
			session,
			JSON.stringify({
				runId: "media",
				pageId: hash,
				title: "Remote report",
				page: { attachmentHash: hash, mime: "text/html" },
				heights: [],
				check: {
					width: 714,
					missingImages: empty,
					layoutFindings: empty,
					loads: {},
				},
			}),
			Date.now(),
			session,
		);
		db.prepare(
			"INSERT INTO pages(session_id,page_id,title,page_hash,heights,version) VALUES(?,?,'Remote report',?,'[]',1)",
		).run(session, hash, hash);
		return { hash, png };
	} finally {
		db.close();
	}
}

export const openTab = (
	sessionId: string,
	h: ReplayHarness,
	color: string,
	by: BrowserDriver = "agent",
) =>
	h.project.daemon.runPromise(
		Effect.gen(function* () {
			yield* (yield* DaemonSettings).update((current) => ({
				...current,
				pageBrowserPath: chromium.executablePath(),
			}));
			const tabs = yield* BrowserTabs;
			const { tabId } = yield* tabs.open({
				sessionId,
				by,
				target: { _tag: "url", url: "about:blank" },
			});
			yield* tabs.list.pipe(
				Stream.filter((rows) =>
					rows.some((row) => row.tabId === tabId && !row.loading),
				),
				Stream.runHead,
			);
			const target = yield* tabs.page(tabId);
			yield* Effect.promise(async () => {
				await target.waitForLoadState("load");
				await target.setContent(
					`<style>body{background:${color}}</style><body onclick="document.title='clicked'" style="margin:0;height:100vh"></body>`,
				);
			});
			return { tabId, target };
		}),
	);
export function checkouts(
	info: Pick<TestInfo, "outputPath">,
	names = ["A", "B"],
) {
	for (const name of names) {
		const folder = info.outputPath(name, "project");
		mkdirSync(folder, { recursive: true });
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", folder, ...args], { stdio: "ignore" });
		git("init", "-b", "main");
		writeFileSync(join(folder, "same.txt"), "base\n");
		writeFileSync(join(folder, `${name}-only.txt`), name);
		git("add", "same.txt", `${name}-only.txt`);
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"base",
		);
		writeFileSync(join(folder, "same.txt"), `checkout-${name}\n`);
	}
}
export function serveFiles(info: TestInfo, a: ReplayHarness, b: ReplayHarness) {
	// The replay provider owns the read API. Populate its endpoint responses
	// from the two disposable Git checkouts used by the real diff handler.
	for (const [name, harness] of [
		["A", a],
		["B", b],
	] as const) {
		serveCheckout(info, name, harness);
	}
}

export function serveCheckout(
	info: Pick<TestInfo, "outputPath">,
	name: string,
	harness: ReplayHarness,
) {
	harness.mock.setExactResponse("GET", "/file", 200, [
		{ name: "same.txt", type: "file" },
		{ name: `${name}-only.txt`, type: "file" },
	]);
	harness.mock.setExactResponse("GET", "/file/content", 200, {
		content: readFileSync(info.outputPath(name, "project", "same.txt"), "utf8"),
		type: "text",
	});
}
