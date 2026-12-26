import { existsSync, watch } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type AdmitSelf,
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
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerKey, callerOfPrincipal, Gives, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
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

// Read the actual worker principal's current answer, never a caller key supplied by the worker. A reference can
// retain its last answers while it loads or fails; those answers do not authorize a channel.
function targetWork(self: AdmitSelf, workspace: WorkspaceId, machine: string, principal: PiRoamPrincipal) {
	if (principal.kind !== "worker") return constant(false);
	const caller = callerOfPrincipal(principal);
	const gives = self.get(Gives, { workspace, callerKey: callerKey(principal) });
	return self.derive([gives.state, gives.answers], ([state, answers]) => {
		const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
		return state.kind === "live" && answer?.kind === Hydra.name && machineAvailable(caller, answer);
	});
}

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
			const work = targetWork(self, workspace, machine, principal);
			const channels = self.open(
				(ctx) => broker(join(directory(), "connect"), machine, () => work.value, ctx.abortSignal),
				(opened) => opened.close(),
			);
			self.onLive(async (ctx) => {
				const opened = channels.value;
				// Close on loss of Work or loss of the authority watch, including an attempt being sealed.
				await until(work, (value) => !value, ctx).catch(() => {});
				await opened.close();
			});
			return {
				open: (ctx) => channels.value.open(ctx.abortSignal),
				check: async () => work.value,
			};
		},
		{
			admit: ({ workspace, machine }, principal, self) => {
				if (principal.kind !== "worker") return constant(denied);
				return self.derive([targetWork(self, workspace, machine, principal)], ([work]) =>
					work ? allowed : denied,
				);
			},
		},
	);
});
