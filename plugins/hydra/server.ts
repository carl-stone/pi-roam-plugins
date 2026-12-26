import { existsSync, watch } from "node:fs";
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
import {
	callerKey,
	callerOfPrincipal,
	Gives,
	OwnerAccess,
	ServerRuntime,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	MachineHosts,
	machineAvailable,
	machineGone,
	machineStatus,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { broker } from "./broker.ts";
import { connector } from "./connector.ts";
import { Hydra } from "./contract.ts";
import { forgetSlot, makeSlot } from "./grants.ts";
import { directory, invite, setupMode, slotOf } from "./invite.ts";
import { messages } from "./messages.ts";
import { emptyReport, followReports } from "./metrics.server.ts";
import { LinkMetrics, type Report } from "./metrics.ts";
import { Targets } from "./own.ts";
import { HydraPanePreference, HydraTimeframePreference } from "./pane-contract.ts";
import { hydraPlugin } from "./plugin.ts";
import { supervise } from "./supervisor.ts";

async function owner(person: PersonId | undefined, ctx: Ctx<PiRoamPrincipal>) {
	if (
		person &&
		(await ctx.get(OwnerAccess, { callerKey: callerKey({ kind: "person", person, name: "" }) })).owner.value
	)
		return;
	throw forbidden("Hydra pairing requires a Pi owner", { message: messages.message("owner") });
}
const Parent = hydraPlugin.local("parent", { version: 1, params: {}, members: { path: str() } });
const Pairing = hydraPlugin.local("pairing", {
	version: 1,
	params: { machine: str() },
	members: { paired: bool(), setupMode: str() },
});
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

export default defineFacet((host, self) => {
	self.contribute(Preferences, [HydraPanePreference, HydraTimeframePreference]);
	contribute(host, hydraPlugin.id("supervisor"), (part) => {
		const runtime = part.registry(ServerRuntime);
		part.onLive(async (ctx) => {
			if (process.platform !== "linux" || !ctx.abortSignal) return;
			await supervise(directory(runtime.value.dataDir), ctx.abortSignal, () =>
				console.warn("Hydra: managed parent unavailable. Check the local installation and checksum."),
			);
		});
	});
	host.serve(Parent, (_params, self) => ({
		path: self.derive([self.registry(ServerRuntime)], ([runtime]) => directory(runtime.dataDir)),
	}));
	host.serve(Pairing, ({ machine }, self) => {
		const parent = self.get(Parent, {});
		const paired = self.writable(false);
		const mode = self.writable("");
		self.open(
			async () => {
				const folder = join(parent.path.value, slotOf(machine));
				mode.set(await setupMode(parent.path.value).catch(() => "unavailable"));
				const refresh = () => paired.set(existsSync(join(folder, "peer")));
				const watcher = watch(folder, refresh);
				watcher.on("error", () => paired.set(false));
				refresh();
				return watcher;
			},
			(watcher) => watcher.close(),
		);
		return { paired: self.derive([paired], ([value]) => value), setupMode: self.derive([mode], ([value]) => value) };
	});
	thingServer(host, Hydra, {
		policy: { restrict: {} },
		making: async ({ by, thing }, ctx) => {
			await owner(by.kind === "person" ? by.person : undefined, ctx);
			await makeSlot((await ctx.get(Parent, {})).path.value, thing);
		},
		implement: ({ thing, self, caller }) => {
			const parent = self.get(Parent, {});
			const { paired, setupMode: mode } = self.get(Pairing, { machine: thing });
			return {
				paired,
				setupMode: mode,
				status: self.derive([paired, machineStatus(self, thing)], ([ready, status]) =>
					ready ? status : ("unavailable" as const),
				),
				inviteWith: async (options, ctx) => {
					await owner(caller.kind === "person" ? caller.person : undefined, ctx);
					return invite(parent.path.value, thing, options);
				},
				invite: async (ctx) => {
					await owner(caller.kind === "person" ? caller.person : undefined, ctx);
					return invite(parent.path.value, thing);
				},
			};
		},
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			await forgetSlot((await ctx.get(Parent, {})).path.value, thing);
		},
	});
	contribute(host, hydraPlugin.id("connector"), (self) => {
		const parent = self.get(Parent, {});
		self.contribute(
			MachineHosts,
			connector(() => parent.path.value),
		);
	});
	host.serve(
		LinkMetrics,
		({ machine, scale }, _principal, _admitted, self) => {
			const parent = self.get(Parent, {});
			const report = self.writable<Report>(emptyReport("loading"));
			self.open(
				async () => followReports(parent.path.value, machine, scale, (next) => report.set(next)),
				(stop) => stop(),
			);
			return { report: self.derive([report], ([value]) => value) };
		},
		{
			admit: ({ machine, workspace }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				if (caller.kind !== "person") return constant(denied);
				const gives = self.get(Gives, { workspace, callerKey: callerKey(principal) });
				return self.derive([gives.state, gives.answers], ([state, now]) => {
					if (state.kind !== "live") return denied;
					const answer = Object.hasOwn(now, machine) ? now[machine] : undefined;
					return answer?.kind === Hydra.name && answer.ticks.includes("read") ? allowed : denied;
				});
			},
		},
	);
	host.serve(
		Targets,
		({ workspace, machine }, principal, _admitted, self) => {
			const parent = self.get(Parent, {});
			const work = targetWork(self, workspace, machine, principal);
			const channels = self.open(
				(ctx) => broker(join(parent.path.value, "connect"), machine, () => work.value, ctx.abortSignal),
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
