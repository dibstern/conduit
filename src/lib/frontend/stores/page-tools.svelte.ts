import type { PageToolsSettings } from "../../contracts/ws-rpc.js";

/** Each daemon frame replaces the bundled browser status whole. */
export const pageTools = $state({ settings: null as PageToolsSettings | null });
