/**
 * Hides background content from assistive technology while a modal boundary is
 * active. Live portaled overlays register an exemption so menus, popovers, and
 * dialogs remain interactive even when they mount in a sibling body branch.
 */
interface BackgroundState {
	element: Element;
	inert: boolean | undefined;
	inertAttribute: string | null;
	ariaHidden: string | null;
}

const activeBoundaryNodes = new Map<HTMLElement, number>();
const activeOverlayNodes = new Map<HTMLElement, number>();
const openSurfaces = new Map<() => void, number>();
const backgroundStates = new Map<Element, BackgroundState>();
let registrationSequence = 0;
let backgroundObserver: MutationObserver | undefined;

function restoreBackground(state: BackgroundState) {
	if (state.element instanceof HTMLElement && state.inert !== undefined) {
		state.element.inert = state.inert;
	}
	if (state.inertAttribute === null) {
		state.element.removeAttribute("inert");
	} else {
		state.element.setAttribute("inert", state.inertAttribute);
	}
	if (state.ariaHidden === null) {
		state.element.removeAttribute("aria-hidden");
	} else {
		state.element.setAttribute("aria-hidden", state.ariaHidden);
	}
}

/** Every boundary, plus the overlays registered after the latest one. */
function liveRoots(): Set<HTMLElement> {
	const latestBoundary = Math.max(0, ...activeBoundaryNodes.values());
	const roots = new Set(activeBoundaryNodes.keys());
	for (const [overlay, sequence] of activeOverlayNodes) {
		if (sequence > latestBoundary) roots.add(overlay);
	}
	return roots;
}

/** Inline overlays must not hide other content within their live owner. */
function insideLiveOwner(root: HTMLElement, roots: Set<HTMLElement>) {
	return (
		activeBoundaryNodes.has(root) === false &&
		Array.from(roots).some((other) => other !== root && other.contains(root))
	);
}

function siblingsOffLivePaths(
	current: Element,
	parent: Element,
	roots: Set<HTMLElement>,
) {
	return Array.from(parent.children).filter(
		(sibling) =>
			sibling !== current &&
			Array.from(roots).every((root) => sibling.contains(root) === false),
	);
}

/** Adds every sibling along root's path to body that holds no live root. */
function collectBackground(
	root: HTMLElement,
	roots: Set<HTMLElement>,
	background: Set<Element>,
) {
	let current: Element = root;
	while (current.parentElement) {
		const parent = current.parentElement;
		for (const sibling of siblingsOffLivePaths(current, parent, roots)) {
			background.add(sibling);
		}
		if (parent === document.body) break;
		current = parent;
	}
}

function computeBackground(): Set<Element> {
	const background = new Set<Element>();
	if (activeBoundaryNodes.size === 0) return background;
	const roots = liveRoots();
	for (const root of roots) {
		if (!insideLiveOwner(root, roots))
			collectBackground(root, roots, background);
	}
	return background;
}

function hideBackground(element: Element) {
	if (backgroundStates.has(element)) return;
	backgroundStates.set(element, {
		element,
		inert: element instanceof HTMLElement ? element.inert : undefined,
		inertAttribute: element.getAttribute("inert"),
		ariaHidden: element.getAttribute("aria-hidden"),
	});
	if (element instanceof HTMLElement) element.inert = true;
	element.setAttribute("inert", "");
	element.setAttribute("aria-hidden", "true");
}

function syncBackground() {
	const background = computeBackground();
	for (const element of background) hideBackground(element);

	// Restore anything that dropped out of the freshly computed background.
	// This covers live-overlay registration and shrinking nested-boundary sets.
	for (const [element, state] of backgroundStates) {
		if (background.has(element)) continue;
		restoreBackground(state);
		backgroundStates.delete(element);
	}
}

function restoreAllBackground() {
	for (const state of Array.from(backgroundStates.values()).reverse()) {
		restoreBackground(state);
	}
	backgroundStates.clear();
}

/** Registers an open menu/popover until it closes or its component is destroyed. */
export function registerOpenSurface(close: () => void): () => void {
	openSurfaces.set(close, ++registrationSequence);
	return () => {
		openSurfaces.delete(close);
	};
}

/** Registers overlay content exempt from boundaries opened before it. */
export function exemptFromBackgroundInert(node: HTMLElement): {
	destroy(): void;
} {
	activeOverlayNodes.set(node, ++registrationSequence);
	syncBackground();

	return {
		destroy() {
			activeOverlayNodes.delete(node);
			if (activeBoundaryNodes.size > 0) syncBackground();
		},
	};
}

function closeSurfacesOpenedBefore(sequence: number) {
	for (const [close, openedAt] of Array.from(openSurfaces)) {
		if (openedAt < sequence) close();
	}
}

function observeBackground() {
	if (backgroundObserver) return;
	backgroundObserver = new MutationObserver(syncBackground);
	backgroundObserver.observe(document.body, {
		childList: true,
		subtree: true,
	});
}

function activateBoundary(node: HTMLElement) {
	const sequence = ++registrationSequence;
	activeBoundaryNodes.set(node, sequence);
	closeSurfacesOpenedBefore(sequence);
	observeBackground();
	syncBackground();
}

function deactivateBoundary(node: HTMLElement) {
	activeBoundaryNodes.delete(node);
	if (activeBoundaryNodes.size > 0) {
		syncBackground();
		return;
	}
	backgroundObserver?.disconnect();
	backgroundObserver = undefined;
	restoreAllBackground();
}

export function backgroundInert(
	node: HTMLElement,
	initialEnabled = true,
): {
	update(enabled?: boolean): void;
	destroy(): void;
} {
	let active = false;
	const setActive = (enabled: boolean) => {
		if (enabled === active) return;
		active = enabled;
		if (enabled) activateBoundary(node);
		else deactivateBoundary(node);
	};

	setActive(initialEnabled);

	return {
		update(enabled = true) {
			setActive(enabled);
		},
		destroy() {
			setActive(false);
		},
	};
}
