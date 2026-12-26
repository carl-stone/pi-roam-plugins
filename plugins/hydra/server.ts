import { existsSync, watch } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	allow,
	bool,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	type PersonId,
	type PiRoamPrincipal,
	str,
	until,
} from "@earendil-works/pi-roam/v1";
import { callerKey, callerOfPrincipal, givesTo, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	MachineHosts,
	machineAvailable,
	machineGone,
	machineStatus,
} from "@earendil-works/pi-roam/v1/server/environments";
import { broker } from "./broker.ts";
import { connector } from "./connector.ts";
import { Hydra } from "./contract.ts";
import { directory, invite, slotOf } from "./invite.ts";
import { messages } from "./messages.ts";
import { Targets } from "./own.ts";
import { hydraPlugin } from "./plugin.ts";

async function owner(person: PersonId | undefined, ctx: Ctx<PiRoamPrincipal>) {
	if (
		person &&
		(await ctx.get(OwnerAccess, { callerKey: callerKey({ kind: "person", person, name: "" }) })).owner.value
	)
		return;
	throw forbidden("Hydra pairing requires a Pi owner", { message: messages.message("owner") });
}
const Pairing = hydraPlugin.local("pairing", { version: 1, params: { machine: str() }, members: { paired: bool() } });
const allowed = allow({});
const denied = deny("Hydra access denied", messages.message("denied"));
export default defineFacet((host) => {
	host.serve(Pairing, ({ machine }, self) => {
		const paired = self.writable(false);
		self.open(
			async () => {
				const folder = join(directory(), slotOf(machine));
				const refresh = () => paired.set(existsSync(join(folder, "peer")));
				const watcher = watch(folder, refresh);
				watcher.on("error", () => paired.set(false));
				refresh();
				return watcher;
			},
			(watcher) => watcher.close(),
		);
		return { paired: self.derive([paired], ([value]) => value) };
	});
	thingServer(host, Hydra, {
		policy: { restrict: {} },
		making: async ({ by, thing }, ctx) => {
			await owner(by.kind === "person" ? by.person : undefined, ctx);
			await mkdir(join(directory(), slotOf(thing)), { mode: 0o700 });
		},
		implement: ({ thing, self, caller }) => {
			const { paired } = self.get(Pairing, { machine: thing });
			return {
				paired,
				status: self.derive([paired, machineStatus(self, thing)], ([ready, status]) =>
					ready ? status : ("unavailable" as const),
				),
				invite: async (ctx) => {
					await owner(caller.kind === "person" ? caller.person : undefined, ctx);
					return invite(directory(), thing);
				},
			};
		},
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			await rm(join(directory(), slotOf(thing)), { recursive: true, force: true });
		},
	});
	contribute(host, hydraPlugin.id("connector"), (self) => {
		self.contribute(MachineHosts, connector(directory));
	});
	host.serve(
		Targets,
		({ workspace, machine }, principal, _admitted, self) => {
			const caller = callerOfPrincipal(principal);
			const answers = givesTo(self, workspace, caller);
			const work = self.derive([answers], ([now]) => {
				const answer = Object.hasOwn(now, machine) ? now[machine] : undefined;
				return caller.kind === "agent" && answer?.kind === Hydra.name && machineAvailable(caller, answer);
			});
			const channels = self.open(
				() => broker(join(directory(), "connect"), machine, () => work.value),
				(opened) => opened.close(),
			);
			self.onLive(async (ctx) => {
				await until(work, (value) => !value, ctx);
				await channels.value.close();
			});
			return { open: () => channels.value.open() };
		},
		{
			admit: ({ workspace, machine }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				if (principal.kind !== "worker" || caller.kind !== "agent") return constant(denied);
				return self.derive([givesTo(self, workspace, caller)], ([now]) => {
					const answer = Object.hasOwn(now, machine) ? now[machine] : undefined;
					return answer?.kind === Hydra.name && machineAvailable(caller, answer) ? allowed : denied;
				});
			},
		},
	);
});
