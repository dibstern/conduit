import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../src/lib/contracts/provider-instance.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

interface Observation {
	kind: "state";
	at: number;
	sessionId: string;
	defaultAgent?: string;
	permissionMode?: string;
}

// Failures: A's live default is absent in B; a project reopening loses a
// session's permission mode.
describe("daemon overrides ownership", () => {
	let harness: ProcessHarness | undefined;
	let evidence: Record<string, unknown> = {};
	const scenarios: Record<string, unknown>[] = [];
	const observations = (): Observation[] =>
		harness && existsSync(join(harness.root, "daemon-overrides.ndjson"))
			? readAppendedText(join(harness.root, "daemon-overrides.ndjson"))
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Observation)
			: [];

	afterEach(async ({ task }) => {
		if (!harness) return;
		const fixture = harness;
		const calls = observations();
		try {
			await fixture.dispose();
			expect(fixture.remainingRunnerPids()).toEqual([]);
		} finally {
			const {
				marks: _marks,
				frames: _frames,
				logTail: _logTail,
				...cleanup
			} = fixture.proof();
			mkdirSync("test-results", { recursive: true });
			scenarios.push({
				name: task.name,
				result: task.result?.state,
				failures: task.result?.errors?.map(({ message }) => message),
				...evidence,
				calls,
				cleanup,
				remainingRunnerPids: fixture.remainingRunnerPids(),
			});
			writeFileSync(
				"test-results/82tn-10-5-daemon-overrides.json",
				JSON.stringify(
					{
						bead: "conduit-test-82tn.10.5",
						scenarios,
					},
					null,
					2,
				),
			);
			harness = undefined;
			evidence = {};
		}
	});

	it("shares live defaults across projects and keeps a session's permission mode across a project reopening", async () => {
		const fixture = ProcessHarness.create({
			restartProof: true,
			runnerLifecycle: { idleTimeoutMs: null },
		});
		harness = fixture;
		const control = join(fixture.root, "daemon-overrides-proof.json");
		writeFileSync(control, "{}");
		writeFileSync(join(fixture.root, "daemon-overrides.ndjson"), "");
		const projectB = join(fixture.root, "project-b");
		mkdirSync(projectB);
		await fixture.restart();
		await fixture.requestRpc({ _tag: "SaveProject", folders: [projectB] });
		const a = await fixture.connect();
		const b = await fixture.connect(undefined, undefined, "project-b");
		// Both projects are already open when A changes an in-memory default.
		await fixture.requestRpc({
			_tag: "SetAgent",
			slug: "process-test",
			agent: "daemon-default-agent",
		});
		const sessionB = await b.createSession("B uses A's new default");
		await b.preWarmSession(sessionB);
		const bDefault = observations().find(
			({ sessionId }) => sessionId === sessionB,
		);

		const sessionA = await a.createSession(
			"Overrides survive a project reopening",
		);
		void a
			.send(sessionA, "tool-long-overrides-replacement", 30_000)
			.catch(() => undefined);
		await vi.waitFor(
			async () => {
				expect(
					(await a.history(sessionA)).some((message) =>
						message.parts?.some(
							(part) =>
								part.type === "tool" && part.state?.["status"] === "running",
						),
					),
				).toBe(true);
			},
			{ timeout: 10_000 },
		);
		writeFileSync(control, JSON.stringify({ seedSession: sessionA }));
		await a.preWarmSession(sessionA);
		const before = observations()
			.filter(({ sessionId }) => sessionId === sessionA)
			.at(-1);
		expect(before?.permissionMode).toBe("full");

		const extra = join(fixture.root, "added-folder");
		mkdirSync(extra);
		const replacement = await fixture.requestRpc({
			_tag: "SaveProject",
			slug: "process-test",
			folders: [fixture.projectDir, extra],
		});
		expect(replacement.savedSlug).toBe("process-test");
		const browser = await fixture.connect(sessionA);
		await browser.preWarmSession(sessionA);
		const after = observations()
			.filter(({ sessionId }) => sessionId === sessionA)
			.at(-1);
		evidence = { sessionA, sessionB, bDefault, before, after };
		await fixture.requestRpc({
			_tag: "SaveProject",
			slug: "process-test",
			folders: [fixture.projectDir],
		});
		const finalBrowser = await fixture.connect(sessionA);
		await finalBrowser.preWarmSession(sessionA);
		const final = observations()
			.filter(({ sessionId }) => sessionId === sessionA)
			.at(-1);
		evidence = { ...evidence, final };
		expect.soft(bDefault?.defaultAgent).toBe("daemon-default-agent");
		expect.soft(after?.permissionMode).toBe("full");
		expect.soft(final?.permissionMode).toBe("full");
	}, 60_000);

	it("keeps two projects' native defaults separate, shares the saved conduit default and reloads it on restart", async () => {
		const fixture = ProcessHarness.create({
			dist: resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist"),
			foregroundCli: true,
			autoStartOpenCode: true,
		});
		harness = fixture;
		const projectB = join(fixture.root, "project-b");
		mkdirSync(projectB);
		for (const [directory, model] of [
			[fixture.projectDir, "model-a"],
			[projectB, "model-b"],
		] as const) {
			writeFileSync(
				join(directory, "opencode.json"),
				JSON.stringify({ model: `fake/${model}` }),
			);
		}
		writeFileSync(
			join(fixture.configDir, "fake-opencode-model-catalog.json"),
			JSON.stringify({
				all: [
					{
						id: "fake",
						name: "Fake",
						models: Object.fromEntries(
							["model-a", "model-b", "saved"].map((id) => [
								id,
								{ id, name: id, limit: { context: 128000, output: 4096 } },
							]),
						),
					},
				],
				default: { fake: "model-a" },
				connected: ["fake"],
			}),
		);
		await fixture.restart();
		await fixture.requestRpc({ _tag: "SaveProject", folders: [projectB] });
		const a = await fixture.connect();
		const b = await fixture.connect(undefined, undefined, "project-b");
		await a.startInstance(MANAGED_OPENCODE_ACCOUNT_ID);
		expect((await a.getModels(MANAGED_OPENCODE_ACCOUNT_ID)).active?.model).toBe(
			"model-a",
		);
		expect((await b.getModels(MANAGED_OPENCODE_ACCOUNT_ID)).active?.model).toBe(
			"model-b",
		);
		const aSnapshot = await fixture.connect();
		const bSnapshot = await fixture.connect(undefined, undefined, "project-b");
		const defaultRow = (browser: typeof a) =>
			browser.frames.find(
				({ message }) =>
					message["type"] === "project_setting" &&
					message["_tag"] === "defaultModel",
			)?.message;
		const nativeA = defaultRow(aSnapshot);
		const nativeB = defaultRow(bSnapshot);
		evidence = { nativeA, nativeB };
		expect.soft(nativeA).toMatchObject({ provider: "fake", model: "model-a" });
		expect.soft(nativeB).toMatchObject({ provider: "fake", model: "model-b" });
		await fixture.requestRpc({
			_tag: "SetDefaultModel",
			projectSlug: "process-test",
			provider: "fake",
			model: "saved",
		});
		const savedA = defaultRow(await fixture.connect());
		const savedB = defaultRow(
			await fixture.connect(undefined, undefined, "project-b"),
		);
		await fixture.terminate();
		await fixture.restart();
		const restartA = defaultRow(await fixture.connect());
		const restartB = defaultRow(
			await fixture.connect(undefined, undefined, "project-b"),
		);
		evidence = { nativeA, nativeB, savedA, savedB, restartA, restartB };
		for (const row of [savedA, savedB, restartA, restartB])
			expect.soft(row).toMatchObject({ provider: "fake", model: "saved" });
	}, 90_000);
});
