import { bool, method, obj, Server, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { HydraId } from "./contract.ts";
import { hydraPlugin } from "./plugin.ts";
export const Targets = hydraPlugin.remote("targets", {
	version: 2,
	params: { workspace: WorkspaceId, machine: str<HydraId>(), binding: str() },
	hostAddress: () => Server(),
	admission: obj({}),
	// Private worker protocol. Every use checks live Work, even when pi-env already has a stream.
	methods: { open: method(undefined, str()), check: method(undefined, bool()) },
});
