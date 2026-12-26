import { bool, editor, type IdOf, method, obj, str } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { hydraPlugin } from "./plugin.ts";
export const Hydra = hydraPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { paired: bool(), setupMode: str() },
	methods: {
		invite: method(undefined, str()),
		inviteWith: method(obj({ mode: str(), rendezvous: bool(), relay: str() }), str()),
	},
	ticks: {
		pair: { label: messages.message("edit"), for: "people", gives: ["invite", "inviteWith"], atLeast: editor },
	},
});
export type HydraId = IdOf<typeof Hydra>;
