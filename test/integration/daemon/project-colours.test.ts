/*
 * Failure cases for saved project colours:
 * - A project saved before colours existed gets a colour other than the one
 *   its old list position showed, including past the old six-colour cycle.
 * - A new project repeats a colour while another palette colour is unused.
 * - A save that omits the colour drops it; a custom hue does not round-trip.
 * - An out-of-range hue is accepted.
 * - Colours are recomputed from recency on restart instead of read back, so
 *   using a project recolours the others.
 * Browser-only failure cases are covered by project-colours.spec.ts.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectColor } from "../../../src/lib/contracts/project-color.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

type PersistedProject = {
	slug: string;
	color?: ProjectColor;
	lastUsed?: number;
};

describe("Saved project colours through the built daemon", () => {
	let harness: ProcessHarness | undefined;
	const steps: Record<string, Record<string, ProjectColor | undefined>> = {};

	afterEach(async ({ task }) => {
		if (!harness) return;
		const fixture = harness;
		harness = undefined;
		const root = realpathSync(fixture.root);
		try {
			await fixture.dispose();
			expect(fixture.remainingRunnerPids()).toEqual([]);
		} finally {
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/project-colours.json",
				`${JSON.stringify(
					{
						steps,
						result: task.result?.state,
						errors: task.result?.errors?.map(({ message }) => message) ?? [],
					},
					null,
					2,
				)
					.replaceAll(root, "<root>")
					.replaceAll(fixture.root, "<root>")}\n`,
			);
		}
	});

	it("keeps legacy colours, gives new projects the least-used one, and reads colours back after restart", async () => {
		harness = ProcessHarness.create();
		const fixture = harness;
		const config = join(fixture.configDir, "daemon.json");
		const socket = join(fixture.configDir, "relay.sock");
		const snapshot = async (step: string) => {
			const { projects } = await sendRpcRequest(socket, {
				_tag: "GetProjects",
			});
			steps[step] = Object.fromEntries(
				projects.map(({ slug, color }) => [slug, color]),
			);
			return steps[step];
		};
		const rewrite = (edit: (project: PersistedProject) => PersistedProject) => {
			const persisted = JSON.parse(readFileSync(config, "utf8")) as {
				projects: PersistedProject[];
			};
			writeFileSync(
				config,
				JSON.stringify({
					...persisted,
					projects: persisted.projects.map(edit),
				}),
			);
		};
		const add = async (title: string) => {
			const folder = join(fixture.root, title);
			mkdirSync(folder);
			const { savedSlug } = await sendRpcRequest(socket, {
				_tag: "SaveProject",
				title,
				folders: [folder],
			});
			return savedSlug;
		};

		await fixture.restart({ startupTimeoutMs: 120_000 });
		const alpha = await add("alpha");
		const beta = await add("beta");
		const gamma = await add("gamma");
		const delta = await add("delta");
		const epsilon = await add("epsilon");
		const zeta = await add("zeta");
		expect(await snapshot("added")).toEqual({
			"process-test": "violet",
			[alpha]: "orange",
			[beta]: "teal",
			[gamma]: "pink",
			[delta]: "blue",
			[epsilon]: "amber",
			[zeta]: "lime",
		});

		await sendRpcRequest(socket, {
			_tag: "SaveProject",
			slug: alpha,
			folders: [join(fixture.root, "alpha")],
			color: 200,
		});
		await sendRpcRequest(socket, {
			_tag: "SaveProject",
			slug: alpha,
			title: "Alpha renamed",
			folders: [join(fixture.root, "alpha")],
		});
		expect((await snapshot("custom-hue-kept"))[alpha]).toBe(200);
		await expect(
			sendRpcRequest(socket, {
				_tag: "SaveProject",
				slug: alpha,
				folders: [join(fixture.root, "alpha")],
				color: 400,
			}),
		).rejects.toThrow();

		// Legacy config: no colours, and the old sidebar cycled six colours by
		// recency, so the seventh project showed violet again.
		await fixture.shutdown();
		const recency = [beta, "process-test", alpha, gamma, delta, epsilon, zeta];
		rewrite(({ color: _color, ...project }) => ({
			...project,
			lastUsed: 3_000 - recency.indexOf(project.slug),
		}));
		await fixture.restart({ startupTimeoutMs: 120_000 });
		const legacy = {
			[beta]: "violet",
			"process-test": "orange",
			[alpha]: "teal",
			[gamma]: "pink",
			[delta]: "blue",
			[epsilon]: "amber",
			[zeta]: "violet",
		};
		expect(await snapshot("legacy-backfill")).toEqual(legacy);

		// Any save writes the backfilled colours; recency changing afterwards
		// must not move them.
		await sendRpcRequest(socket, {
			_tag: "SaveProject",
			slug: beta,
			title: "Beta renamed",
			folders: [join(fixture.root, "beta")],
		});
		await fixture.shutdown();
		rewrite((project) => ({
			...project,
			lastUsed: project.slug === alpha ? 9_000 : 1_000,
		}));
		await fixture.restart({ startupTimeoutMs: 120_000 });
		expect(await snapshot("after-recency-change")).toEqual(legacy);
	});
});
