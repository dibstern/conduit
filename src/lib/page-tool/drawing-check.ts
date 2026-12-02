// The Page Check's drawing signals, read from the settled page: canvases and
// SVGs that show nothing, and fonts that failed to load.

/**
 * Runs inside the page through page.evaluate, so it closes over nothing in
 * this module. Canvases and SVGs are in document order with one entry per
 * selector, fonts in the page's order with one entry per family; each list is
 * capped at maxEntries with the rest counted as dropped.
 */
export function checkDrawing(maxEntries: number) {
	const capped = <T>(entries: T[]) => ({
		entries: entries.slice(0, maxEntries),
		dropped: Math.max(0, entries.length - maxEntries),
	});
	const segment = (element: Element) =>
		element.id
			? `#${CSS.escape(element.id)}`
			: element.classList.length > 0
				? [...element.classList]
						.slice(0, 2)
						.map((name) => `.${CSS.escape(name)}`)
						.join("")
				: element.localName;
	/** As the layout check names it: its id or classes, else its tag under the nearest ancestor below body that has them. */
	const selectorOf = (element: Element) => {
		for (
			let node: Element | null = element;
			node !== null &&
			node !== document.body &&
			node !== document.documentElement;
			node = node.parentElement
		)
			if (node.id || node.classList.length > 0)
				return node === element
					? segment(node)
					: `${segment(node)} ${element.localName}`;
		return element.localName;
	};
	const shows = (element: Element) => {
		const { width, height } = element.getBoundingClientRect();
		return (
			width > 0 &&
			height > 0 &&
			element.checkVisibility({
				opacityProperty: true,
				visibilityProperty: true,
			})
		);
	};

	/**
	 * Every pixel one colour: never drawn on, or filled and nothing more. Only a
	 * 2D canvas reads back, so WebGL, bitmap and offscreen canvases, and those a
	 * cross-origin image tainted, are skipped. A canvas with no context yet gets
	 * a 2D one, which is blank.
	 */
	const blank = (canvas: HTMLCanvasElement) => {
		try {
			const context = canvas.getContext("2d");
			if (context === null || canvas.width === 0 || canvas.height === 0)
				return false;
			// A strip of about a million pixels at a time, so a large canvas never
			// needs one large buffer.
			const rows = Math.max(1, Math.floor(2 ** 20 / canvas.width));
			let first: number | undefined;
			for (let y = 0; y < canvas.height; y += rows) {
				const strip = context.getImageData(
					0,
					y,
					canvas.width,
					Math.min(rows, canvas.height - y),
				);
				const pixels = new Uint32Array(strip.data.buffer);
				first ??= pixels[0];
				for (const pixel of pixels) if (pixel !== first) return false;
			}
			return true;
		} catch {
			return false;
		}
	};

	/** A fill or stroke that shows: some paint, neither a transparent colour nor at zero opacity. */
	const shown = (paint: string, opacity: string) =>
		paint !== "none" &&
		!/^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(paint) &&
		Number.parseFloat(opacity) > 0;
	/**
	 * Something visible with extent outside definitions: an image, a resolved
	 * <use>, or a shape or text with a shown stroke of some width, or a shown
	 * fill over some area.
	 */
	const paints = (element: SVGGraphicsElement) => {
		if (
			element.closest("defs, symbol, clipPath, mask, marker, pattern") !==
				null ||
			!element.checkVisibility({
				opacityProperty: true,
				visibilityProperty: true,
			})
		)
			return false;
		const { width, height } = element.getBBox();
		if (width === 0 && height === 0) return false;
		if (["image", "use", "foreignObject"].includes(element.localName))
			return true;
		const style = getComputedStyle(element);
		return (
			(shown(style.stroke, style.strokeOpacity) &&
				Number.parseFloat(style.strokeWidth) > 0) ||
			(shown(style.fill, style.fillOpacity) &&
				element.localName !== "line" &&
				width > 0 &&
				height > 0)
		);
	};
	/** Nothing inside it paints: no elements, only empty groups, or only geometry that is hidden or has no shown paint. */
	const empty = (svg: SVGSVGElement) => {
		try {
			return ![
				...svg.querySelectorAll<SVGGraphicsElement>(
					"path, rect, circle, ellipse, line, polyline, polygon, text, image, use, foreignObject",
				),
			].some(paints);
		} catch {
			return false;
		}
	};

	const blankCanvases = new Set<string>();
	for (const canvas of document.querySelectorAll("canvas"))
		if (shows(canvas) && blank(canvas)) blankCanvases.add(selectorOf(canvas));
	const emptySvgs = new Set<string>();
	// Only outermost SVGs: a nested one draws inside its parent's box.
	for (const svg of document.querySelectorAll("svg"))
		if (svg.ownerSVGElement === null && shows(svg) && empty(svg))
			emptySvgs.add(selectorOf(svg));
	// A face the page declares but never uses is never loaded, so never fails.
	const failedFonts = new Set<string>();
	for (const face of document.fonts)
		if (face.status === "error")
			failedFonts.add(face.family.replace(/^(["'])(.*)\1$/, "$2"));

	return {
		blankCanvases: capped([...blankCanvases].map((selector) => ({ selector }))),
		emptySvgs: capped([...emptySvgs].map((selector) => ({ selector }))),
		failedFonts: capped([...failedFonts].map((family) => ({ family }))),
	};
}
