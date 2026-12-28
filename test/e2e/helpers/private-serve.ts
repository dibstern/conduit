import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { Effect } from "effect";
import { hashPin } from "../../../src/lib/auth.js";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import type { ReplayHarness } from "./e2e-harness.js";

export const liveServe = process.env["CONDUIT_TEST_TAILNET"] === "serve";
function tailscale(...args: string[]) {
	return execFileSync("tailscale", args, {
		encoding: "utf8",
		timeout: 15000,
		stdio: "pipe",
	});
}
function status() {
	return JSON.parse(tailscale("serve", "status", "--json")) as {
		TCP?: Record<string, { HTTPS?: boolean }>;
		Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
		AllowFunnel?: Record<string, boolean>;
	};
}

export async function privateServe(harness: ReplayHarness) {
	const port = harness.appPort;
	const before = status();
	const { Self, CertDomains, BackendState } = JSON.parse(
		tailscale("status", "--json"),
	) as {
		Self: { DNSName: string };
		CertDomains?: string[];
		BackendState: string;
	};
	const dns = Self.DNSName.replace(/\.$/, "");
	const host = `${dns}:${port}`;
	if (
		BackendState !== "Running" ||
		!CertDomains?.includes(dns) ||
		!dns.endsWith(".ts.net")
	)
		throw new Error("Connect Tailscale with MagicDNS and HTTPS enabled.");
	if (
		port === 2633 ||
		before.TCP?.[port] ||
		before.Web?.[host] ||
		before.AllowFunnel?.[host]
	)
		throw new Error("Test port already in use by Serve.");
	const origin = "https://" + host;
	const proxy = "http://127.0.0.1:" + port;
	const pin = String(randomInt(10000000, 100000000));
	function stop() {
		const now = status();
		if (!now.Web?.[host]) return;
		if (now.Web[host].Handlers?.["/"]?.Proxy !== proxy)
			throw new Error(
				`Serve mapping changed at port ${port}, leaving it alone.`,
			);
		tailscale("serve", `--https=${port}`, "--set-path=/", "off");
		if (status().Web?.[host]?.Handlers?.["/"])
			throw new Error(`Serve cleanup failed at port ${port}`);
	}
	try {
		// Make authentication effective before the daemon registers its proxy.
		await harness.project.daemon.runPromise(
			Effect.gen(function* () {
				const settings = yield* DaemonSettings;
				yield* settings.update((c) => ({ ...c, pinHash: hashPin(pin) }));
				yield* settings.update((c) => ({ ...c, tailscaleServeEnabled: true }));
			}),
		);
		const now = status();
		if (
			!now.TCP?.[port]?.HTTPS ||
			now.AllowFunnel?.[host] ||
			now.Web?.[host]?.Handlers?.["/"]?.Proxy !== proxy
		)
			throw new Error("Private Serve mapping did not match the test daemon");
		return { origin, stop, pin };
	} catch (error) {
		stop();
		throw error;
	}
}
