// Only Apple’s native Safari driver can target the attached phone. Keep the
// invitation and device identifier in memory, and never echo driver responses.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { expect } from "@playwright/test";

type Device = {
	deviceProperties: { name: string };
	hardwareProperties: { reality: string; deviceType: string; udid: string };
	connectionProperties: { pairingState: string; transportType: string };
};
export function attachedPhone(name: string) {
	const result = execFileSync(
		"xcrun",
		["devicectl", "list", "devices", "--json-output", "/dev/stdout"],
		{ encoding: "utf8", timeout: 15000, stdio: "pipe" },
	);
	const { devices } = JSON.parse(result.slice(result.indexOf("{"))).result as {
		devices: Device[];
	};
	const matches = devices.filter(
		(d) =>
			d.hardwareProperties.reality === "physical" &&
			d.hardwareProperties.deviceType === "iPhone" &&
			d.deviceProperties.name.toLowerCase().includes(name.toLowerCase()) &&
			d.connectionProperties.pairingState === "paired",
	);
	const [phone] = matches;
	if (!name || matches.length !== 1 || !phone?.hardwareProperties.udid)
		throw new Error("Select one paired physical iPhone by name.");
	if (!/^(usb|wired)$/i.test(phone.connectionProperties.transportType))
		throw new Error(
			"Connect the trusted iPhone by USB so automation survives turning off Wi-Fi.",
		);
	return phone.hardwareProperties.udid;
}

export async function safariJourney(
	udid: string,
	link: string,
	pin: string,
	remote: string,
	revoke: () => Promise<void>,
) {
	const portServer = createServer().listen(0, "127.0.0.1");
	await once(portServer, "listening");
	const address = portServer.address();
	portServer.close();
	if (!address || typeof address === "string")
		throw new Error("No Safari driver port");
	const driver = spawn("/usr/bin/safaridriver", ["-p", String(address.port)], {
		stdio: "ignore",
	});
	const exited = once(driver, "close");
	let session = "";
	async function request<T>(
		route: string,
		body?: object,
		method = body ? "POST" : "GET",
	): Promise<T> {
		const response = await fetch(
			`http://127.0.0.1:${addressPort}${session}${route}`,
			{
				method,
				headers: { "Content-Type": "application/json" },
				...(body && { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(20000),
				redirect: "error",
			},
		);
		if (!response.ok)
			throw new Error(
				`Safari automation failed at ${route.split("/")[1]} (HTTP ${response.status}). Check Remote Automation and unlock the phone.`,
			);
		return (await response.json()).value as T;
	}
	const addressPort = address.port;
	const execute = <T>(script: string) =>
		request<T>("/execute/sync", { script, args: [] });
	async function action(
		selector: string,
		text?: string,
		using = "css selector",
	) {
		const find = () =>
			request<Record<string, string>[]>("/elements", {
				using,
				value: selector,
			});
		await expect
			.poll(async () => (await find()).length, {
				message: `Waiting for ${selector}`,
			})
			.toBe(1);
		const id = (await find())[0]?.["element-6066-11e4-a52e-4f735466cecf"];
		if (!id) throw new Error("Missing WebDriver element");
		if (text === undefined) await request(`/element/${id}/click`, {});
		else await request(`/element/${id}/value`, { text });
	}
	try {
		await expect
			.poll(
				async () => {
					try {
						await request("/status");
						return true;
					} catch {
						return false;
					}
				},
				{ timeout: 6000 },
			)
			.toBe(true);
		const result = await request<{
			sessionId: string;
			capabilities: { platformName: string };
		}>("/session", {
			capabilities: {
				alwaysMatch: {
					browserName: "Safari",
					platformName: "iOS",
					"safari:useSimulator": false,
					"safari:deviceUDID": udid,
				},
			},
		});
		session = "/session/" + result.sessionId;
		if (result.capabilities.platformName.toLowerCase() !== "ios")
			throw new Error("Expected physical iOS Safari");
		await request("/url", { url: link });
		await action('input[placeholder="PIN (4-8 digits)"]', pin);
		await action(
			'//button[normalize-space(.)="Pair machine"]',
			undefined,
			"xpath",
		);
		await action('[data-testid="paired-session"]');
		await expect
			.poll(() =>
				execute<boolean>(
					`return document.querySelector('[data-testid="session-machine"]')?.title===${JSON.stringify(remote)}`,
				),
			)
			.toBe(true);
		await action("#input", "Only on B from this phone");
		await expect
			.poll(() =>
				execute<boolean>(
					'return document.querySelector("#send")?.disabled===false',
				),
			)
			.toBe(true);
		await action("#send");
		const reply =
			'document.querySelector("#messages")?.innerText.includes("Hello, reply with just the word pong")';
		await expect.poll(() => execute<boolean>("return " + reply)).toBe(true);
		expect(
			new URL(await request<string>("/url")).origin === new URL(link).origin,
		).toBe(true);
		expect(await request<string[]>("/window/handles")).toHaveLength(1);
		await revoke();
		await expect
			.poll(() =>
				execute<boolean>(
					'return !document.querySelector("#messages") && !document.querySelector(\'[data-testid="paired-session"]\')',
				),
			)
			.toBe(true);
	} finally {
		try {
			if (session) await request("", undefined, "DELETE");
		} finally {
			driver.kill();
			await exited;
		}
	}
}
