// Findings view: the FeedGrants chart labels plus whether you have already
// switched sessions, so a bug loop shows that no further switch is coming.
import * as base from "./feed-grants.view.mjs";

export const title = base.title;
export const colors = base.colors;
export const group = base.group;
export const step = base.step;
export const state = (v) =>
	`${base.state(v)}${v.switches > 0 ? " (after your last switch)" : ""}`;
