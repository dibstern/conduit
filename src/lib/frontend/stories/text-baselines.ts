/** The baseline y of each leaf span or time with text under `root`, so a story can
 * check mixed fonts in one line share a baseline rather than a box centre. */
export const textBaselines = (root: Element): number[] =>
	[...root.querySelectorAll("span, time")]
		.filter((el) => el.childElementCount === 0 && el.textContent.trim())
		.map((el) => {
			const mark = el.ownerDocument.createElement("span");
			mark.style.cssText = "display:inline-block;width:0;height:0";
			el.append(mark);
			const y = mark.getBoundingClientRect().top;
			mark.remove();
			return y;
		});
