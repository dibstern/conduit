import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import {
	makeLinuxProcessAdapter,
	makeProcessTable,
	sameProcess,
} from "../../src/lib/provider/runner/process-table.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function procFixture() {
	const root = mkdtempSync(join(tmpdir(), "conduit-proc-"));
	roots.push(root);
	mkdirSync(join(root, "sys/kernel/random"), { recursive: true });
	writeFileSync(
		join(root, "sys/kernel/random/boot_id"),
		"12345678-1234-1234-1234-123456789abc\n",
	);
	writeFileSync(join(root, "stat"), "cpu 1 2 3 4\nbtime 1704067200\n");
	return root;
}

function putProcess(
	root: string,
	pid: number,
	ticks: string,
	state = "S",
	pgid = 10,
) {
	mkdirSync(join(root, String(pid)), { recursive: true });
	// Linux permits spaces, newlines and ')' in comm; field 22 is the start tick.
	writeFileSync(
		join(root, String(pid), "stat"),
		`${pid} (name ) with\nspaces)) ${[state, "1", String(pgid), ...Array<string>(16).fill("0"), ticks, "0"].join(" ")}\n`,
	);
}

it("Linux start times truncate ticks at second boundaries and keep one boot identity", () => {
	const root = procFixture();
	const table = makeProcessTable(makeLinuxProcessAdapter(root));
	const zone = process.env["TZ"];
	process.env["TZ"] = "UTC";
	try {
		for (const [ticks, expected] of [
			["0", "Mon Jan  1 00:00:00 2024"],
			["99", "Mon Jan  1 00:00:00 2024"],
			["100", "Mon Jan  1 00:00:01 2024"],
			["199", "Mon Jan  1 00:00:01 2024"],
			["200", "Mon Jan  1 00:00:02 2024"],
		]) {
			putProcess(root, 10, ticks ?? "");
			expect(table.identify([10]).get(10)).toEqual({
				state: "running",
				pgid: 10,
				startTime: expected,
				startKey: `l:12345678-1234-1234-1234-123456789abc:${ticks}`,
			});
		}
		writeFileSync(join(root, "sys/kernel/random/boot_id"), "changed\n");
		expect(table.identify([10]).get(10)).toHaveProperty(
			"startKey",
			"l:12345678-1234-1234-1234-123456789abc:200",
		);
	} finally {
		if (zone === undefined) delete process.env["TZ"];
		else process.env["TZ"] = zone;
	}
});

it("Linux argv preserves empty arguments and spaces, and zombies are gone for identity", () => {
	const root = procFixture();
	putProcess(root, 10, "123", "Z");
	writeFileSync(join(root, "10/cmdline"), "python3\0argument with spaces\0\0");
	const table = makeProcessTable(makeLinuxProcessAdapter(root));
	expect(table.argv(10)).toEqual(["python3", "argument with spaces", ""]);
	expect(table.argv(11)).toBeUndefined();
	const seen = table.identify([10]).get(10);
	expect(seen).toHaveProperty("state", "zombie");
	expect(sameProcess({ pid: 10 }, seen)).toBe("gone");
});

it("Linux groups skip vanished pids and yield while walking bounded slices", async () => {
	const root = procFixture();
	for (let pid = 10; pid < 90; pid++)
		putProcess(root, pid, "100", pid === 11 ? "Z" : "S", pid === 12 ? 12 : 10);
	mkdirSync(join(root, "90"));
	const table = makeProcessTable(makeLinuxProcessAdapter(root));
	let yielded = false;
	setImmediate(() => {
		yielded = true;
	});
	const observation = await Effect.runPromise(
		table.observe({ pgid: 10, pids: [10] }),
	);
	expect(yielded).toBe(true);
	expect(observation.group).toHaveLength(79);
	expect(observation.processes.get(11)).toHaveProperty("state", "zombie");
	expect(observation.group?.some(({ pid }) => pid === 12 || pid === 90)).toBe(
		false,
	);
});

it("Linux unreadable or malformed stat is unknown and never an empty group", async () => {
	const root = procFixture();
	putProcess(root, 10, "100");
	mkdirSync(join(root, "11"));
	symlinkSync("stat", join(root, "11/stat")); // ELOOP, unlike a vanished process.
	const table = makeProcessTable(makeLinuxProcessAdapter(root));
	expect(table.identify([11, 12]).get(11)).toEqual({ state: "unknown" });
	expect(table.identify([12]).get(12)).toEqual({ state: "gone" });
	expect(
		(await Effect.runPromise(table.observe({ pgid: 10, pids: [10] }))).group,
	).toBeUndefined();
	rmSync(join(root, "11/stat"));
	for (const stat of [
		"garbage",
		"12 (wrong pid) S 1 10",
		"11 (bad) S 1 10",
		"",
	]) {
		writeFileSync(join(root, "11/stat"), stat);
		expect(table.identify([11]).get(11)).toEqual({ state: "unknown" });
		expect(
			(await Effect.runPromise(table.observe({ pgid: 10, pids: [10] }))).group,
		).toBeUndefined();
	}
	rmSync(join(root, "10"), { recursive: true });
	expect(
		(await Effect.runPromise(table.observe({ pgid: 10, pids: [10] }))).group,
	).toBeUndefined();
});

it("Linux self-check rejects an implausible USER_HZ or process layout", () => {
	const root = procFixture();
	putProcess(root, process.pid, "0");
	const adapter = makeLinuxProcessAdapter(root);
	expect(() => adapter.selfCheck()).toThrow(/self-check/);
});

const netHeader =
	"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const netRow = (
	local: string,
	state: string,
	inode: number,
	uid = process.getuid?.() ?? 0,
) =>
	`   0: ${local} ${"0".repeat(local.indexOf(":"))}:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1 0000000000000000 100 0 0 10 0`;

it("Linux lists processes, their listening sockets and their details from /proc", async () => {
	const root = procFixture();
	putProcess(root, 10, "100");
	putProcess(root, 11, "200", "Z", 11);
	mkdirSync(join(root, "12")); // Exited between readdir and its stat read.
	mkdirSync(join(root, "net"));
	writeFileSync(
		join(root, "net/tcp"),
		[
			netHeader,
			netRow("0100007F:1F90", "0A", 111),
			netRow("0100007F:1F95", "01", 112), // Established, not listening.
			netRow("0100007F:1F96", "0A", 113, 4242), // Another user's.
			"",
		].join("\n"),
	);
	writeFileSync(
		join(root, "net/tcp6"),
		[
			netHeader,
			netRow(`${"0".repeat(32)}:1F91`, "0A", 114),
			netRow("0000000000000000FFFF00000100007F:1F92", "0A", 115),
			netRow("00000000000000000000000001000000:1F93", "0A", 116),
			"",
		].join("\n"),
	);
	mkdirSync(join(root, "10/fd"));
	symlinkSync("/dev/null", join(root, "10/fd/0"));
	symlinkSync("/tmp/out.log", join(root, "10/fd/1"));
	symlinkSync("socket:[111]", join(root, "10/fd/3"));
	symlinkSync("socket:[114]", join(root, "10/fd/4"));
	symlinkSync("socket:[112]", join(root, "10/fd/5"));
	symlinkSync("socket:[113]", join(root, "10/fd/6"));
	mkdirSync(join(root, "11/fd"));
	symlinkSync("socket:[115]", join(root, "11/fd/3"));
	symlinkSync("socket:[116]", join(root, "11/fd/4"));
	writeFileSync(join(root, "10/cmdline"), "node\0server.js\0");
	writeFileSync(
		join(root, "10/environ"),
		"A=1\0CONDUIT_SESSION_ID=s1\0A=2\0=bad\0",
	);
	symlinkSync("/work", join(root, "10/cwd"));
	writeFileSync(join(root, "11/cmdline"), ""); // A zombie has none.
	mkdirSync(join(root, "14/fd"), { recursive: true });
	writeFileSync(join(root, "14/cmdline"), "sh\0");
	symlinkSync("pipe:[9]", join(root, "14/fd/1"));
	const table = makeProcessTable(makeLinuxProcessAdapter(root));

	const listed = await Effect.runPromise(table.list());
	expect([...listed.keys()].sort()).toEqual([10, 11]);
	expect(listed.get(10)).toMatchObject({ state: "running", pgid: 10, ppid: 1 });
	expect(listed.get(11)).toMatchObject({ state: "zombie", pgid: 11, ppid: 1 });

	const listening = await Effect.runPromise(table.listening());
	expect(
		new Map(
			[...listening].map(([pid, sockets]) => [
				pid,
				[...sockets].sort((a, b) => a.port - b.port),
			]),
		),
	).toEqual(
		new Map([
			[
				10,
				[
					{ port: 8080, host: "127.0.0.1" },
					{ port: 8081, host: "::1" },
				],
			],
			[
				11,
				[
					{ port: 8082, host: "127.0.0.1" },
					{ port: 8083, host: "0:0:0:0:0:0:0:1" },
				],
			],
		]),
	);

	expect(await Effect.runPromise(table.details([10, 11, 13, 14]))).toEqual(
		new Map([
			[
				10,
				{
					command: "node server.js",
					environment: new Map([
						["A", "1"],
						["CONDUIT_SESSION_ID", "s1"],
					]),
					cwd: "/work",
					stdout: "/tmp/out.log",
				},
			],
			[14, { command: "sh", environment: new Map() }],
		]),
	);
});

it("Linux listing and listening fail on malformed /proc rather than reporting less", async () => {
	const root = procFixture();
	putProcess(root, 10, "100");
	mkdirSync(join(root, "net"));
	writeFileSync(join(root, "net/tcp"), `${netHeader}\n`); // No tcp6: a kernel without IPv6.
	const table = makeProcessTable(makeLinuxProcessAdapter(root));
	expect((await Effect.runPromise(table.listening())).size).toBe(0);
	writeFileSync(join(root, "net/tcp"), `${netHeader}\ngarbage\n`);
	expect(
		(await Effect.runPromise(Effect.flip(table.listening()))).reason,
	).toMatch(/net\/tcp line garbage/);
	mkdirSync(join(root, "11"));
	writeFileSync(join(root, "11/stat"), "garbage");
	expect((await Effect.runPromise(Effect.flip(table.list()))).reason).toBe(
		"proc 11/stat unreadable",
	);
});
