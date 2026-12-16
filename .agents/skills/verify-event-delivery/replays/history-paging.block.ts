// HistoryPaging finding replay. check.sh inserts it into a copy of
// test/unit/stores/transcript-interface.test.ts to reuse that harness.
// It passes while the finding reproduces.
it.only("REPLAY HistoryPaging: a live update inside every page round trip discards every page", async () => {
	viewTranscript("project", "A");
	await settled(() => requestFor(wire.requests, "A") !== undefined);
	const feed = requestFor(wire.requests, "A");
	if (!feed) throw new Error("missing feed");
	await wire.emit(feed, snapshot([row("u2", "current")], 2, true));
	await wire.emit(feed, { _tag: "synchronized" });
	const messages = getOrCreateSessionSlot("A").messages;
	await settled(() => messages.transcript?.status._tag === "live");
	let sequence = 2;
	for (let round = 0; round < 5; round++) {
		let finish: ((value: unknown) => void) | undefined;
		pageMock.rpc.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const pending = loadOlderTranscript("A");
		expect(messages.historyLoading).toBe(true);
		const before = messages.transcript;
		// The run streams: one token for the newest message, older rows untouched.
		await wire.emit(feed, {
			_tag: "upsert",
			sequence: ++sequence,
			item: {
				_tag: "part",
				messageId: "u2",
				sortOrder: 0,
				part: { id: "u2-text", type: "text", text: `current ${round}` },
			},
		});
		await settled(() => messages.transcript !== before);
		finish?.({
			projectSlug: "project",
			sessionId: "A",
			messages: [row("u1", "older")],
			hasMore: false,
		});
		await pending;
		expect(messages.transcript?.rows.map((item) => item.id)).toEqual(["u2"]);
		expect(messages.historyLoading).toBe(false);
		expect(messages.historyHasMore).toBe(true);
	}
	expect(
		pageMock.rpc.mock.calls.filter(([tag]) => tag === "LoadMoreHistory"),
	).toHaveLength(5);
	// Control: once the run stops streaming, the same page loads.
	pageMock.rpc.mockResolvedValueOnce({
		projectSlug: "project",
		sessionId: "A",
		messages: [row("u1", "older")],
		hasMore: false,
	});
	await loadOlderTranscript("A");
	expect(messages.transcript?.rows.map((item) => item.id)).toEqual([
		"u1",
		"u2",
	]);
});
