// Failure modes: a card inserts into or removes from another session's draft;
// a reference reaches a composer that has unmounted; a newer composer is
// dropped by an older one's cleanup.
import { describe, expect, it, vi } from "vitest";
import {
	insertComposerReference,
	provideComposerDraft,
	removeComposerReference,
} from "../../../src/lib/frontend/components/input/composer-reference.svelte.js";

const reference = { kind: "recap-excerpt", text: "Quoted" } as const;

function mount(sessionId: string) {
	const composer = {
		sessionId: () => sessionId,
		draft: () => "",
		insert: vi.fn(),
		remove: vi.fn(),
	};
	return { composer, unmount: provideComposerDraft(composer) };
}

describe("composer references from cards", () => {
	it("edits only the open session's draft, and nothing once it unmounts", () => {
		const { composer, unmount } = mount("ses_open");
		insertComposerReference(reference, "ses_other");
		removeComposerReference("ses_other", 4);
		expect(composer.insert).not.toHaveBeenCalled();
		expect(composer.remove).not.toHaveBeenCalled();
		insertComposerReference(reference, "ses_open");
		removeComposerReference("ses_open", 4);
		expect(composer.insert).toHaveBeenCalledWith(reference);
		expect(composer.remove).toHaveBeenCalledWith(4);
		unmount();
		insertComposerReference(reference, "ses_open");
		removeComposerReference("ses_open", 4);
		expect(composer.insert).toHaveBeenCalledTimes(1);
		expect(composer.remove).toHaveBeenCalledTimes(1);
	});

	it("keeps the newer composer when an older one unmounts late", () => {
		const older = mount("ses_open");
		const newer = mount("ses_open");
		older.unmount();
		insertComposerReference(reference, "ses_open");
		expect(newer.composer.insert).toHaveBeenCalledWith(reference);
		expect(older.composer.insert).not.toHaveBeenCalled();
		newer.unmount();
	});
});
