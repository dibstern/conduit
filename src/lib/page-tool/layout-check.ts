// The Page Check's layout and legibility signals, measured in the settled page:
// elements wider than the frame, text below a legible size, and text without
// enough contrast against its background.

/** The report cap and the legibility thresholds, from page-constants. */
export interface LayoutCheckLimits {
	readonly maxEntries: number;
	readonly minTextPx: number;
	readonly textContrast: number;
	readonly largeTextContrast: number;
	readonly largeTextPx: number;
	readonly largeBoldTextPx: number;
	readonly boldWeight: number;
}

/**
 * Runs inside the page through page.evaluate, so it closes over nothing in
 * this module. Each list is in document order with one entry per selector, at
 * its worst, capped at maxEntries with the rest counted as dropped.
 */
export function checkLayoutAndLegibility(limits: LayoutCheckLimits) {
	type Rgba = readonly [number, number, number, number];
	type Found<T> = { entries: T[]; dropped: number };
	const capped = <T>(entries: T[]): Found<T> => ({
		entries: entries.slice(0, limits.maxEntries),
		dropped: Math.max(0, entries.length - limits.maxEntries),
	});
	const root = document.documentElement;
	const body = document.body;
	const canvas = new OffscreenCanvas(1, 1).getContext("2d", {
		willReadFrequently: true,
	});
	if (body === null || canvas === null)
		return {
			overflowingElements: capped([]),
			tinyText: capped([]),
			lowContrast: capped([]),
		};
	const frameWidth = root.clientWidth;

	const styles = new Map<Element, CSSStyleDeclaration>();
	const style = (element: Element) => {
		let computed = styles.get(element);
		if (computed === undefined) {
			computed = getComputedStyle(element);
			styles.set(element, computed);
		}
		return computed;
	};
	// html and body size and clip the page as a whole, so walks stop below them.
	const ancestry = function* (element: Element | null) {
		for (
			let node = element;
			node !== null && node !== body && node !== root;
			node = node.parentElement
		)
			yield node;
	};
	// The viewport takes html's overflow, or body's when html leaves its own
	// visible; hidden there, the frame never scrolls sideways.
	const viewport =
		style(root).overflowX === "visible" && style(root).overflowY === "visible"
			? style(body)
			: style(root);
	const viewportClipsX =
		viewport.overflowX === "hidden" || viewport.overflowX === "clip";

	const segment = (element: Element) =>
		element.id
			? `#${CSS.escape(element.id)}`
			: element.classList.length > 0
				? [...element.classList]
						.slice(0, 2)
						.map((name) => `.${CSS.escape(name)}`)
						.join("")
				: element.localName;
	/** The element's id or classes, else its tag under the nearest ancestor that has them. */
	const selectorOf = (element: Element) => {
		if (element.id || element.classList.length > 0) return segment(element);
		for (const ancestor of ancestry(element.parentElement))
			if (ancestor.id || ancestor.classList.length > 0)
				return `${segment(ancestor)} ${element.localName}`;
		return element.localName;
	};
	const textBox = (text: Node) => {
		const range = document.createRange();
		range.selectNodeContents(text);
		return range.getBoundingClientRect();
	};

	const overflowing = new Map<string, number>();
	if (!viewportClipsX && root.scrollWidth > frameWidth) {
		const culprits = new Set<Element>();
		// Content in a box that hides or scrolls its own overflow stays inside it.
		const contained = (element: Element) =>
			[...ancestry(element)].some(
				(node) => culprits.has(node) || style(node).overflowX !== "visible",
			);
		const report = (element: Element, right: number) => {
			const px = Math.round(right + scrollX - frameWidth);
			if (px < 1) return;
			culprits.add(element);
			const selector = selectorOf(element);
			overflowing.set(selector, Math.max(overflowing.get(selector) ?? 0, px));
		};
		const nodes = document.createTreeWalker(
			body,
			NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
		);
		for (let node = nodes.nextNode(); node !== null; node = nodes.nextNode()) {
			const parent = node.parentElement;
			if (parent === null) continue;
			// An element too wide for the frame, or text running past it.
			if (node instanceof Element) {
				if (!contained(parent))
					report(node, node.getBoundingClientRect().right);
			} else if (/\S/.test(node.nodeValue ?? "") && !contained(parent))
				report(parent, textBox(node).right);
		}
		// Whatever widened the page escaped every box measured, like an
		// absolutely positioned element that its clipping ancestor does not contain.
		if (overflowing.size === 0)
			overflowing.set("html", root.scrollWidth - frameWidth);
	}

	const colours = new Map<string, Rgba>();
	/** Any CSS colour as sRGB; one a canvas cannot paint, like none, is transparent. */
	const rgba = (css: string): Rgba => {
		let colour = colours.get(css);
		if (colour === undefined) {
			canvas.clearRect(0, 0, 1, 1);
			canvas.fillStyle = "transparent";
			canvas.fillStyle = css;
			canvas.fillRect(0, 0, 1, 1);
			const [r = 0, g = 0, b = 0, a = 0] = canvas.getImageData(0, 0, 1, 1).data;
			colour = [r, g, b, a / 255];
			colours.set(css, colour);
		}
		return colour;
	};
	const faded = ([r, g, b, a]: Rgba, opacity: number): Rgba => [
		r,
		g,
		b,
		a * opacity,
	];
	/** Source over, in straight alpha; exact once either colour is opaque. */
	const over = ([r, g, b, a]: Rgba, [R, G, B, A]: Rgba): Rgba => {
		const alpha = 1 - (1 - a) * (1 - A);
		const mix = (top: number, under: number) =>
			alpha === 0 ? 0 : (top * a + under * A * (1 - a)) / alpha;
		return [mix(r, R), mix(g, G), mix(b, B), alpha];
	};
	const luminance = ([r, g, b]: Rgba) => {
		const linear = (channel: number) => {
			const c = channel / 255;
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
	};

	/** The text's box if any of it shows: not hidden, clipped away, or past the page's top or left edge. */
	const shownBox = (text: Node, element: Element) => {
		if (
			!element.checkVisibility({
				opacityProperty: true,
				visibilityProperty: true,
			})
		)
			return undefined;
		const box = textBox(text);
		let { left, top, right, bottom } = box;
		for (const node of ancestry(element)) {
			const { overflowX, overflowY, clip, clipPath, position } = style(node);
			// A clip-path's shape is not measured, so text under one is skipped.
			if (
				clipPath !== "none" ||
				(clip !== "auto" && (position === "absolute" || position === "fixed"))
			)
				return undefined;
			if (overflowX === "visible" && overflowY === "visible") continue;
			const edges = node.getBoundingClientRect();
			if (overflowX !== "visible") {
				left = Math.max(left, edges.left);
				right = Math.min(right, edges.right);
			}
			if (overflowY !== "visible") {
				top = Math.max(top, edges.top);
				bottom = Math.min(bottom, edges.bottom);
			}
		}
		left = Math.max(left, -scrollX);
		top = Math.max(top, -scrollY);
		if (viewportClipsX) right = Math.min(right, frameWidth - scrollX);
		// Visually hidden text keeps a 1 px box.
		return right - left > 1 && bottom - top > 1 ? box : undefined;
	};

	/** The rendered size: SVG text scales with its viewBox and transforms. */
	const fontPx = (element: Element) => {
		const size = Number.parseFloat(style(element).fontSize);
		const matrix =
			element instanceof SVGGraphicsElement ? element.getScreenCTM() : null;
		return matrix ? size * Math.hypot(matrix.c, matrix.d) : size;
	};

	/**
	 * The fills of the shapes drawn under SVG text, bottom first. Only a shape
	 * covering all of the text is one colour behind it, so one covering part of
	 * it, painted with a gradient, pattern or image, drawn through a filter or
	 * blend mode, or sharing a translucent group with another, leaves it
	 * unresolved.
	 */
	const shapesUnder = (element: SVGElement, box: DOMRect) => {
		const fills: Rgba[] = [];
		const fadedGroups = new Set<Element>();
		const shapes =
			element.ownerSVGElement?.querySelectorAll(
				"rect, circle, ellipse, polygon, path, image, use, foreignObject",
			) ?? [];
		for (const shape of shapes) {
			if (
				!(
					shape.compareDocumentPosition(element) &
					Node.DOCUMENT_POSITION_FOLLOWING
				)
			)
				break;
			const edges = shape.getBoundingClientRect();
			const overlaps =
				edges.left < box.right &&
				edges.right > box.left &&
				edges.top < box.bottom &&
				edges.bottom > box.top;
			if (
				!overlaps ||
				!shape.checkVisibility({
					opacityProperty: true,
					visibilityProperty: true,
				})
			)
				continue;
			const { fill, fillOpacity } = style(shape);
			if (fill === "none") continue;
			const covers =
				edges.left <= box.left &&
				edges.top <= box.top &&
				edges.right >= box.right &&
				edges.bottom >= box.bottom;
			if (
				!covers ||
				!(shape instanceof SVGGeometryElement) ||
				fill.startsWith("url(")
			)
				return undefined;
			// The shape's groups up to the one it shares with the text, whose
			// effects reach both and are weighed with the text's ancestors.
			let alpha = Number.parseFloat(fillOpacity);
			for (
				let node: Element | null = shape;
				node !== null && !node.contains(element);
				node = node.parentElement
			) {
				const effects = style(node);
				if (effects.filter !== "none" || effects.mixBlendMode !== "normal")
					return undefined;
				const opacity = Number.parseFloat(effects.opacity);
				// A translucent group fades its shapes once, after drawing them
				// together, so it can stand in for one shape's opacity only.
				if (opacity < 1 && node !== shape) {
					if (fadedGroups.has(node)) return undefined;
					fadedGroups.add(node);
				}
				alpha *= opacity;
			}
			fills.push(faded(rgba(fill), alpha));
		}
		return fills;
	};

	/**
	 * The text's colour and its background's as drawn: over the shapes under SVG
	 * text, then the backgrounds of its ancestors, through any opacity on the
	 * way. When that background is not one colour the text is skipped rather
	 * than guessed at: an image or gradient showing through, a filter or blend
	 * mode, a partly covering SVG shape, or the browser's own canvas behind a
	 * transparent root. Content that is not an ancestor, like a positioned
	 * sibling under the text, goes unseen.
	 */
	const drawn = (element: Element, colour: Rgba, box: DOMRect) => {
		let text = colour;
		let back: Rgba = [0, 0, 0, 0];
		if (element instanceof SVGElement) {
			const fills = shapesUnder(element, box);
			if (fills === undefined) return undefined;
			for (const fill of fills.reverse()) {
				text = over(text, fill);
				back = over(back, fill);
			}
		}
		for (
			let node: Element | null = element;
			node !== null;
			node = node.parentElement
		) {
			const computed = style(node);
			if (
				computed.filter !== "none" ||
				computed.backdropFilter !== "none" ||
				computed.mixBlendMode !== "normal"
			)
				return undefined;
			if (back[3] < 1 && computed.backgroundImage !== "none") return undefined;
			const fill = rgba(computed.backgroundColor);
			text = over(text, fill);
			back = over(back, fill);
			const opacity = Number.parseFloat(computed.opacity);
			if (opacity < 1) {
				text = faded(text, opacity);
				back = faded(back, opacity);
			}
		}
		return back[3] < 1 ? undefined : { text, back };
	};

	const tiny = new Map<string, number>();
	const lowContrast = new Map<string, { ratio: number; needs: number }>();
	const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
		const element = node.parentElement;
		if (element === null || !/\S/.test(node.nodeValue ?? "")) continue;
		const box = shownBox(node, element);
		if (box === undefined) continue;
		const computed = style(element);
		const svg = element instanceof SVGElement;
		const paint = svg
			? computed.fill
			: computed.getPropertyValue("-webkit-text-fill-color");
		const gradient = paint.startsWith("url(");
		const colour = faded(
			rgba(paint),
			svg ? Number.parseFloat(computed.fillOpacity) : 1,
		);
		// Transparent text, like gradient text clipped to its background.
		if (!gradient && colour[3] === 0) continue;
		const px = fontPx(element);
		const selector = selectorOf(element);
		// Floored, so a reported size or ratio never reads as the threshold it missed.
		if (px < limits.minTextPx)
			tiny.set(
				selector,
				Math.min(tiny.get(selector) ?? px, Math.floor(px * 10) / 10),
			);
		const pair = gradient ? undefined : drawn(element, colour, box);
		if (pair === undefined) continue;
		const [text, back] = [luminance(pair.text), luminance(pair.back)];
		const ratio = (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
		const large =
			px >= limits.largeTextPx ||
			(px >= limits.largeBoldTextPx &&
				Number.parseFloat(computed.fontWeight) >= limits.boldWeight);
		const needs = large ? limits.largeTextContrast : limits.textContrast;
		const worst = lowContrast.get(selector);
		if (
			ratio < needs &&
			(worst === undefined || ratio / needs < worst.ratio / worst.needs)
		)
			lowContrast.set(selector, { ratio: Math.floor(ratio * 10) / 10, needs });
	}

	return {
		overflowingElements: capped(
			[...overflowing].map(([selector, overflowPx]) => ({
				selector,
				overflowPx,
			})),
		),
		tinyText: capped([...tiny].map(([selector, px]) => ({ selector, px }))),
		lowContrast: capped(
			[...lowContrast].map(([selector, found]) => ({ selector, ...found })),
		),
	};
}
