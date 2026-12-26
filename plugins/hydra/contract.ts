import { bool, editor, type IdOf, int, method, nul, obj, oneOf, type Static, str } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { hydraPlugin } from "./plugin.ts";
export const LinkPath = oneOf("loading", "unavailable", "unpaired", "offline", "connecting", "direct", "relay");
export type LinkPath = Static<typeof LinkPath>;

export const Hydra = hydraPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { paired: bool(), setupMode: str(), linkPath: LinkPath, pairingRevision: int() },
	methods: {
		invite: method(undefined, str()),
		revoke: method(int(), nul()),
		inviteWith: method(obj({ mode: str(), rendezvous: bool(), relay: str() }), str()),
	},
	ticks: {
		pair: {
			label: messages.message("edit"),
			for: "people",
			gives: ["invite", "inviteWith", "revoke"],
			atLeast: editor,
		},
	},
});
export type HydraId = IdOf<typeof Hydra>;
