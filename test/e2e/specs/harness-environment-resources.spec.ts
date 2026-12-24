// A Page is active content. Fail on a reused frame ticket, a cross-frame
// action, a local attachment read, or an object URL surviving its session.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import {
	environmentOptions,
	settings,
	signIn,
	environmentTest as test,
} from "../helpers/environment-harness.js";
import { recordEnvironment } from "../helpers/environment-recorder.js";

test.use(environmentOptions);
function publish(path: string, session: string) {
	const db = new DatabaseSync(path, { timeout: 5000 });
	function blob(mime: string, bytes: Buffer) {
		const hash = createHash("sha256")
			.update(mime + "\0")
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
		db.prepare(
			"INSERT INTO pages(session_id,page_id,title,page_hash,heights,version) VALUES(?,?,'Remote report',?,'[]',1)",
		).run(session, hash, hash);
		return { hash, png };
	} finally {
		db.close();
	}
}
test("private media stays on the owner through expand, switch and revoke", async ({
	page: chrome,
	hosts: { a, b, local, remote, host, invite, webkitPage },
}, info) => {
	const page = process.env["CONDUIT_TEST_WEBKIT"] ? await webkitPage() : chrome;
	const session = decodeURIComponent(a.projectUrl.slice(3));
	const { hash, png } = publish(b.eventsDbPath, session);
	const log = recordEnvironment(page, local.origin, remote.origin);
	const posts = new Set<string>();
	const wrong: string[] = [];
	page.on("request", (req) => {
		const url = new URL(req.url());
		if (!url.pathname.includes(hash) && !url.pathname.includes(png)) return;
		if (url.origin !== remote.origin || req.method() !== "POST" || url.search)
			wrong.push(url.pathname);
		if (url.pathname.includes("/page/"))
			posts.add(
				createHash("sha256")
					.update(req.postData() ?? "")
					.digest("hex"),
			);
	});
	await host.goto(remote.origin);
	await signIn(host);
	await settings(host);
	await page.goto(await invite());
	await signIn(page);
	await page.getByRole("button", { name: "Pair machine" }).click();
	const row = page.getByTestId("paired-session");
	const photo = page.getByRole("img", { name: "paired.png" });
	const frames = page.locator('iframe[title="Remote report"]');
	const open = async () => {
		await row.click();
		await expect(photo).toHaveAttribute("src", /^blob:/);
		await expect
			.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth))
			.toBe(1);
		await expect(
			frames.first().contentFrame().getByText("Published on B"),
		).toBeVisible();
		await page
			.getByRole("button", { name: "Full screen", exact: true })
			.click();
		await expect(frames).toHaveCount(2);
		await expect(
			frames.last().contentFrame().getByText("Published on B"),
		).toBeVisible();
	};
	try {
		await open();
		expect(posts.size).toBeGreaterThanOrEqual(2);
		expect(page.context().pages()).toHaveLength(1);
		// Only the sender's own frame can respond to its resize request.
		const otherHeight = await frames
			.first()
			.evaluate((frame) => frame.style.height);
		await frames
			.last()
			.contentFrame()
			.locator("body")
			.evaluate(() =>
				parent.postMessage(
					{ method: "ui/notifications/size-changed", params: { height: 521 } },
					"*",
				),
			);
		await expect
			.poll(() => frames.last().evaluate((frame) => frame.style.height))
			.toBe("521px");
		expect(await frames.first().evaluate((frame) => frame.style.height)).toBe(
			otherHeight,
		);
		await expect(
			page.getByRole("link", { name: "Open in new tab" }),
		).toHaveCount(0);
		await page.keyboard.press("Escape");
		await expect(frames).toHaveCount(1);
		const objectUrl = await photo.getAttribute("src");
		await photo.click();
		await expect(
			page.getByRole("button", { name: "Close media viewer" }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		await page
			.locator(`[data-session-id="${session}"]:not([data-environment])`)
			.first()
			.click();
		await expect(frames).toHaveCount(0);
		await expect
			.poll(() =>
				page.evaluate(
					async (url) =>
						fetch(url ?? "").then(
							() => true,
							() => false,
						),
					objectUrl,
				),
			)
			.toBe(false);
		await open();
		await host.getByRole("button", { name: "Refresh devices" }).click();
		await host.getByRole("button", { name: "Revoke device" }).click();
		await expect(frames).toHaveCount(0);
		await expect(photo).toHaveCount(0);
		expect(wrong).toEqual([]);
	} finally {
		await log.attach(info);
	}
});
