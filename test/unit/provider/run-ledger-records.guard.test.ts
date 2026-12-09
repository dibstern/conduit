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
			  "interaction": "43f0eaee4dcc616a24bccfe5a491c59a40bcb705220b5065d200c1e742e7b93b",
			  "lostDecided": "4750f8843494dc78ab34e333f7a9f52e005d514a94652d7ea6deb5c032a98c6e",
			  "lostWork": "37e61681aa733e6b871c8de4f8deb65d7c57bc68582cafb56b1f3dc74d634fa3",
			  "mainRun": "f1dda3787ef54ea09e9d500f46c5f10fe24c3524e577465e82979e89e63156d5",
			  "nativeCommand": "69940ba3e78f70db36d370fbceb8fb63d1847d637a97751a5c567ddbe13e3cc4",
			  "retirement": "4750f8843494dc78ab34e333f7a9f52e005d514a94652d7ea6deb5c032a98c6e",
			  "run": "548573d59dc70a9d1cfc68cbe6f41ce7488d61b7fb626349872d9477b4b2ebd2",
			  "runner": "bf59c9723ae3ef75265f41246fa8d7a7dc91793cefcaa34556f7594a54d6b043",
			  "seen": "4750f8843494dc78ab34e333f7a9f52e005d514a94652d7ea6deb5c032a98c6e",
			  "send": "e654dbfbbb987e4bfd3daee867ea3a6af86f7b77445525a7e49482e10a452602",
			  "server": "b78ef899ad9f37a567b61eedc8bf5415b7f78a44352d8bb58dc59af2c05fa826",
			  "session": "5557e88a5363dc6a9d504764334a13c68c011d038d974f6994de363f4864e2c3",
			  "wake": "d9578bb57cb8769c24dd48c90dccd820a88b06323f57d1686817cbf61432cced",
			}
		`);
	});
});
