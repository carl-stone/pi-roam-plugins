import { method, obj, Server, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { HydraId } from "./contract.ts";
import { hydraPlugin } from "./plugin.ts";
export const Targets = hydraPlugin.remote("targets", {
	version: 1,
	params: { workspace: WorkspaceId, machine: str<HydraId>() },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { open: method(undefined, str()) },
});
