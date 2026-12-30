// The ledger's stored shape (AMENDMENT-2026-12-09-DECIDED-RECORDS, "Changing the stored shape"):
// run_ledger_entries and run_ledger_records hold each record encoded by its kind's Schema, and the
// store has no read-time upcaster. If a hash below changes, either make the new field optional with
// its default at decode, or add a migration that rewrites log rows and records together in one
// transaction. Only then update the snapshot (vitest -u), in the same change.
import { createHash } from "node:crypto";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { recordSchemas } from "../../../src/lib/provider/run-ledger/run-ledger-records.js";

describe("run ledger stored shape", () => {
	it("changes an encoded record Schema only with a migration", () => {
		expect(
			Object.fromEntries(
				Object.entries(recordSchemas).map(([kind, schema]) => [
					kind,
					createHash("sha256")
						.update(
							JSON.stringify(
								Schema.toJsonSchemaDocument(Schema.toEncoded(schema)),
							),
						)
						.digest("hex"),
				]),
			),
		).toMatchInlineSnapshot(`
			{
			  "input": "3264f29811768964b38cac78788058ca8986e2a273b3fe9c7e003ab92c9f4c92",
			  "interaction": "d2f999b7c8711367850edef848f0a9e685f8cf4a111702568c7bae495b49849a",
			  "lostDecided": "4750f8843494dc78ab34e333f7a9f52e005d514a94652d7ea6deb5c032a98c6e",
			  "lostWork": "be6d88ff7611426491a1c94728fb9727126979d2771ce74dc2e95cb60c406758",
			  "mainRun": "f1dda3787ef54ea09e9d500f46c5f10fe24c3524e577465e82979e89e63156d5",
			  "nativeCommand": "69940ba3e78f70db36d370fbceb8fb63d1847d637a97751a5c567ddbe13e3cc4",
			  "retirement": "4750f8843494dc78ab34e333f7a9f52e005d514a94652d7ea6deb5c032a98c6e",
			  "run": "bf495b9b2b2e3315b3d1e7d39a26201169223e2c955c4672fc2af85f31cad75f",
			  "runner": "484872d8520e9decd700043e9879225d3f828985676bbe706f2e6fe8fd003043",
			  "send": "0c22b1ec662dfc05a2a1a842a18c168498cb27f2a77bbe4a3297b6af066ef616",
			  "server": "b78ef899ad9f37a567b61eedc8bf5415b7f78a44352d8bb58dc59af2c05fa826",
			  "session": "5557e88a5363dc6a9d504764334a13c68c011d038d974f6994de363f4864e2c3",
			  "taskRun": "088bd687052959df2bd9484c8424c6624fc65597f2ebd8b883bfb66cf1443a98",
			  "wake": "d9578bb57cb8769c24dd48c90dccd820a88b06323f57d1686817cbf61432cced",
			}
		`);
	});
});
