// Worker facet for `rcarmo.goals`: persists `SessionGoalDoc`, composes loosely with `rcarmo.plan`,
// enforces token/turn/time budgets and the 3-strike no-progress circuit breaker on turn boundaries,
// serves `SessionGoal` with RBAC ticks, and exposes `rcarmo__goals` Code Mode tools.

import {
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	type Host,
	invalid,
	lit,
	method,
	obj,
	opt,
	type PiRoamPrincipal,
	plugin,
	Session,
	SessionId,
	str,
	unknown,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, inputDraft, type ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	admitBySessionAccess,
	ConversationBusy,
	type ConversationId,
	chord,
	configure,
	defineDoc,
	defineExtension,
	GenerationTask,
	hook,
	LiveDoc,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	Shows,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	applyCheckpointMutation,
	budgetLimitReason,
	buildGoalContinuationPrompt,
	CheckpointGoalInputSchema,
	DEFAULT_MAX_NO_PROGRESS_STRIKES,
	deriveLinkedPlanProgress,
	emptyStoredGoalState,
	evaluateTurnBoundary,
	type GoalIdentity,
	GoalsService,
	GoalsSettingsSchema,
	goalIdentityOf,
	type LinkedPlanProgress,
	SessionGoal,
	type SessionGoalSnapshot,
	SessionGoalSnapshotSchema,
	SetGoalInputSchema,
	type StoredGoalState,
	sameGoalIdentity,
	shouldPublishGoalSnapshot,
} from "./contract.ts";
import { goalsPlugin } from "./plugin.ts";

/** Loose-coupled remote descriptor for `rcarmo.plan.session-plan` (zero runtime sibling package dependency). */
const RemoteSessionPlan = plugin("rcarmo.plan").remote("session-plan", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: {
		readPlan: method(obj({}), unknown()),
	},
	ticks: {
		read: { gives: ["readPlan"] },
	},
});

export const SessionGoalDoc = defineDoc<StoredGoalState>({
	kind: "rcarmo.goals.session",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: emptyStoredGoalState,
});

/**
 * A Plan read is progress, absent (`null`: Plan not adopted/available), or
 * `"unknown"` (the read timed out). Unknown must not read as zero completed
 * steps: it neither resets nor increments the no-progress breaker.
 */
type LinkedPlanRead = LinkedPlanProgress | "unknown" | null;

function linkedPlanOf(read: LinkedPlanRead): LinkedPlanProgress | null {
	return read === "unknown" ? null : read;
}

async function readLinkedPlan(
	workerHost: Host<PiRoamPrincipal>,
	session: SessionId,
	_ctx?: Context,
): Promise<LinkedPlanRead> {
	try {
		const fastCtx = withAbortSignal(AbortSignal.timeout(80), BACKGROUND_CONTEXT);
		const raw = await workerHost.root(async (root) => {
			const planSvc = await root.get(RemoteSessionPlan, { session });
			return planSvc.readPlan ? planSvc.readPlan({}, root) : null;
		}, fastCtx);
		return deriveLinkedPlanProgress(raw);
	} catch (error) {
		const name = error instanceof Error ? error.name : "";
		return name === "TimeoutError" || name === "AbortError" ? "unknown" : null;
	}
}

function toSnapshot(session: SessionId, doc: StoredGoalState, linkedPlan: LinkedPlanRead): SessionGoalSnapshot {
	return {
		session,
		revision: doc.revision,
		objective: doc.objective,
		rubric: doc.rubric,
		status: doc.status,
		stopReason: doc.stopReason,
		// Durable document values cannot be read after the transaction closes.
		modelOverride: doc.modelOverride ? { ...doc.modelOverride } : null,
		budgets: {
			maxTokens: doc.budgets.maxTokens,
			maxTurns: doc.budgets.maxTurns,
			maxDurationMinutes: doc.budgets.maxDurationMinutes,
		},
		tokensUsed: doc.tokensUsed,
		turnsUsed: doc.turnsUsed,
		consecutiveNoProgress: doc.consecutiveNoProgress,
		maxNoProgressStrikes: doc.maxNoProgressStrikes,
		startedAtMs: doc.startedAtMs,
		updatedAtMs: doc.updatedAtMs,
		linkedPlan: linkedPlanOf(linkedPlan),
		checkpoints: doc.checkpoints.map((cp) => ({ ...cp })),
	};
}

async function validateGoalModel(
	host: Host<PiRoamPrincipal>,
	session: SessionId,
	model: ModelChoice,
	context: Context,
): Promise<void> {
	await host.root(
		async (root) => (await root.get(GoalsService, {})).validateSessionModel({ session, model }, root),
		context,
	);
}

type ContinuationModel =
	| { readonly kind: "change"; readonly choice: ModelChoice }
	| { readonly kind: "current" | "unavailable" };

export async function selectContinuationModel(options: {
	readonly override: ModelChoice | null;
	readonly readDefault: () => Promise<ModelChoice | null>;
	readonly current: () => Promise<ModelChoice | null>;
	readonly sessionModels: () => readonly (ModelChoice | null | undefined)[];
	readonly isOffered: (model: ModelChoice) => Promise<boolean>;
}): Promise<ContinuationModel> {
	const { override, readDefault, current, sessionModels, isOffered } = options;
	if (override && (await isOffered(override))) return { kind: "change", choice: override };
	const preferred = await readDefault();
	if (preferred && (await isOffered(preferred))) return { kind: "change", choice: preferred };
	const existing = await current();
	if (existing && (await isOffered(existing))) return { kind: "current" };
	// The conversation may still be using an earlier goal model whose grant has been revoked.
	for (const choice of sessionModels()) {
		if (choice && (await isOffered(choice))) return { kind: "change", choice };
	}
	return { kind: "unavailable" };
}

type Conversation = NonNullable<Awaited<ReturnType<OpenHarness["durable"]["conversation"]>>>;

export async function admitGoalContinuation(
	open: OpenHarness,
	args: {
		readonly convId: ConversationId;
		readonly prompt: string;
		readonly requestId: string;
		readonly session: SessionId;
		readonly linkedPlan: LinkedPlanProgress | null;
		readonly revision: number;
		/**
		 * `followUp` queues behind a running turn (turn-boundary admission);
		 * `reject` admits only into an idle conversation (activate/resume),
		 * so a busy conversation's own turn boundary stays in charge and no
		 * duplicate continuation is queued.
		 */
		readonly whenBusy?: "followUp" | "reject";
		readonly selectModel: (
			conversation: Conversation,
			rejected: readonly ModelChoice[],
		) => Promise<ContinuationModel>;
		readonly prepareModel: (conversation: Conversation, choice: ModelChoice) => Promise<boolean>;
	},
): Promise<SessionGoalSnapshot | null> {
	const { convId, prompt, requestId, session, linkedPlan, revision, selectModel, prepareModel } = args;
	const whenBusy = args.whenBusy ?? "followUp";
	const conv = await open.durable.conversation(convId, BACKGROUND_CONTEXT);
	if (!conv || open.closing) return null;

	// Budget recheck before model selection: tokens charged since the
	// boundary evaluation, or time elapsed while queued, may already have
	// crossed a limit. Transition instead of admitting another turn.
	const transitionIfBudgetLimited = async (): Promise<SessionGoalSnapshot | null> =>
		open.durable.commit(async (tx) => {
			const doc = await tx.doc(SessionGoalDoc);
			if (doc.status !== "active" || doc.revision !== revision) return null;
			const limit = budgetLimitReason(doc);
			if (limit === null) return null;
			doc.status = "budget_limited";
			doc.stopReason = limit;
			doc.revision += 1;
			doc.updatedAtMs = Date.now();
			return toSnapshot(session, doc, linkedPlan);
		}, BACKGROUND_CONTEXT);
	const limited = await transitionIfBudgetLimited();
	if (limited) return limited;

	let model: ContinuationModel = { kind: "unavailable" };
	const rejected: ModelChoice[] = [];
	// At most one attempt for each possible configured choice: goal, global, conversation, session.
	for (let attempt = 0; attempt < 4; attempt++) {
		const selected = await selectModel(conv, rejected);
		if (open.closing) return null;
		if (selected.kind !== "change") {
			model = selected;
			break;
		}
		// Check before changing Pi Roam's conversation settings and again before admitting any input.
		const before = await open.durable.snapshot(SessionGoalDoc, BACKGROUND_CONTEXT);
		if (open.closing || before?.status !== "active" || before.revision !== revision) return null;
		if (budgetLimitReason(before) !== null) return transitionIfBudgetLimited();
		if (await prepareModel(conv, selected.choice)) {
			model = selected;
			break;
		}
		// A grant can change (or the model can fail to load) while Pi Roam applies the choice.
		rejected.push(selected.choice);
	}
	if (open.closing) return null;
	const draft = inputDraft({ kind: "plugin", plugin: goalsPlugin.name, name: "Goals" }, prompt, []);
	try {
		return await open.durable.commit(async (tx) => {
			const doc = await tx.doc(SessionGoalDoc);
			if (doc.status !== "active" || doc.revision !== revision) return null;
			// Final budget recheck in the admission commit itself: a limit
			// crossed during model selection must not queue another turn.
			const limit = budgetLimitReason(doc);
			if (limit !== null) {
				doc.status = "budget_limited";
				doc.stopReason = limit;
				doc.revision += 1;
				doc.updatedAtMs = Date.now();
				return toSnapshot(session, doc, linkedPlan);
			}
			if (model.kind === "unavailable") {
				doc.status = "blocked";
				doc.stopReason = "Goals could not verify an available continuation model.";
				doc.revision += 1;
				doc.updatedAtMs = Date.now();
				return toSnapshot(session, doc, linkedPlan);
			}
			if (model.kind === "change") {
				// Keep the verified model and admission in the same Durable commit.
				await configure(tx, convId, {
					model: { provider: model.choice.provider, modelId: model.choice.model },
					thinkingLevel: model.choice.thinking,
				});
			}
			await conv.admit(tx, { ...draft, whenBusy, requestId });
			return null;
		}, BACKGROUND_CONTEXT);
	} catch (error) {
		// Idle-only admission raced a turn starting: that turn's boundary
		// evaluation owns the next continuation.
		if (whenBusy === "reject" && error instanceof ConversationBusy) return null;
		throw error;
	}
}

function sameModel(choice: ModelChoice | null | undefined, expected: ModelChoice): boolean {
	return (
		choice?.provider === expected.provider && choice.model === expected.model && choice.thinking === expected.thinking
	);
}

async function runningModel(conversation: Conversation, context: Context): Promise<ModelChoice | null> {
	const agent = await conversation.agent(context);
	return agent.model
		? {
				provider: agent.model.provider as ModelChoice["provider"],
				model: agent.model.modelId as ModelChoice["model"],
				thinking: agent.thinkingLevel,
			}
		: null;
}

class GoalCoordinator {
	readonly #listeners = new Set<(snap: SessionGoalSnapshot) => void>();

	subscribe(fn: (snap: SessionGoalSnapshot) => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	notify(snap: SessionGoalSnapshot): void {
		for (const fn of this.#listeners) fn(snap);
	}
}

import { GoalsPaneCloseRequests, serveGoalsPaneClose } from "./pane-close.worker.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveGoalsPaneClose(host);
	const coordinator = new GoalCoordinator();

	// Registered by the harness contribution, which owns model selection.
	// Pane mutations reach it through here so activating or resuming a goal
	// in an idle conversation starts work immediately instead of waiting
	// for an unrelated user turn to end.
	let admitIfIdle: ((snap: SessionGoalSnapshot, convId?: ConversationId) => Promise<void>) | null = null;

	const mutateAndNotify = async (
		open: OpenHarness,
		workerHost: Host<PiRoamPrincipal>,
		session: SessionId,
		fn: (doc: StoredGoalState, plan: LinkedPlanProgress | null) => void,
		ctx: Context,
		convId?: ConversationId,
	): Promise<SessionGoalSnapshot> => {
		const linkedPlan = await readLinkedPlan(workerHost, session, ctx);
		const snap = await open.durable.commit(async (tx) => {
			const doc = await tx.doc(SessionGoalDoc);
			fn(doc, linkedPlanOf(linkedPlan));
			return toSnapshot(session, doc, linkedPlan);
		}, ctx);
		coordinator.notify(snap);
		if (snap.status === "active" && admitIfIdle) {
			// Fire-and-forget: admission rechecks status, revision, budgets,
			// and idleness itself, and a busy conversation simply declines.
			void admitIfIdle(snap, convId).catch(() => {});
		}
		return snap;
	};

	// 1. Contribute `rcarmo__goals` Code Mode tools and bounded turn-continuation hook.
	contribute(host, goalsPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const sessionSettings = self.registry(SessionSettings);
		const session = runtime.value.session;

		const requireOpen = async (ctx: Context): Promise<OpenHarness> =>
			(await until(harness, (v) => v !== undefined && !v.closing, ctx))!;

		const readCurrent = async (ctx: Context): Promise<SessionGoalSnapshot> => {
			const open = await requireOpen(ctx);
			const [doc, linkedPlan] = await Promise.all([
				open.durable.snapshot(SessionGoalDoc, ctx),
				readLinkedPlan(runtime.value.host, session, ctx),
			]);
			return toSnapshot(session, doc ?? emptyStoredGoalState(), linkedPlan);
		};

		// Goal identity captured when a run starts (first `beforeRequest`),
		// so its responses and boundary are charged to that goal even if the
		// goal is replaced mid-run. Agent tools that activate a goal mid-run
		// adopt the run explicitly; pane activation mid-run does not, and is
		// admitted fresh at the boundary instead of charging the old run.
		const runGoalIdentity = new Map<string, GoalIdentity | null>();
		const adoptRunGoal = (convId: ConversationId, snap: SessionGoalSnapshot) => {
			if (snap.status === "active") runGoalIdentity.set(String(convId), goalIdentityOf(snap));
		};

		const readTool = defineTool({
			name: "rcarmo__goals__goal__read",
			description:
				"Read the session's active Goal, budgets, 3-strike counter, checkpoints, and linked Plan progress.",
			parameters: obj({}),
			structuredOutputSchema: SessionGoalSnapshotSchema,
			replay: "safe",
			execute: async (_args, _api, context) => answered(await readCurrent(context)),
		});

		const setTool = defineTool({
			name: "rcarmo__goals__goal__set",
			description:
				"Configure and optionally activate a bounded autonomous Goal for this session with optional acceptance rubric, modelOverride, and token/turn/duration budgets.",
			parameters: SetGoalInputSchema,
			structuredOutputSchema: SessionGoalSnapshotSchema,
			execute: async (input, api, context) => {
				const open = await requireOpen(context);
				if (input.modelOverride) {
					await validateGoalModel(runtime.value.host, session, input.modelOverride, context);
				}
				const nowMs = Date.now();
				const snap = await mutateAndNotify(
					open,
					runtime.value.host,
					session,
					(doc, plan) => {
						doc.objective = input.objective.trim();
						doc.rubric = input.rubric?.trim() || null;
						if (input.modelOverride !== undefined) {
							doc.modelOverride = input.modelOverride;
						}
						doc.budgets = {
							maxTokens: input.maxTokens !== undefined ? input.maxTokens : doc.budgets.maxTokens,
							maxTurns: input.maxTurns !== undefined ? input.maxTurns : (doc.budgets.maxTurns ?? 12),
							maxDurationMinutes:
								input.maxDurationMinutes !== undefined
									? input.maxDurationMinutes
									: doc.budgets.maxDurationMinutes,
						};
						const activate = input.activate !== false;
						doc.status = activate ? "active" : "paused";
						doc.stopReason = null;
						doc.tokensUsed = 0;
						doc.turnsUsed = 0;
						doc.consecutiveNoProgress = 0;
						doc.maxNoProgressStrikes = DEFAULT_MAX_NO_PROGRESS_STRIKES;
						doc.lastSeenPlanRevision = plan?.adopted ? plan.revision : 0;
						doc.lastSeenPlanCompleted = plan?.adopted ? plan.completed : 0;
						doc.turnCheckpointProgress = true;
						doc.startedAtMs = nowMs;
						doc.updatedAtMs = nowMs;
						doc.revision += 1;
					},
					context,
					api.conversationId,
				);
				adoptRunGoal(api.conversationId, snap);
				return answered(snap);
			},
		});

		const checkpointTool = defineTool({
			name: "rcarmo__goals__goal__checkpoint",
			description:
				"Record a Goal checkpoint (`note`, `progressMade`, and optional `status: 'active' | 'blocked' | 'complete'`), resetting the consecutive no-progress strike counter when progress is made.",
			parameters: CheckpointGoalInputSchema,
			structuredOutputSchema: SessionGoalSnapshotSchema,
			execute: async (input, api, context) => {
				const open = await requireOpen(context);
				const snap = await mutateAndNotify(
					open,
					runtime.value.host,
					session,
					(doc, plan) => applyCheckpointMutation(doc, input, plan, Date.now()),
					context,
					api.conversationId,
				);
				adoptRunGoal(api.conversationId, snap);
				return answered(snap);
			},
		});

		const pauseTool = defineTool({
			name: "rcarmo__goals__goal__pause",
			description: "Pause autonomous Goal continuation.",
			parameters: obj({}),
			structuredOutputSchema: SessionGoalSnapshotSchema,
			execute: async (_args, _api, context) => {
				const open = await requireOpen(context);
				return answered(
					await mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							if (doc.status === "active") {
								doc.status = "paused";
								doc.updatedAtMs = Date.now();
								doc.revision += 1;
							}
						},
						context,
					),
				);
			},
		});

		const resumeTool = defineTool({
			name: "rcarmo__goals__goal__resume",
			description: "Resume a paused, blocked, or budget-limited Goal and reset consecutive no-progress strikes.",
			parameters: obj({}),
			structuredOutputSchema: SessionGoalSnapshotSchema,
			execute: async (_args, api, context) => {
				const open = await requireOpen(context);
				const snap = await mutateAndNotify(
					open,
					runtime.value.host,
					session,
					(doc) => {
						if (doc.objective.trim()) {
							doc.status = "active";
							doc.stopReason = null;
							doc.consecutiveNoProgress = 0;
							doc.updatedAtMs = Date.now();
							doc.revision += 1;
						}
					},
					context,
					api.conversationId,
				);
				adoptRunGoal(api.conversationId, snap);
				return answered(snap);
			},
		});

		const stopTool = defineTool({
			name: "rcarmo__goals__goal__stop",
			description: "Stop the active Goal immediately.",
			parameters: obj({ reason: opt(str({ max: 500 })) }),
			structuredOutputSchema: SessionGoalSnapshotSchema,
			execute: async ({ reason }, _api, context) => {
				const open = await requireOpen(context);
				return answered(
					await mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							doc.status = "stopped";
							doc.stopReason = reason?.trim() || "Stopped.";
							doc.updatedAtMs = Date.now();
							doc.revision += 1;
						},
						context,
					),
				);
			},
		});

		const openPaneTool = defineTool({
			name: "rcarmo__goals__pane__open",
			description: "Open the Goals side-pane beside the conversation for everyone viewing this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: goalsPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: "rcarmo__goals__pane__close",
			description: "Close any open Goals side-pane tabs in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ closed: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(GoalsPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ closed: true as const });
			},
		});

		const readSettingsTool = defineTool({
			name: "rcarmo__goals__settings__read",
			description: "Read global Goals defaults (`defaultModel`).",
			parameters: obj({}),
			structuredOutputSchema: GoalsSettingsSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(
					await runtime.value.host.root(
						async (root) => (await root.get(GoalsService, {})).settings({}, root),
						context,
					),
				),
		});

		const dispatchContinuation = async (
			snap: SessionGoalSnapshot,
			convId: ConversationId,
			whenBusy: "followUp" | "reject",
		): Promise<void> => {
			const open = harness.value;
			if (!open || open.closing || snap.status !== "active") return;
			if (whenBusy === "reject") {
				const live = await open.durable.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
				if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) return;
			}
			const linkedPlan = snap.linkedPlan;
			const result = await admitGoalContinuation(open, {
				convId,
				prompt: buildGoalContinuationPrompt(snap, linkedPlan),
				requestId: `rcarmo.goals:rev${snap.revision}:turn${snap.turnsUsed}`,
				session,
				linkedPlan,
				revision: snap.revision,
				whenBusy,
				selectModel: async (conversation, rejected) => {
					const withDeadline = () => withAbortSignal(AbortSignal.timeout(1_000), BACKGROUND_CONTEXT);
					return selectContinuationModel({
						override: snap.modelOverride,
						readDefault: async () => {
							try {
								const settings = await runtime.value.host.root(
									async (root) => (await root.get(GoalsService, {})).settings({}, root),
									withDeadline(),
								);
								return settings.defaultModel;
							} catch {
								return null;
							}
						},
						current: () => runningModel(conversation, BACKGROUND_CONTEXT),
						sessionModels: () => {
							const settings = sessionSettings.value;
							return settings?.known && !settings.ended
								? [settings.conversations.get(String(convId) as ConversationKey)?.model, settings.model]
								: [];
						},
						isOffered: async (model) => {
							if (rejected.some((choice) => choice.provider === model.provider && choice.model === model.model))
								return false;
							try {
								await validateGoalModel(runtime.value.host, session, model, withDeadline());
								return true;
							} catch {
								return false;
							}
						},
					});
				},
				prepareModel: async (conversation, choice) => {
					const context = withAbortSignal(AbortSignal.timeout(8_000), BACKGROUND_CONTEXT);
					try {
						if (!sameModel(await runningModel(conversation, context), choice)) {
							const agent = open.objects?.agent;
							if (!agent?.setModel) return false;
							// The providers facet loads chat models from SessionSettings, not Durable's agent document.
							const key = String(convId) as ConversationKey;
							await agent.setModel({ conversation: key, model: choice }, context);
							await until(
								sessionSettings,
								(settings) =>
									settings?.known === true && sameModel(settings.conversations.get(key)?.model, choice),
								context,
							);
							await open.ready(context);
							const ready = await runningModel(conversation, context);
							if (ready?.provider !== choice.provider || ready.model !== choice.model) return false;
						}
						await validateGoalModel(runtime.value.host, session, choice, context);
						return true;
					} catch {
						return false;
					}
				},
			});
			if (result) coordinator.notify(result);
		};

		// Activate/resume admission: only into an idle conversation. A busy
		// conversation declines here (`whenBusy: "reject"` is the atomic
		// guard) and its run boundary admits the continuation instead.
		admitIfIdle = async (snap, convId) => {
			const open = harness.value;
			if (!open || open.closing || snap.status !== "active") return;
			const target = convId ?? (await open.durable.root(BACKGROUND_CONTEXT)).id;
			await dispatchContinuation(snap, target, "reject");
		};

		type RunEnding = "answered" | "failed" | "aborted" | "fresh";

		const handleRunEnd = async (convId: ConversationId, ending: RunEnding, identity: GoalIdentity | null) => {
			const open = harness.value;
			if (!open || open.closing) return;
			const linkedPlan = await readLinkedPlan(runtime.value.host, session, BACKGROUND_CONTEXT);

			let action: "continue" | "fresh" | null = null;
			const snap = await open.durable.commit(async (tx) => {
				const doc = await tx.doc(SessionGoalDoc);
				if (doc.status !== "active") return null;
				if (ending !== "fresh" && sameGoalIdentity(identity, doc)) {
					// Response tokens were charged as they landed; the boundary
					// counts the turn and checks plan, budgets, and breaker for
					// every ending — stop, length, error, and abort alike.
					const outcome = evaluateTurnBoundary(doc, 0, linkedPlanOf(linkedPlan), Date.now(), {
						ending,
						planUnknown: linkedPlan === "unknown",
					});
					if (outcome.shouldContinue) action = "continue";
				} else if (ending === "aborted") {
					// The goal was activated or replaced during a run the
					// operator then aborted: do not charge that run to it, and
					// do not auto-start work behind an abort. Resume admits it.
					doc.status = "paused";
					doc.stopReason = "Turn aborted; resume the goal to continue.";
					doc.revision += 1;
					doc.updatedAtMs = Date.now();
				} else {
					// Activated or replaced during this run (or the run never
					// reached the model): the old run is not charged to the new
					// goal; admit it fresh if the conversation is now idle.
					action = "fresh";
				}
				return toSnapshot(session, doc, linkedPlan);
			}, BACKGROUND_CONTEXT);

			if (!snap) return;
			coordinator.notify(snap);
			if (action === "continue") await dispatchContinuation(snap, convId, "followUp");
			else if (action === "fresh") await dispatchContinuation(snap, convId, "reject");
		};

		const extension = defineExtension({
			name: goalsPlugin.id("extension"),
			namespace: {
				name: "rcarmo__goals",
				description:
					"Bounded autonomous Goals: configure objectives, model overrides & budgets, record checkpoints, pause/resume/stop, and open or close the Goals pane.",
			},
			tools: [
				readTool,
				setTool,
				checkpointTool,
				pauseTool,
				resumeTool,
				stopTool,
				readSettingsTool,
				openPaneTool,
				closePaneTool,
			],
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(_request, api, context) {
						const key = String(api.conversationId);
						if (runGoalIdentity.has(key)) return undefined;
						let doc: StoredGoalState | undefined;
						try {
							doc = await api.snapshot(SessionGoalDoc, context);
						} catch {
							doc = undefined;
						}
						runGoalIdentity.set(key, doc?.status === "active" ? goalIdentityOf(doc) : null);
						// Execution recheck: a continuation queued before a limit
						// was crossed (or an ordinary turn after the duration
						// budget elapsed while idle) records `budget_limited`
						// now, so no further continuation is admitted. The run
						// itself cannot be cancelled from this hook.
						if (doc?.status === "active" && budgetLimitReason(doc) !== null) {
							const open = harness.value;
							if (open && !open.closing) {
								const revision = doc.revision;
								const linkedPlan = await readLinkedPlan(runtime.value.host, session, BACKGROUND_CONTEXT);
								const snap = await open.durable
									.commit(async (tx) => {
										const current = await tx.doc(SessionGoalDoc);
										if (current.status !== "active" || current.revision !== revision) return null;
										const limit = budgetLimitReason(current);
										if (limit === null) return null;
										current.status = "budget_limited";
										current.stopReason = limit;
										current.revision += 1;
										current.updatedAtMs = Date.now();
										return toSnapshot(session, current, linkedPlan);
									}, BACKGROUND_CONTEXT)
									.catch(() => null);
								if (snap) coordinator.notify(snap);
							}
						}
						return undefined;
					},
					async afterResponse(message, api) {
						// Charge every terminal response (tool rounds, length,
						// retryable errors) to the goal the run started under —
						// never to a goal activated or replaced since.
						const identity = runGoalIdentity.get(String(api.conversationId));
						if (!identity) return;
						const turnTokens =
							(message.usage?.input ?? 0) + (message.usage?.output ?? 0) + (message.usage?.cacheWrite ?? 0);
						if (turnTokens <= 0) return;
						const open = harness.value;
						if (!open || open.closing) return;
						await open.durable
							.commit(async (tx) => {
								const doc = await tx.doc(SessionGoalDoc);
								if (doc.status === "active" && sameGoalIdentity(identity, doc)) {
									doc.tokensUsed += Math.round(turnTokens);
								}
							}, BACKGROUND_CONTEXT)
							.catch(() => {});
					},
					onRunEnd(end, api) {
						const key = String(api.conversationId);
						const identity = runGoalIdentity.get(key) ?? null;
						runGoalIdentity.delete(key);
						// `onRunEnd` is the one boundary every run reaches:
						// answered (stop/length/terminate), failed (error, no
						// model, faulted), or aborted — an abort may never
						// reach `afterResponse` at all.
						const ending: RunEnding =
							end.kind === "answered" || end.reason === "turn_limit"
								? "answered"
								: end.reason === "aborted"
									? "aborted"
									: end.reason === "nothing_to_answer" || end.reason === "reset"
										? "fresh"
										: "failed";
						void handleRunEnd(api.conversationId, ending, identity).catch(() => {});
					},
				}),
			],
		});

		self.contribute(HarnessPlugins, [extension]);
	});

	// 2. Serve `SessionGoal` on the worker with RBAC `read` & `send` ticks (`admitBySessionAccess`).
	host.serve(
		SessionGoal,
		({ session }, _principal, _admitted, self) => {
			const runtime = self.registry(WorkerRuntime);
			const harness = self.registry(SessionHarness);
			const cell = self.writable<SessionGoalSnapshot>(toSnapshot(session, emptyStoredGoalState(), null));

			const requireOpen = async (ctx: Context): Promise<OpenHarness> =>
				(await until(harness, (v) => v !== undefined && !v.closing, ctx))!;

			// Revision-monotonic publication, as Plan's `publishPlan`: a
			// delayed refresh must not overwrite a newer mutation, and a
			// mutation during a refresh must not be missed.
			let notifySeq = 0;
			const publish = (snap: SessionGoalSnapshot) => {
				if (shouldPublishGoalSnapshot(cell.value.revision, snap.revision)) cell.set(snap);
			};

			const refreshCell = async (ctx: Context): Promise<SessionGoalSnapshot> => {
				const seqAtStart = notifySeq;
				const open = await requireOpen(ctx);
				const [doc, linkedPlan] = await Promise.all([
					open.durable.snapshot(SessionGoalDoc, ctx),
					readLinkedPlan(runtime.value.host, session, ctx),
				]);
				const snap = toSnapshot(session, doc ?? emptyStoredGoalState(), linkedPlan);
				// Publish only if no mutation landed during the read; that
				// mutation's notification already published a newer snapshot.
				// Equal revision is allowed here so a fresh Plan read still
				// reaches the cell when the goal itself has not changed.
				if (notifySeq === seqAtStart && snap.revision >= cell.value.revision) cell.set(snap);
				return snap;
			};

			self.onLive(async (ctx) => {
				// Subscribe before refreshing, so a mutation during the
				// initial read is published rather than lost.
				const unsub = coordinator.subscribe((snap) => {
					notifySeq += 1;
					publish(snap);
				});
				await refreshCell(ctx).catch(() => {});
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					unsub();
				}
			});

			return {
				goal: () => self.derive([cell], ([g]) => g),
				readGoal: async (_args, ctx) => refreshCell(ctx),
				setGoal: async (input, ctx) => {
					const open = await requireOpen(ctx);
					if (input.modelOverride) {
						await validateGoalModel(runtime.value.host, session, input.modelOverride, ctx);
					}
					const nowMs = Date.now();
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc, plan) => {
							if (input.expectedRevision !== undefined && doc.revision !== input.expectedRevision) {
								throw invalid(
									"args",
									"The goal changed while you were editing. Copy your draft and reopen the editor to review the current goal.",
								);
							}
							doc.objective = input.objective.trim();
							doc.rubric = input.rubric?.trim() || null;
							if (input.modelOverride !== undefined) {
								doc.modelOverride = input.modelOverride;
							}
							doc.budgets = {
								maxTokens: input.maxTokens !== undefined ? input.maxTokens : null,
								maxTurns: input.maxTurns !== undefined ? input.maxTurns : 12,
								maxDurationMinutes: input.maxDurationMinutes !== undefined ? input.maxDurationMinutes : null,
							};
							doc.status = input.activate !== false ? "active" : "paused";
							doc.stopReason = null;
							doc.tokensUsed = 0;
							doc.turnsUsed = 0;
							doc.consecutiveNoProgress = 0;
							doc.maxNoProgressStrikes = DEFAULT_MAX_NO_PROGRESS_STRIKES;
							doc.lastSeenPlanRevision = plan?.adopted ? plan.revision : 0;
							doc.lastSeenPlanCompleted = plan?.adopted ? plan.completed : 0;
							doc.turnCheckpointProgress = true;
							doc.startedAtMs = nowMs;
							doc.updatedAtMs = nowMs;
							doc.revision += 1;
						},
						ctx,
					);
				},
				checkpoint: async (input, ctx) => {
					const open = await requireOpen(ctx);
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc, plan) => applyCheckpointMutation(doc, input, plan, Date.now()),
						ctx,
					);
				},
				pause: async (_args, ctx) => {
					const open = await requireOpen(ctx);
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							doc.status = "paused";
							doc.updatedAtMs = Date.now();
							doc.revision += 1;
						},
						ctx,
					);
				},
				resume: async (_args, ctx) => {
					const open = await requireOpen(ctx);
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							if (doc.objective.trim()) {
								doc.status = "active";
								doc.stopReason = null;
								doc.consecutiveNoProgress = 0;
								doc.updatedAtMs = Date.now();
								doc.revision += 1;
							}
						},
						ctx,
					);
				},
				stop: async ({ reason }, ctx) => {
					const open = await requireOpen(ctx);
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							doc.status = "stopped";
							doc.stopReason = reason?.trim() || "Stopped by operator.";
							doc.updatedAtMs = Date.now();
							doc.revision += 1;
						},
						ctx,
					);
				},
				reset: async (_args, ctx) => {
					const open = await requireOpen(ctx);
					return mutateAndNotify(
						open,
						runtime.value.host,
						session,
						(doc) => {
							const fresh = emptyStoredGoalState();
							Object.assign(doc, fresh, { revision: doc.revision + 1 });
						},
						ctx,
					);
				},
			};
		},
		{ admit: admitBySessionAccess(SessionGoal) },
	);
});
