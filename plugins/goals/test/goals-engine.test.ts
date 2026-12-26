import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, TEST_PLACES, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	ConversationBusy,
	fauxAssistantMessage,
	fauxToolCall,
	LiveDoc,
	type LiveState,
	type RunEnd,
} from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import {
	applyCheckpointMutation,
	budgetLimitReason,
	deriveLinkedPlanProgress,
	emptyStoredGoalState,
	evaluateTurnBoundary,
	goalIdentityOf,
	type StoredGoalState,
	sameGoalIdentity,
	shouldPublishGoalSnapshot,
} from "../contract.ts";
import { admitGoalContinuation, goalRunEnding } from "../worker.ts";

it("enforces token/turn/time budgets, rcarmo.plan completion, and the 3-strike no-progress circuit breaker", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Ship feature";
	doc.status = "active";
	doc.budgets = { maxTokens: 5000, maxTurns: 10, maxDurationMinutes: 30 };
	doc.startedAtMs = 1_000_000;

	// Strike 1 (no plan progress, no checkpoint)
	const t1 = evaluateTurnBoundary(doc, 400, null, 1_060_000);
	assert.equal(t1.shouldContinue, true);
	assert.equal(doc.consecutiveNoProgress, 1);

	// Strike 2
	const t2 = evaluateTurnBoundary(doc, 400, null, 1_120_000);
	assert.equal(t2.shouldContinue, true);
	assert.equal(doc.consecutiveNoProgress, 2);

	// Advancing `rcarmo.plan` resets no-progress strikes to 0!
	const t3 = evaluateTurnBoundary(
		doc,
		400,
		{ adopted: true, revision: 2, completed: 1, total: 3, percent: 33, nextStep: "Step 2" },
		1_180_000,
	);
	assert.equal(t3.shouldContinue, true);
	assert.equal(doc.consecutiveNoProgress, 0);

	// Now 3 consecutive unadvancing turns trip the 3-strike circuit breaker -> `blocked`!
	const fixedPlan = { adopted: true, revision: 2, completed: 1, total: 3, percent: 33, nextStep: "Step 2" };
	assert.equal(evaluateTurnBoundary(doc, 300, fixedPlan, 1_200_000).shouldContinue, true);
	assert.equal(evaluateTurnBoundary(doc, 300, fixedPlan, 1_220_000).shouldContinue, true);
	const tripped = evaluateTurnBoundary(doc, 300, fixedPlan, 1_240_000);
	assert.equal(tripped.shouldContinue, false);
	assert.equal(tripped.nextStatus, "blocked");
	assert.match(doc.stopReason ?? "", /Circuit breaker tripped/);

	// Resume + complete all plan steps -> transitions automatically to `complete`!
	doc.status = "active";
	doc.consecutiveNoProgress = 0;
	const completed = evaluateTurnBoundary(
		doc,
		200,
		{ adopted: true, revision: 4, completed: 3, total: 3, percent: 100, nextStep: null },
		1_260_000,
	);
	assert.equal(completed.shouldContinue, false);
	assert.equal(completed.nextStatus, "complete");

	// Token budget exhaustion -> `budget_limited`!
	doc.status = "active";
	applyCheckpointMutation(doc, { note: "Re-opened for perf pass", progressMade: true }, null, 1_270_000);
	const overBudget = evaluateTurnBoundary(doc, 4000, null, 1_280_000);
	assert.equal(overBudget.shouldContinue, false);
	assert.equal(overBudget.nextStatus, "budget_limited");
});

it("executes rcarmo__goals Code Mode tools end-to-end in an isolated session worker", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "goals-isolated-"));
	const pluginDir = await stagePlugin(isolated, "goals");

	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, context);
		try {
			let toolOutput = "";
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const set = await tools.rcarmo__goals__goal__set({
									objective: "Verify end-to-end goal lifecycle",
									rubric: "All assertions pass",
									maxTurns: 5,
									activate: true
								});
								const cp = await tools.rcarmo__goals__goal__checkpoint({
									note: "Completed verification",
									progressMade: true,
									status: "complete"
								});
								await tools.rcarmo__goals__pane__open({});
								await tools.rcarmo__goals__pane__close({});
								return { initialStatus: set.status, finalStatus: cp.status, checkpoints: cp.checkpoints.length };
							`,
						}),
						{ stopReason: "toolUse" },
					),
				(req) => {
					toolOutput = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Goal completed.");
				},
			]);

			const turn = await harness.ask("Run goal lifecycle", context);
			assert.equal(turn.status, "done");
			assert.match(toolOutput, /\\"initialStatus\\":\\"active\\"/);
			assert.match(toolOutput, /\\"finalStatus\\":\\"complete\\"/);
			assert.match(toolOutput, /\\"checkpoints\\":1/);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
		await rm(isolated, { recursive: true, force: true });
	}
});

it("derives linked Plan progress from plan[] statuses, not a nonexistent summary", () => {
	const progress = deriveLinkedPlanProgress({
		adopted: true,
		revision: 7,
		plan: [
			{ step: "One", status: "completed" },
			{ step: "Two", status: "completed" },
			{ step: "Three", status: "in_progress" },
			{ step: "Four", status: "pending" },
		],
		summary: { total: 99, completed: 99, percent: 99 },
	});
	assert.deepEqual(progress, {
		adopted: true,
		revision: 7,
		completed: 2,
		total: 4,
		percent: 50,
		nextStep: "Three",
	});
	assert.equal(deriveLinkedPlanProgress({ adopted: true, revision: 1, plan: [] })?.percent, 0);
	// Malformed payloads are unknown, never a fabricated zero.
	assert.equal(deriveLinkedPlanProgress(null), null);
	assert.equal(deriveLinkedPlanProgress({ adopted: true }), null);
	assert.equal(deriveLinkedPlanProgress({ adopted: true, revision: 1, plan: [{ step: "x" }, "junk"] }), null);
	assert.equal(
		deriveLinkedPlanProgress({ adopted: true, revision: 1, plan: [{ step: "x", status: "unknown" }] }),
		null,
	);
	assert.equal(deriveLinkedPlanProgress({ adopted: "false", revision: 1, plan: [] }), null);
	assert.equal(deriveLinkedPlanProgress({ adopted: true, revision: "1", plan: [] }), null);

	// Derived completion drives goal auto-complete.
	const doc = emptyStoredGoalState();
	doc.objective = "Finish the plan";
	doc.status = "active";
	doc.startedAtMs = 1_000;
	const done = deriveLinkedPlanProgress({
		adopted: true,
		revision: 3,
		plan: [
			{ step: "One", status: "completed" },
			{ step: "Two", status: "completed" },
		],
	});
	assert.equal(evaluateTurnBoundary(doc, 10, done, 2_000).nextStatus, "complete");
});

it("rechecks budgets, goal identity, and live-cell monotonicity", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Bounded";
	doc.status = "active";
	doc.startedAtMs = 0;
	doc.budgets = { maxTokens: 1_000, maxTurns: 2, maxDurationMinutes: 10 };
	assert.equal(budgetLimitReason(doc, 60_000), null);
	doc.tokensUsed = 1_000;
	assert.match(budgetLimitReason(doc, 60_000) ?? "", /Token budget/);
	doc.tokensUsed = 0;
	doc.turnsUsed = 2;
	assert.match(budgetLimitReason(doc, 60_000) ?? "", /Turn budget/);
	doc.turnsUsed = 0;
	assert.match(budgetLimitReason(doc, 600_000) ?? "", /Time budget/);

	const identity = goalIdentityOf(doc);
	assert.equal(sameGoalIdentity(identity, doc), true);
	// Tightening a budget keeps identity; a replacement goal does not.
	doc.budgets.maxTokens = 500;
	assert.equal(sameGoalIdentity(identity, doc), true);
	assert.equal(sameGoalIdentity(identity, { ...doc, startedAtMs: 5 }), false);
	assert.equal(sameGoalIdentity(identity, { ...doc, objective: "Other" }), false);
	assert.equal(sameGoalIdentity(null, doc), false);

	assert.equal(shouldPublishGoalSnapshot(5, 6), true);
	assert.equal(shouldPublishGoalSnapshot(5, 5), false);
	assert.equal(shouldPublishGoalSnapshot(5, 4), false);
});

it("honours aborts and failures after a model has answered", () => {
	const answered: RunEnd = {
		kind: "answered",
		reason: "answer",
		first: 1 as never,
		last: 2 as never,
		answer: 2 as never,
		taskId: "run" as never,
	};
	assert.equal(goalRunEnding(answered), "answered");
	assert.equal(goalRunEnding({ ...answered, cut: "aborted" }), "aborted");
	assert.equal(goalRunEnding({ ...answered, cut: "faulted" }), "failed");
	assert.equal(goalRunEnding({ kind: "unanswered", taskId: answered.taskId, reason: "no_model" }), "failed");
});

it("counts failed and aborted endings instead of leaving the goal active", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Survive errors";
	doc.status = "active";
	doc.startedAtMs = 0;
	doc.budgets = { maxTokens: null, maxTurns: null, maxDurationMinutes: null };
	const failed = { ending: "failed" } as const;
	const plan = { adopted: true, total: 3, completed: 0, percent: 0, nextStep: "First", revision: 1 };
	for (let i = 1; i <= 3; i++) {
		// Checkpoints and rewrites without new completed steps cannot clear a failed run's strike.
		applyCheckpointMutation(doc, { note: "Trying again", progressMade: true }, null, i * 1_000);
		const end = evaluateTurnBoundary(doc, 0, { ...plan, revision: i }, i * 1_000, failed);
		assert.equal(doc.turnsUsed, i);
		assert.equal(doc.consecutiveNoProgress, i);
		assert.equal(end.nextStatus, i === 3 ? "blocked" : "active");
	}
	assert.match(doc.stopReason ?? "", /last run failed/);

	// An aborted run counts the turn and pauses; it never auto-continues.
	doc.status = "active";
	doc.consecutiveNoProgress = 0;
	const aborted = evaluateTurnBoundary(doc, 0, null, 4_000, { ending: "aborted" });
	assert.equal(aborted.shouldContinue, false);
	assert.equal(aborted.nextStatus, "paused");
	assert.equal(doc.turnsUsed, 4);

	// Unknown Plan progress neither resets nor increments strikes.
	doc.status = "active";
	doc.consecutiveNoProgress = 2;
	evaluateTurnBoundary(doc, 0, null, 5_000, { planUnknown: true });
	assert.equal(doc.consecutiveNoProgress, 2);
});

it("admission rechecks budgets, staleness, busyness, and model availability", async () => {
	const makeDoc = (): StoredGoalState => {
		const doc = emptyStoredGoalState();
		doc.objective = "Admit carefully";
		doc.status = "active";
		doc.revision = 3;
		doc.startedAtMs = 0;
		doc.budgets = { maxTokens: 1_000, maxTurns: 12, maxDurationMinutes: null };
		return doc;
	};
	const choice = { provider: "p", model: "m", thinking: "off" } as never;
	const run = async (
		doc: StoredGoalState,
		overrides: {
			live?: () => Partial<LiveState>;
			admitError?: Error;
			selectModel?: () => Promise<never>;
			prepareModel?: () => Promise<boolean>;
		} = {},
	) => {
		const admitted: unknown[] = [];
		const open = {
			closing: false,
			durable: {
				conversation: async () => ({
					admit: async (_tx: unknown, draft: unknown) => {
						if (overrides.admitError) throw overrides.admitError;
						admitted.push(draft);
					},
				}),
				snapshot: async (token: unknown) => (token === LiveDoc ? (overrides.live?.() ?? {}) : doc),
				commit: async (fn: (tx: { doc: (token: unknown) => Promise<unknown> }) => Promise<unknown>) =>
					fn({ doc: async (token) => (token === LiveDoc ? (overrides.live?.() ?? {}) : doc) }),
			},
		};
		const result = await admitGoalContinuation(open as unknown as Parameters<typeof admitGoalContinuation>[0], {
			convId: "conv" as never,
			session: "session" as never,
			prompt: "Continue",
			requestId: "req",
			linkedPlan: null,
			revision: 3,
			selectModel: overrides.selectModel ?? (async () => ({ kind: "current" }) as never),
			prepareModel: overrides.prepareModel ?? (async () => true),
		});
		return { result, admitted };
	};

	// Budget crossed since evaluation: transition, never admit, never select a model.
	const overBudget = makeDoc();
	overBudget.tokensUsed = 1_500;
	let selected = false;
	const limited = await run(overBudget, {
		selectModel: async () => {
			selected = true;
			return { kind: "current" } as never;
		},
	});
	assert.equal(limited.result?.status, "budget_limited");
	assert.equal(limited.admitted.length, 0);
	assert.equal(selected, false);

	// Paused during model selection: no model change, no admission.
	const paused = makeDoc();
	let prepared = false;
	const stalePause = await run(paused, {
		selectModel: async () => {
			paused.status = "paused";
			paused.revision += 1;
			return { kind: "change", choice } as never;
		},
		prepareModel: async () => {
			prepared = true;
			return true;
		},
	});
	assert.equal(stalePause.result, null);
	assert.equal(stalePause.admitted.length, 0);
	assert.equal(prepared, false);

	// Edited during model preparation: revision guard refuses admission.
	const edited = makeDoc();
	const staleEdit = await run(edited, {
		selectModel: async () => ({ kind: "change", choice }) as never,
		prepareModel: async () => {
			edited.revision += 1;
			return true;
		},
	});
	assert.equal(staleEdit.result, null);
	assert.equal(staleEdit.admitted.length, 0);

	// Idle-only admission racing a starting turn declines quietly.
	const busy = makeDoc();
	const declined = await run(busy, { admitError: new ConversationBusy(1 as never) });
	assert.equal(declined.result, null);
	assert.equal(busy.status, "active");

	// If another run starts during model selection, leave it in charge, even if selection found no model.
	const raced = makeDoc();
	let running = false;
	const racedResult = await run(raced, {
		live: () => (running ? { run: {} as never } : {}),
		selectModel: async () => {
			running = true;
			return { kind: "unavailable" } as never;
		},
	});
	assert.equal(racedResult.result, null);
	assert.equal(racedResult.admitted.length, 0);
	assert.equal(raced.status, "active");

	// No eligible model blocks instead of dispatching.
	const noModel = makeDoc();
	let attempts = 0;
	const blocked = await run(noModel, {
		selectModel: async () => (attempts++ === 0 ? { kind: "change", choice } : { kind: "unavailable" }) as never,
		prepareModel: async () => false,
	});
	assert.equal(blocked.result?.status, "blocked");
	assert.equal(blocked.admitted.length, 0);
});
