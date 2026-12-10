/** Style #storybook-root for one story; the returned cleanup clears it. */
export function styleStoryRoot(style: string): () => void {
	const root = document.getElementById("storybook-root");
	if (!root) return () => {};
	root.setAttribute("style", style);
	return () => root.removeAttribute("style");
}
