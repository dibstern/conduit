import { mount } from "svelte";
import FormalChartsPage from "./pages/FormalChartsPage.svelte";
import { initTheme } from "./stores/theme.svelte.js";

initTheme();
mount(FormalChartsPage, { target: document.body });
