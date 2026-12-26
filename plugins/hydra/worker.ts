import { type Context, contribute, defineFacet, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	Connection,
	chord,
	connectionFetch,
	hold,
	openProcess,
	RemoteExecutionEnv,
	remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Hydra, type HydraId } from "./contract.ts";
import { Targets } from "./own.ts";
import { serveHydraPane } from "./pane-worker.ts";
import { hydraPlugin } from "./plugin.ts";
import { stream } from "./transport.ts";

function sessions() {
	const life = new AbortController();
	const live = new Map<string, { connection: Connection; http: ReturnType<typeof connectionFetch> }>();
	function get(machine: MachineId, workspace: WorkspaceId, ctx: Context) {
		const key = JSON.stringify([machine, workspace]);
		const existing = live.get(key);
		if (existing) return existing;
		const context = withAbortSignal(life.signal, ctx);
		const target = hold(Targets, { machine: machine as HydraId, workspace }, context);
		const connection = new Connection({
			transport: async (token, events, signal) => {
				const path = await chord((scope) => target.open(scope), withAbortSignal(signal, context));
				return stream(path, "", token, events, signal);
			},
		});
		const opened = { connection, http: connectionFetch(connection) };
		live.set(key, opened);
		return opened;
	}
	return {
		get,
		close() {
			life.abort();
			for (const session of live.values()) {
				session.http.close();
				session.connection.close();
			}
			live.clear();
		},
	};
}
export default defineFacet((host, self) => {
	serveHydraPane(host);
	thingHarness(self, Hydra);
	contribute(host, hydraPlugin.id("envs"), (part) => {
		const pool = part.open(
			async () => sessions(),
			(p) => p.close(),
		);
		part.contribute(MachineEnvs, [
			{
				kind: Hydra.name,
				env: async (m, w, location, c) =>
					new RemoteExecutionEnv({
						connection: pool.value.get(m, w, c).connection,
						id: `rcarmo.hydra:${m}`,
						cwd: location.folder,
					}),
				process: async (m, w, location, options, c) =>
					openProcess(pool.value.get(m, w, c).connection, { ...options, cwd: location.folder }),
				fetch: async (m, w, input, init, c) => pool.value.get(m, w, c).http.fetch(input, init),
				uploads: async (m, w, c) => remoteUploadsDir(await pool.value.get(m, w, c).connection.info(c.abortSignal)),
			},
		]);
	});
});
