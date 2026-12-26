import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { RefreshScale } from "../../shared/resource-dashboard/refresh.ts";
import { slotOf } from "./grants.ts";
import { type Report, type Sample, windows } from "./metrics.ts";

function integer(text: string | undefined) {
	if (!text || !/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("Bad Hydra counter");
	return Number(text);
}
function rate(field: string | undefined) {
	return field === "-" ? null : integer(field) / 1000;
}
export function parseReport(data: string, scale: RefreshScale): Report {
	if (!data.endsWith("\n")) throw new Error("Incomplete status");
	const [path, ...lines] = data.slice(0, -1).split("\n");
	const { count, step } = windows[scale];
	if (lines.length > count || (path !== "direct" && path !== "relay" && path !== "connecting" && path !== "offline"))
		throw new Error("Bad Hydra status");
	const samples: Sample[] = [];
	for (const row of lines) {
		const fields = row.split(" ");
		const at = integer(fields[0]);
		const last = integer(fields[1]);
		const kind = fields[2];
		if (
			fields.length !== 11 ||
			(kind !== "direct" && kind !== "relay") ||
			at <= (samples.at(-1)?.at ?? -1) ||
			at % step !== 0 ||
			last < at ||
			last >= at + step ||
			last > 8640000000000
		)
			throw new Error("Bad Hydra sample");
		samples.push({
			at,
			last,
			path: kind,
			rtt: integer(fields[3]) / 1000,
			streams: integer(fields[4]) / 1000,
			rx: rate(fields[5]),
			tx: rate(fields[6]),
			rxPackets: rate(fields[7]),
			txPackets: rate(fields[8]),
			lost: rate(fields[9]),
			window: integer(fields[10]) / 1000,
		});
	}
	return { path, samples };
}
export const emptyReport = (path: "unavailable" | "loading" | "unpaired"): Report => ({ path, samples: [] });

// H/T/W are not hex slot prefixes. Diagnostics cannot start pi-env, even
// against a daemon predating the diagnostics protocol.
export async function readReport(
	dir: string,
	machine: string,
	scale: RefreshScale,
	signal: AbortSignal,
): Promise<Report> {
	const id = slotOf(machine);
	if (!existsSync(join(dir, id, "peer"))) return emptyReport("unpaired");
	const client = createConnection({ path: join(dir, "connect"), signal });
	const deadline = setTimeout(() => client.destroy(new Error("Hydra parent timeout")), 1500);
	try {
		client.write(`${windows[scale].code}${id}`);
		let data = "";
		for await (const chunk of client) {
			data += chunk.toString("utf8");
			if (data.length > 32768) throw new Error("Oversize Hydra report");
		}
		return parseReport(data, scale);
	} finally {
		clearTimeout(deadline);
		client.destroy();
	}
}

export function followReports(dir: string, machine: string, scale: RefreshScale, publish: (report: Report) => void) {
	const life = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: Promise<null> | undefined;
	// Manual refresh shares an in-flight poll for this exact hold, then resumes the normal cadence.
	async function refresh(): Promise<null> {
		if (life.signal.aborted) return null;
		if (pending) return pending;
		clearTimeout(timer);
		pending = readReport(dir, machine, scale, life.signal)
			.catch(() => emptyReport("unavailable"))
			.then((next) => {
				if (!life.signal.aborted) {
					publish(next);
					timer = setTimeout(() => void refresh(), 15000);
				}
				return null;
			})
			.finally(() => {
				pending = undefined;
			});
		return pending;
	}
	void refresh();
	return {
		refresh,
		stop() {
			life.abort();
			clearTimeout(timer);
		},
	};
}
