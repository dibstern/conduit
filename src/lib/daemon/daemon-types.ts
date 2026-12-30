// Shared type definitions extracted from daemon.ts so daemon lifecycle
// and layer modules can import types without pulling in the full Daemon class
// and its heavy transitive dependencies.

import type { ExternalServe } from "../contracts/environment.js";
import type { EnrollFrom } from "../contracts/worker-pool.js";
import type { LogFormat, LogLevel } from "../logger.js";
import type { ConnectionHealth } from "../types.js";

export interface DaemonOptions {
	port?: number;
	/** Bind address for the HTTP server (default: "127.0.0.1"). Set to "0.0.0.0" to listen on all interfaces. */
	host?: string;
	configDir?: string;
	socketPath?: string;
	pinHash?: string;
	tlsEnabled?: boolean;
	/** First-run TLS preference when no config exists. Stored settings take precedence. */
	defaultTlsEnabled?: boolean;
	tailscaleServe?: boolean;
	/** Replaces tailscaleServe: another service owns Serve and Conduit only verifies it. */
	externalServe?: ExternalServe;
	/** The machine whose signed-in browsers may add this one. Null forgets the saved one. */
	enrollFrom?: EnrollFrom | null;
	keepAwake?: boolean;
	/** User-provided keep-awake command (overrides auto-detection). */
	keepAwakeCommand?: string;
	/** Args for user-provided keep-awake command. */
	keepAwakeArgs?: string[];
	/** Claude Code config dir (CLAUDE_CONFIG_DIR) for Claude SDK subprocesses. */
	claudeConfigDir?: string;
	/** OpenCode server URL (e.g., "http://localhost:4096") */
	opencodeUrl?: string;
	/** Override the static file directory (default: dist/frontend relative to cwd) */
	staticDir?: string;
	/**
	 * Enable smart default detection in start().
	 * When true (default) and no opencodeUrl is provided, probes localhost:4096
	 * to decide whether to connect as unmanaged or spawn as managed.
	 * Also controls the port scanner (auto-discovery of OpenCode instances)
	 * and startup project discovery from running instances.
	 * Set to false in tests that don't want network probing.
	 */
	smartDefault?: boolean;
	/** Where smart default looks for OpenCode (default: http://localhost:4096). */
	smartDefaultUrl?: string;
	/** Log level override (default: info). */
	logLevel?: LogLevel;
	/** Log format override (default: pretty). */
	logFormat?: LogFormat;
}

export interface DaemonStatus {
	ok: boolean;
	uptime: number;
	port: number;
	host: string;
	/** Tailscale IP if detected, for share URL construction. */
	tailscaleIP?: string;
	/** First LAN IP (non-Tailscale routable address), for share URL construction. */
	lanIP?: string;
	projectCount: number;
	sessionCount: number;
	clientCount: number;
	pinEnabled: boolean;
	tlsEnabled: boolean;
	tailscaleServe?: { url: string } | { error: string };
	externalServe?: ExternalServe;
	keepAwake: boolean;
	keepAwakeCommand: string | null;
	projects: Array<{
		slug: string;
		folders: readonly [string, ...string[]];
		title: string;
		status?: string;
		lastUsed?: number;
		sse?: ConnectionHealth;
	}>;
}

/** Spawn configuration built by buildSpawnConfig() — testable without mocking */
export interface SpawnConfig {
	execPath: string;
	args: string[];
	options: import("node:child_process").SpawnOptions;
}
