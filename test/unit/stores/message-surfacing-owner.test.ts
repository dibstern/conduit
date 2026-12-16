// @vitest-environment jsdom
// A save lands while a reconnect's read is still in flight. The read started
// first, so it carries the older value; it must not land over the save, and
// the field the save left alone still shows what the read brought.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CategorySet,
	DEFAULT_CATEGORY_SET,
} from "../../../src/lib/contracts/category-set.js";
import {
	DEFAULT_MESSAGE_SURFACING_SETTINGS,
	type MessageSurfacingStatus,
} from "../../../src/lib/contracts/message-surfacing.js";
import {
	loadMessageSurfacing,
	messageSurfacing,
	replaceCategorySet,
	updateMessageSurfacing,
} from "../../../src/lib/frontend/stores/message-surfacing.svelte.js";

const server = vi.hoisted(() => ({
	release: () => {},
	status: undefined as unknown,
	categorySet: undefined as unknown,
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: (tag: string) => {
		// The read answers with what the server held when it was asked.
		const read = { status: server.status, categorySet: server.categorySet };
		if (tag === "GetMessageSurfacing" || tag === "GetCategorySet")
			return new Promise((resolve) => {
				const release = server.release;
				server.release = () => {
					release();
					resolve(
						tag === "GetMessageSurfacing" ? read.status : read.categorySet,
					);
				};
			});
		return Promise.resolve(
			tag === "UpdateMessageSurfacing" ? server.status : server.categorySet,
		);
	},
}));

const status = (
	defaultLevel: MessageSurfacingStatus["defaultLevel"],
): MessageSurfacingStatus => ({
	...DEFAULT_MESSAGE_SURFACING_SETTINGS,
	defaultLevel,
	active: false,
	key: { source: "none", rejected: false },
});
const categories = (version: number): CategorySet => ({
	...DEFAULT_CATEGORY_SET,
	version,
});

beforeEach(() => {
	server.release = () => {};
	server.status = status("balanced");
	server.categorySet = categories(1);
});

describe("message surfacing has one writer", () => {
	it("keeps a saved setting over an older read", async () => {
		server.categorySet = categories(5);
		const read = loadMessageSurfacing();
		server.status = status("all");
		await updateMessageSurfacing({ defaultLevel: "all" });
		server.release();
		await read;

		expect(messageSurfacing.status.defaultLevel).toBe("all");
		expect(messageSurfacing.categorySet.version).toBe(5);
	});

	it("keeps a saved category set over an older read", async () => {
		server.status = status("key");
		const read = loadMessageSurfacing();
		server.categorySet = categories(2);
		await replaceCategorySet({
			expectedVersion: 1,
			nextSet: { categories: DEFAULT_CATEGORY_SET.categories },
		});
		server.release();
		await read;

		expect(messageSurfacing.categorySet.version).toBe(2);
		expect(messageSurfacing.status.defaultLevel).toBe("key");
	});
});
