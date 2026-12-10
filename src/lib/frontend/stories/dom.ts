/** DOM steps that story `play` functions share. */

/** Drop focus, so a captured story shows no focus ring. */
export function blurActive(document: Document): void {
	(document.activeElement as HTMLElement | null)?.blur();
}

/** A play step could not find something it needs. */
class MissingFromStory extends Error {}

/** The value, or a thrown error naming what the story could not find. */
export function required<T>(value: T | null | undefined, what: string): T {
	if (value == null) throw new MissingFromStory(`${what} is missing`);
	return value;
}

/** Run an assertion over each item in order. */
export async function expectEach<T>(
	items: ArrayLike<T>,
	check: (item: T) => Promise<void> | void,
): Promise<void> {
	for (const item of Array.from(items)) await check(item);
}
