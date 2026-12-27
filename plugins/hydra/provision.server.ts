import { randomUUID } from "node:crypto";
import {
	allow,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	forbidden,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	type Static,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	callerKey,
	OwnerAccess,
	RemoteExecutionEnv,
	RequestOutcomeOf,
	raiseAsServer,
	ServerRuntime,
	serveRequestTypes,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import { Hydra } from "./contract.ts";
import { pairingPin } from "./grants.ts";
import { directory, type ProvisionDistribution, provisionDistribution, provisionInvitation } from "./invite.ts";
import { hydraPlugin } from "./plugin.ts";
import { type Proposal, Provision, ProvisionReview, type ProvisionStatus, reviewMs } from "./provision-contract.ts";
import { type InstallTransport, machineInstaller } from "./provision-transport.server.ts";
import { validExecutionUser } from "./setup.ts";

type Selection = Static<typeof Proposal>;
type Operation = Selection & {
	readonly session: SessionId;
	readonly expires: number;
	status: ProvisionStatus;
};

// Reserve the slot before dispatch, recheck admission before handing over the
// record, and retire only this attempt's ticket. Never retry a lost dispatch.
export async function executeInstall(
	dir: string,
	machine: Selection["machine"],
	setup: ProvisionDistribution,
	install: InstallTransport,
	authorise: () => Promise<void>,
	ctx: Context,
): Promise<ProvisionStatus> {
	let invitation: Awaited<ReturnType<typeof provisionInvitation>>;
	try {
		ctx.abortSignal?.throwIfAborted();
		invitation = await provisionInvitation(dir, machine, setup, authorise);
	} catch {
		return "refused";
	}
	let handedOff = false;
	let status: ProvisionStatus = "refused";
	try {
		await authorise();
		ctx.abortSignal?.throwIfAborted();
		status = "failed";
		const { base, x64, arm64 } = setup;
		const ok = await install(
			{ base, x64, arm64 },
			async () => {
				await invitation.validate();
				await authorise();
				ctx.abortSignal?.throwIfAborted();
				if (handedOff) throw refused();
				handedOff = true;
				return invitation.record;
			},
			ctx,
		);
		// An exit without parent confirmation does not establish a pairing.
		if (handedOff) {
			const pinned = (await pairingPin(dir, machine))?.usable === true;
			status = ok && pinned ? "paired" : ok || pinned ? "unknown" : "failed";
		}
	} catch {
		// Never forward transport errors or output. They can contain the record.
		if (handedOff) status = "unknown";
	}
	try {
		await invitation.retire();
	} catch {
		return "unknown";
	}
	return status;
}

function refused() {
	return forbidden("Hydra provisioning is not available for these machines in this session.");
}

export function serveProvision(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	serveRequestTypes(self, [ProvisionReview]);
	let services: { runtime: () => ServerRuntime; keep: () => MachineKeep; lifetime: AbortSignal } | undefined;
	contribute(host, hydraPlugin.id("provision-lifetime"), (part) => {
		const runtime = part.registry(ServerRuntime);
		const keep = part.registry(MachineConnections);
		part.open(
			async () => {
				const life = new AbortController();
				services = { runtime: () => runtime.value, keep: () => keep.value, lifetime: life.signal };
				return life;
			},
			(stop) => {
				services = undefined;
				stop.abort();
			},
		);
	});
	const operations = new Map<string, Operation>();
	const active = new Set<string>();

	async function authority(operation: Selection & { session: SessionId }, owner: PersonId, ctx: Ctx<PiRoamPrincipal>) {
		const { session: workspace, machine, transport } = operation;
		const principal = { kind: "worker", session: workspace } as const;
		const personKey = callerKey({ kind: "person", person: owner, name: "" });
		const things = await ctx.get(Things, {});
		const ownerAccess = await ctx.get(OwnerAccess, { callerKey: personKey });
		const answer = (thing: typeof machine | typeof transport, key: typeof personKey) =>
			things.answerOf({ workspace, thing, callerKey: key }, ctx);
		const [slot, target, workerSlot, workerTarget, places] = await Promise.all([
			answer(machine, personKey),
			answer(transport, personKey),
			answer(machine, callerKey(principal)),
			answer(transport, callerKey(principal)),
			things.archivedOf({ workspaces: [workspace] }, ctx),
		]);
		if (
			ownerAccess.state.value.kind !== "live" ||
			!ownerAccess.owner.value ||
			things.restoring.value ||
			places[0]?.workspace !== workspace ||
			places[0].archived ||
			slot?.kind !== Hydra.name ||
			slot.version !== Hydra.contract.version ||
			!slot.ticks.includes("pair") ||
			workerSlot?.kind !== Hydra.name ||
			workerSlot.version !== slot.version ||
			!workerSlot.ticks.includes("work") ||
			target?.implements !== Machine.name ||
			target.kind === ThisDevice.name ||
			!target.ticks.includes("use") ||
			workerTarget?.kind !== target.kind ||
			workerTarget.implements !== Machine.name ||
			workerTarget.version !== target.version ||
			!workerTarget.ticks.includes("work") ||
			String(machine) === String(transport)
		)
			throw refused();
		ctx.abortSignal?.throwIfAborted();
		return { target, slot };
	}

	host.serve(
		Provision,
		(_params, principal) => {
			return {
				propose: async (input, ctx) => {
					if (principal.kind !== "worker" || !services) throw refused();
					const executionUser = input.execution_user === "pi-hydra" ? "" : (input.execution_user ?? "");
					if (!validExecutionUser(executionUser)) throw refused();
					const { runtime, keep, lifetime } = services;
					const parentDir = () => directory(runtime().dataDir);
					const session = principal.session;
					const operation: Operation = {
						...input,
						session,
						status: "awaiting approval",
						expires: Date.now() + reviewMs,
					};
					const things = await ctx.get(Things, {});
					const owner = await things.owner({}, ctx);
					const { target, slot } = await authority(operation, owner, ctx);
					const dir = parentDir();
					const setup = await provisionDistribution(dir, input.machine).catch(() => {
						throw refused();
					});
					for (const [id, entry] of operations) {
						if (entry.expires + 15 * 60_000 < Date.now()) operations.delete(id);
					}
					if (active.has(input.machine) || active.has(input.transport) || operations.size >= 128) throw refused();
					active.add(input.machine);
					active.add(input.transport);
					const id = randomUUID();
					const release = () => {
						active.delete(input.machine);
						active.delete(input.transport);
					};
					try {
						// Bind the review to the kept connection as it stands now. A name and Thing ID
						// survive an SSH address or credential change; the keeper's connection does not.
						const reach = async (c: Context) => {
							const remote = await keep().reach(input.transport, target.kind, c);
							if (remote?.platform !== "posix" || !(remote.env instanceof RemoteExecutionEnv)) throw refused();
							return remote.env.connection;
						};
						const preflight = withAbortSignal(AbortSignal.timeout(15_000), ctx);
						const connection = await reach(preflight);
						const connectionSession = await awaitWithContext(connection.session(), preflight);
						const checkConnection = async (c: Context) => {
							if (
								(await reach(c)) !== connection ||
								(await awaitWithContext(connection.session(), c)) !== connectionSession
							)
								throw refused();
						};
						await authority(operation, owner, ctx);
						const { request } = await raiseAsServer(
							things,
							ProvisionReview,
							{
								workspace: session,
								input: {
									machine: input.machine,
									transport: input.transport,
									machineName: slot.name,
									transportName: target.name,
									transportKind: target.kind,
									...(executionUser ? { execution_user: executionUser } : {}),
								},
								by: { kind: "agent", session },
								to: [owner],
								why: "Install the verified Hydra release and pair this machine once.",
								key: id,
							},
							ctx,
						);
						operations.set(id, operation);
						const signal = AbortSignal.any([lifetime, AbortSignal.timeout(reviewMs)]);
						void runtime()
							.host.root(
								async (run) => {
									const review = withAbortSignal(signal, run);
									const ref = await run.get(RequestOutcomeOf, { request });
									const answer = await until(ref.outcome, (state) => state.kind !== "open", review);
									if (
										answer.kind !== "resolved" ||
										answer.answers.length !== 1 ||
										answer.answers[0]?.person !== owner ||
										answer.answers[0].answer === null ||
										typeof answer.answers[0].answer !== "object" ||
										!("allow" in answer.answers[0].answer) ||
										answer.answers[0].answer.allow !== true ||
										Date.now() >= operation.expires
									) {
										operation.status = "refused";
										return;
									}
									await runtime().host.root(
										async (installCtx) => {
											const check = async () => {
												const current = await authority(operation, owner, installCtx);
												if (
													current.target.kind !== target.kind ||
													current.target.version !== target.version ||
													current.target.name !== target.name ||
													current.slot.name !== slot.name ||
													parentDir() !== dir
												)
													throw refused();
											};
											await check();
											await checkConnection(installCtx);
											operation.status = "installing";
											operation.status = await executeInstall(
												dir,
												input.machine,
												setup,
												async (archive, stdin, ctx) => {
													await checkConnection(ctx);
													await check();
													return machineInstaller(connection, executionUser)(
														archive,
														async () => {
															await checkConnection(ctx);
															return stdin();
														},
														ctx,
													);
												},
												check,
												installCtx,
											);
										},
										withAbortSignal(AbortSignal.timeout(180_000), run),
									);
								},
								withAbortSignal(
									AbortSignal.any([lifetime, AbortSignal.timeout(reviewMs + 180_000)]),
									BACKGROUND_CONTEXT,
								),
							)
							.catch(() => {
								operation.status = operation.status === "installing" ? "failed" : "refused";
							})
							.finally(release);
						return { operation: id };
					} catch {
						release();
						throw refused();
					}
				},
				status: async ({ operation }, ctx) => {
					const entry = operations.get(operation);
					if (principal.kind !== "worker" || !entry || entry.session !== principal.session) throw refused();
					const things = await ctx.get(Things, {});
					const visible = await things.answerOf(
						{ thing: entry.machine, workspace: entry.session, callerKey: callerKey(principal) },
						ctx,
					);
					if (visible?.kind !== Hydra.name || !visible.ticks.includes("work")) throw refused();
					return { status: entry.status };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "worker" ? allow({}) : deny("Session worker required")),
		},
	);
}
