// Verifies that browser RPC requests reach their handlers through /rpc.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";

describe("Integration: WS Handler Coverage", () => {
	let harness: DaemonProject;

	beforeAll(async () => {
		harness = await createDaemonProject();
	}, 30_000);

	afterAll(async () => {
		if (harness) await harness.stop();
	});

	it("GetProjects RPC returns project list", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		client.clearReceived();

		const result = await client.getProjects();
		expect(Array.isArray(result.projects)).toBe(true);
		expect(result).not.toHaveProperty("current");
		await client.close();
	});

	it("GetFileTree RPC returns tree entries", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		client.clearReceived();

		const result = await client.getFileTree();
		expect(Array.isArray(result.entries)).toBe(true);
		expect(result.entries.length).toBeGreaterThan(0);
		await client.close();
	});

	it("SwitchAgent RPC does not error", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();
		client.clearReceived();

		await expect(client.switchAgent("code")).resolves.toBeUndefined();
		await client.close();
	});

	it("SwitchModel RPC records the session's model", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();

		harness.mock.setExactResponse("GET", "/provider", 200, {
			all: [
				{
					id: "test-provider",
					name: "Test provider",
					models: {
						"test-model": {
							id: "test-model",
							name: "Test model",
							limit: { context: 200_000, output: 8_192 },
						},
					},
				},
			],
			default: { "test-provider": "test-model" },
			connected: ["test-provider"],
		});
		await client.switchModel("test-model", "test-provider");
		const { active } = await client.getModels();
		expect(active).toEqual({ model: "test-model", provider: "test-provider" });
		await client.close();
	});
});
