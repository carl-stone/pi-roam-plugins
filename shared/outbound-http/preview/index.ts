export default {
	group: "inspect",
	summary: "Pin the destination of a draft probe and bound the results of a raw request batch.",
	entry: "Server: [`prepareDraftPin`](draft.server.ts), [`sendNodeHttp`](transport.server.ts), [`runOutboundBatch`](batch.server.ts).",
	caption: "A deadline after dispatch counts the request as attempted. Its late response is discarded.",
	html: "<dl><dt>Batch of three requests</dt><dd>1 succeeded, 1 expired after dispatch, 1 skipped</dd></dl>",
};
