import { admin, bool, method, obj, oneOf, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { HydraId } from "./contract.ts";
import { hydraPlugin } from "./plugin.ts";

export const reviewMs = 5 * 60_000;
export const Proposal = obj({ machine: str<HydraId>({ min: 1, max: 200 }), transport: MachineId });
export const ProvisionReceipt = obj({ operation: str({ min: 36, max: 36 }) });
export const ProvisionStatus = oneOf("awaiting approval", "installing", "paired", "refused", "failed", "unknown");
export type ProvisionStatus = Static<typeof ProvisionStatus>;

export const ProvisionReview = hydraPlugin.request("provision-review", {
	version: 1,
	input: obj({ machine: str(), transport: MachineId, machineName: str(), transportName: str(), transportKind: str() }),
	answer: obj({ allow: bool() }),
	// The native request is addressed only to the Pi owner. The server checks
	// the answering person's owner flag again before starting the install.
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	title: "Install Hydra on a machine",
	lasts: reviewMs,
	describe: ({ machineName, machine, transportName, transportKind, transport }) =>
		`Pair ${machineName} (${machine}) by installing Hydra as root on ${transportName} (${transportKind}, ${transport}). The installer uses the managed or retained Linux execution account and keeps rendezvous lookup off.`,
});

// Worker-only. A caller never supplies its session or a person's approval.
export const Provision = hydraPlugin.remote("provision", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		propose: method(Proposal, ProvisionReceipt),
		status: method(ProvisionReceipt, obj({ status: ProvisionStatus })),
	},
});
