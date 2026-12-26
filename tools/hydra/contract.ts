import assert from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { machineConnectorCases } from "@earendil-works/pi-roam/v1/testing";
import { connector } from "../../plugins/hydra/connector.ts";
import { directory } from "../../plugins/hydra/invite.ts";

machineConnectorCases("Hydra over Iroh", async () => ({
	connector: connector(directory),
	machine: "fixture" as MachineId,
}));

it("reattaches a kept terminal after closing its pi-env channel", { timeout: 10000 }, async (t) => {
	const open = () => connector(directory).connect("fixture" as MachineId, ctx);
	const first = await open();
	t.after(() => first.close());
	const scope = "hydra-fixture";
	const output = Promise.withResolvers<void>();
	assert.ok(first.host.terminals);
	const terminal = await first.host.terminals.open({
		cwd: first.host.home,
		cols: 80,
		rows: 24,
		argv: ["sh", "-c", "echo ready; sleep 20"],
		keep: { scope },
		onData: () => output.resolve(),
	});
	terminal.exited.catch(() => {});
	const id = terminal.kept;
	assert.ok(id);
	await output.promise;
	first.close();
	await delay(600);
	const next = await open();
	t.after(() => next.close());
	const terminals = next.host.terminals;
	assert.ok(terminals);
	const replay = Promise.withResolvers<void>();
	let text = "";
	const attached = await terminals.attach({
		scope,
		id,
		onData: (bytes) => {
			text += Buffer.from(bytes).toString();
			if (text.includes("ready")) replay.resolve();
		},
	});
	attached.exited.catch(() => {});
	try {
		await replay.promise;
	} finally {
		await terminals.close(scope, id);
	}
});
