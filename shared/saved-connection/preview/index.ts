export default {
	group: "inspect",
	summary: "Keep a saved connection’s requests and results tied to its current settings.",
	entry: "Server: [`createSavedConnectionGate`](guard.server.ts).",
	caption: "The guard stops further requests. A request accepted by the remote service might still take effect.",
	html: "<dl><dt>Credential cleared while reading inventory</dt><dd>The local request is cancelled; the old inventory is not published.</dd></dl>",
};
