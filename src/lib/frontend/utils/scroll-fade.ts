import type { Attachment } from "svelte/attachments";

/** A fade's size: the distance to its edge, capped at 24px; a pixel or less is none. */
const fade = (distance: number) => (distance <= 1 ? 0 : Math.min(24, distance));

/** No mask with nothing to fade: it would also clip focus rings at the box's edge. */
const mask = (top: number, bottom: number) =>
	top + bottom > 0
		? "linear-gradient(to bottom, transparent, black var(--fade-top), black calc(100% - var(--fade-bottom)), transparent)"
		: "";

/**
 * Fade a scroll box's edges where there is more to see: the top by the
 * distance scrolled, the bottom by the distance left, so a fade shrinks to
 * nothing as its edge arrives. The only writer of the sizes.
 */
export const scrollFade: Attachment<HTMLElement> = (node) => {
	const update = () => {
		const top = fade(node.scrollTop);
		const bottom = fade(node.scrollHeight - node.clientHeight - node.scrollTop);
		node.style.setProperty("--fade-top", `${top}px`);
		node.style.setProperty("--fade-bottom", `${bottom}px`);
		node.style.maskImage = mask(top, bottom);
	};
	// The box's own size, and its content's: either moves the distance left.
	const resize = new ResizeObserver(update);
	for (const box of [node, ...node.children]) resize.observe(box);
	node.addEventListener("scroll", update, { passive: true });
	update();
	return () => {
		resize.disconnect();
		node.removeEventListener("scroll", update);
	};
};
