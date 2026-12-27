import { contribute, type FacetHost, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { hydraPlugin } from "./plugin.ts";
import { Proposal, Provision, ProvisionReceipt, ProvisionStatus } from "./provision-contract.ts";

export function contributeProvisionTools(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, hydraPlugin.id("provision-tools"), (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: hydraPlugin.id("provision-extension"),
				namespace: {
					name: "rcarmo__hydra__provision",
					description: "Install Hydra on one trusted remote Linux machine after owner approval.",
				},
				tools: [
					defineTool({
						name: "rcarmo__hydra__provision__request",
						description:
							"Ask the Pi owner to approve installing Hydra. Pass the unpaired Hydra Machine Thing ID as machine and an existing trusted native root Machine Thing ID as transport. Optionally set execution_user to an existing non-root Linux account; omit it for the managed or retained account. Hydra does not elevate the transport. The owner approves in Inbox. No invitation is returned.",
						parameters: Proposal,
						structuredOutputSchema: ProvisionReceipt,
						replay: "unsafe",
						execute: async (args, _api, ctx) =>
							answered(await chord(async (c) => (await c.get(Provision, {})).propose(args, c), ctx)),
					}),
					defineTool({
						name: "rcarmo__hydra__provision__status",
						description:
							"Read the status of an operation requested in this session. Use the operation ID from request. Check the target before requesting a fresh approval after a failed, unknown or interrupted operation.",
						parameters: ProvisionReceipt,
						structuredOutputSchema: obj({ status: ProvisionStatus }),
						replay: "safe",
						execute: async (args, _api, ctx) =>
							answered(await chord(async (c) => (await c.get(Provision, {})).status(args, c), ctx)),
					}),
				],
			}),
		]);
	});
}
