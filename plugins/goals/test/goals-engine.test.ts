import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, TEST_PLACES, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import {
	applyAgentResumeMutation,
	applyAgentSetGoalMutation,
	applyCheckpointMutation,
	applyPaneSetGoalMutation,
	emptyStoredGoalState,
	evaluateTurnBoundary,
} from "../contract.ts";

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

it("agent set is tighten-only, never resets counters, and cannot reactivate terminal goals (#188)", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Bounded";
	doc.status = "active";
	doc.budgets = { maxTokens: 5000, maxTurns: 10, maxDurationMinutes: 30 };
	doc.tokensUsed = 4000;
	doc.turnsUsed = 9;
	doc.consecutiveNoProgress = 2;
	doc.startedAtMs = 1_000_000;

	// Nulls and raises are clamped to the existing bounds; counters/start survive.
	applyAgentSetGoalMutation(
		doc,
		{ objective: "Bounded harder", maxTokens: null, maxTurns: 500, maxDurationMinutes: null },
		null,
		2_000_000,
	);
	assert.deepEqual(doc.budgets, { maxTokens: 5000, maxTurns: 10, maxDurationMinutes: 30 });
	assert.equal(doc.tokensUsed, 4000);
	assert.equal(doc.turnsUsed, 9);
	assert.equal(doc.consecutiveNoProgress, 2);
	assert.equal(doc.startedAtMs, 1_000_000);
	assert.equal(doc.status, "active");

	// Tightening works, including bounding a previously unbounded budget.
	applyAgentSetGoalMutation(doc, { objective: "Bounded harder", maxTokens: 4500, maxTurns: 10 }, null, 2_100_000);
	assert.equal(doc.budgets.maxTokens, 4500);
	const unbounded = emptyStoredGoalState();
	applyAgentSetGoalMutation(unbounded, { objective: "Fresh", maxTokens: 1000, maxTurns: 500 }, null, 2_200_000);
	assert.equal(unbounded.budgets.maxTokens, 1000);
	assert.equal(unbounded.budgets.maxTurns, 12); // default bound cannot be raised by tools
	assert.equal(unbounded.status, "active");
	assert.equal(unbounded.startedAtMs, 2_200_000);

	// Terminal states: agent set/resume/checkpoint cannot reactivate.
	for (const status of ["blocked", "budget_limited", "complete", "stopped"] as const) {
		doc.status = status;
		applyAgentSetGoalMutation(doc, { objective: "Again", maxTurns: null, activate: true }, null, 3_000_000);
		assert.equal(doc.status, status);
		applyAgentResumeMutation(doc, 3_100_000);
		assert.equal(doc.status, status);
		applyCheckpointMutation(doc, { note: "trust me", progressMade: true, status: "active" }, null, 3_200_000);
		assert.equal(doc.status, status);
		assert.equal(doc.tokensUsed, 4000);
	}

	// Paused is the one agent-resumable state, and strikes are not reset.
	doc.status = "paused";
	applyAgentResumeMutation(doc, 3_300_000);
	assert.equal(doc.status, "active");
	assert.equal(doc.consecutiveNoProgress, 2);
});

it("pane set preserves omitted budgets, explicit null clears, and resets counters (#188)", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Old";
	doc.status = "budget_limited";
	doc.budgets = { maxTokens: 5000, maxTurns: 10, maxDurationMinutes: 30 };
	doc.tokensUsed = 5000;
	doc.turnsUsed = 10;

	// Editing only the objective keeps every budget.
	applyPaneSetGoalMutation(doc, { objective: "Edited" }, null, 4_000_000);
	assert.deepEqual(doc.budgets, { maxTokens: 5000, maxTurns: 10, maxDurationMinutes: 30 });
	assert.equal(doc.status, "active");
	assert.equal(doc.tokensUsed, 0);
	assert.equal(doc.turnsUsed, 0);
	assert.equal(doc.startedAtMs, 4_000_000);

	// Explicit null is the operator's way to remove a bound.
	applyPaneSetGoalMutation(doc, { objective: "Edited", maxTokens: null, maxTurns: 20 }, null, 4_100_000);
	assert.deepEqual(doc.budgets, { maxTokens: null, maxTurns: 20, maxDurationMinutes: 30 });
});

it("breaker counts only net-new completed Plan steps, not checkpoints or revisions (#188)", () => {
	const doc = emptyStoredGoalState();
	doc.objective = "Ship";
	doc.status = "active";
	doc.budgets = { maxTokens: null, maxTurns: 50, maxDurationMinutes: null };
	doc.startedAtMs = 1_000_000;
	const plan = (revision: number, completed: number) => ({
		adopted: true,
		revision,
		completed,
		total: 5,
		percent: completed * 20,
		nextStep: "next",
	});

	// Self-attested checkpoint progress (explicit or defaulted) does not reset strikes.
	applyCheckpointMutation(doc, { note: "progress!", progressMade: true }, plan(1, 0), 1_010_000);
	applyCheckpointMutation(doc, { note: "also progress" }, plan(1, 0), 1_020_000);
	assert.equal(doc.checkpoints[0]?.progressMade, false);
	assert.equal(doc.checkpoints[1]?.progressMade, true);
	evaluateTurnBoundary(doc, 10, plan(1, 0), 1_060_000);
	assert.equal(doc.consecutiveNoProgress, 1);

	// Plan revision bump without a completed increase is not progress.
	evaluateTurnBoundary(doc, 10, plan(2, 0), 1_120_000);
	assert.equal(doc.consecutiveNoProgress, 2);

	// A net-new completed step resets strikes.
	evaluateTurnBoundary(doc, 10, plan(3, 1), 1_180_000);
	assert.equal(doc.consecutiveNoProgress, 0);

	// Un-completing then re-completing the same step manufactures nothing.
	evaluateTurnBoundary(doc, 10, plan(4, 0), 1_240_000);
	assert.equal(doc.consecutiveNoProgress, 1);
	evaluateTurnBoundary(doc, 10, plan(5, 1), 1_300_000);
	assert.equal(doc.consecutiveNoProgress, 2);
	evaluateTurnBoundary(doc, 10, plan(6, 2), 1_360_000);
	assert.equal(doc.consecutiveNoProgress, 0);
});
