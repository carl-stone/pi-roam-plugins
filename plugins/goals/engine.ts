// Pure state transitions, budget limiters, `rcarmo.plan` progress correlation,
// and 3-strike no-progress circuit breaker for `rcarmo.goals`.

import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import type { CheckpointGoalInput, GoalCheckpoint, GoalStatus, SetGoalInput } from "./contract.ts";

export const DEFAULT_MAX_NO_PROGRESS_STRIKES = 3;
const MAX_CHECKPOINTS = 30;

export function formatGoalModelLabel(choice: ModelChoice, rows: readonly ProviderRows[] | undefined): string {
	if (rows) {
		for (const row of rows) {
			if (row.provider !== choice.provider) continue;
			const found = row.models.find((m) => m.model === choice.model);
			if (found) return `${found.name} (${row.name})`;
		}
	}
	return choice.model;
}

export interface LinkedPlanProgress {
	readonly adopted: boolean;
	readonly revision: number;
	readonly completed: number;
	readonly total: number;
	readonly percent: number;
	readonly nextStep: string | null;
}

export type StoredGoalState = {
	revision: number;
	objective: string;
	rubric: string | null;
	status: GoalStatus;
	stopReason: string | null;
	modelOverride?: ModelChoice | null;
	budgets: {
		maxTokens: number | null;
		maxTurns: number | null;
		maxDurationMinutes: number | null;
	};
	tokensUsed: number;
	turnsUsed: number;
	consecutiveNoProgress: number;
	maxNoProgressStrikes: number;
	lastSeenPlanRevision: number;
	lastSeenPlanCompleted: number;
	turnCheckpointProgress: boolean;
	startedAtMs: number | null;
	updatedAtMs: number | null;
	checkpoints: Array<{
		turn: number;
		status: GoalStatus;
		progressMade: boolean;
		note: string;
		planCompleted: number | null;
		planTotal: number | null;
		timestampMs: number;
	}>;
};

export function emptyStoredGoalState(): StoredGoalState {
	return {
		revision: 0,
		objective: "",
		rubric: null,
		status: "idle",
		stopReason: null,
		modelOverride: null,
		budgets: {
			maxTokens: null,
			maxTurns: 12,
			maxDurationMinutes: null,
		},
		tokensUsed: 0,
		turnsUsed: 0,
		consecutiveNoProgress: 0,
		maxNoProgressStrikes: DEFAULT_MAX_NO_PROGRESS_STRIKES,
		lastSeenPlanRevision: 0,
		lastSeenPlanCompleted: 0,
		turnCheckpointProgress: false,
		startedAtMs: null,
		updatedAtMs: null,
		checkpoints: [],
	};
}

export interface TurnBoundaryOutcome {
	readonly shouldContinue: boolean;
	readonly nextStatus: GoalStatus;
	readonly stopReason: string | null;
}

/**
 * Evaluates a finished assistant turn (`stopReason === "stop"`) against:
 * 1. Explicit completion via `rcarmo.plan` when all adopted plan steps are `completed`
 * 2. Token, turn, and wall-clock time budgets (`budget_limited`)
 * 3. Progress detection across `rcarmo.plan` revisions/completions + `goal__checkpoint`, tripping the
 *    3-strike no-progress circuit breaker (`blocked`) after 3 consecutive unadvancing turns!
 */
export function evaluateTurnBoundary(
	doc: StoredGoalState,
	turnTokens: number,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
): TurnBoundaryOutcome {
	if (doc.status !== "active") {
		return { shouldContinue: false, nextStatus: doc.status, stopReason: doc.stopReason };
	}

	doc.tokensUsed += Math.max(0, Math.round(turnTokens));
	doc.turnsUsed += 1;
	doc.updatedAtMs = nowMs;
	doc.revision += 1;

	// Only a net-new completed Plan step counts as progress. A revision bump
	// (rewording, toggling a checkbox back and forth) does not, and the
	// completed high-water mark never rewinds, so un-completing and
	// re-completing the same step cannot manufacture progress either.
	let planProgressed = false;
	if (plan?.adopted) {
		if (plan.completed > doc.lastSeenPlanCompleted) {
			planProgressed = true;
		}
		doc.lastSeenPlanRevision = plan.revision;
		doc.lastSeenPlanCompleted = Math.max(doc.lastSeenPlanCompleted, plan.completed);

		// If all adopted plan checklist steps are complete, complete the goal cleanly!
		if (plan.total > 0 && plan.completed >= plan.total) {
			doc.status = "complete";
			doc.stopReason = "All session Plan checklist steps completed.";
			doc.consecutiveNoProgress = 0;
			doc.turnCheckpointProgress = false;
			return { shouldContinue: false, nextStatus: "complete", stopReason: doc.stopReason };
		}
	}

	const madeProgress = doc.turnCheckpointProgress || planProgressed;
	doc.turnCheckpointProgress = false;

	if (madeProgress) {
		doc.consecutiveNoProgress = 0;
	} else {
		doc.consecutiveNoProgress += 1;
	}

	// Check 1: Token budget
	if (doc.budgets.maxTokens !== null && doc.tokensUsed >= doc.budgets.maxTokens) {
		doc.status = "budget_limited";
		doc.stopReason = `Token budget reached (${doc.tokensUsed} / ${doc.budgets.maxTokens} tokens).`;
		return { shouldContinue: false, nextStatus: "budget_limited", stopReason: doc.stopReason };
	}

	// Check 2: Turn budget
	if (doc.budgets.maxTurns !== null && doc.turnsUsed >= doc.budgets.maxTurns) {
		doc.status = "budget_limited";
		doc.stopReason = `Turn budget reached (${doc.turnsUsed} / ${doc.budgets.maxTurns} turns).`;
		return { shouldContinue: false, nextStatus: "budget_limited", stopReason: doc.stopReason };
	}

	// Check 3: Wall-clock duration budget
	if (doc.budgets.maxDurationMinutes !== null && doc.startedAtMs !== null) {
		const elapsedMinutes = (nowMs - doc.startedAtMs) / 60_000;
		if (elapsedMinutes >= doc.budgets.maxDurationMinutes) {
			doc.status = "budget_limited";
			doc.stopReason = `Time budget reached (${elapsedMinutes.toFixed(1)} / ${doc.budgets.maxDurationMinutes} min).`;
			return { shouldContinue: false, nextStatus: "budget_limited", stopReason: doc.stopReason };
		}
	}

	// Check 4: 3-strike no-progress circuit breaker!
	const strikeLimit = Math.max(1, doc.maxNoProgressStrikes || DEFAULT_MAX_NO_PROGRESS_STRIKES);
	if (doc.consecutiveNoProgress >= strikeLimit) {
		doc.status = "blocked";
		doc.stopReason = `Circuit breaker tripped after ${doc.consecutiveNoProgress} consecutive turns without progress.`;
		return { shouldContinue: false, nextStatus: "blocked", stopReason: doc.stopReason };
	}

	return { shouldContinue: true, nextStatus: "active", stopReason: null };
}

/** Statuses an agent must not reactivate; only the pane (`send` tick) can. */
const AGENT_TERMINAL_STATUSES: ReadonlySet<GoalStatus> = new Set(["blocked", "budget_limited", "complete", "stopped"]);

/**
 * Tighten-only budget merge for agent tools: an omitted or `null` request
 * keeps the existing bound, a finite request can only lower it (or bound a
 * previously unbounded budget). Raising/removing a budget is pane-only.
 */
export function tightenBudget(existing: number | null, requested: number | null | undefined): number | null {
	if (requested === undefined || requested === null) return existing;
	if (existing === null) return requested;
	return Math.min(existing, requested);
}

function applySetGoalFields(doc: StoredGoalState, input: SetGoalInput): void {
	doc.objective = input.objective.trim();
	doc.rubric = input.rubric?.trim() || null;
	if (input.modelOverride !== undefined) {
		doc.modelOverride = input.modelOverride;
	}
}

/**
 * Agent `goal__set`: may configure the objective and tighten budgets, but
 * never loosens/removes a budget, never resets usage counters, strikes, or
 * the start time, and never reactivates a blocked/budget-limited/complete/
 * stopped goal. Those need the pane.
 */
export function applyAgentSetGoalMutation(
	doc: StoredGoalState,
	input: SetGoalInput,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
): void {
	applySetGoalFields(doc, input);
	doc.budgets = {
		maxTokens: tightenBudget(doc.budgets.maxTokens, input.maxTokens),
		maxTurns: tightenBudget(doc.budgets.maxTurns, input.maxTurns),
		maxDurationMinutes: tightenBudget(doc.budgets.maxDurationMinutes, input.maxDurationMinutes),
	};
	if (!AGENT_TERMINAL_STATUSES.has(doc.status)) {
		if (input.activate === false) {
			doc.status = "paused";
		} else {
			doc.status = "active";
			doc.stopReason = null;
			if (doc.startedAtMs === null) {
				doc.startedAtMs = nowMs;
				doc.lastSeenPlanRevision = plan?.adopted ? plan.revision : 0;
				doc.lastSeenPlanCompleted = plan?.adopted ? plan.completed : 0;
			}
		}
	}
	doc.turnCheckpointProgress = false;
	doc.updatedAtMs = nowMs;
	doc.revision += 1;
}

/**
 * Pane `setGoal` (operator, `send` tick): full authority — explicit values
 * set budgets, explicit `null` removes them, omitted fields preserve the
 * existing budgets (editing the objective must not silently unbound the
 * goal), and counters/strikes/start time reset for the new run.
 */
export function applyPaneSetGoalMutation(
	doc: StoredGoalState,
	input: SetGoalInput,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
): void {
	applySetGoalFields(doc, input);
	doc.budgets = {
		maxTokens: input.maxTokens !== undefined ? input.maxTokens : doc.budgets.maxTokens,
		maxTurns: input.maxTurns !== undefined ? input.maxTurns : doc.budgets.maxTurns,
		maxDurationMinutes:
			input.maxDurationMinutes !== undefined ? input.maxDurationMinutes : doc.budgets.maxDurationMinutes,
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
}

/** Agent `goal__resume`: only a paused goal resumes; terminal states are pane-only. */
export function applyAgentResumeMutation(doc: StoredGoalState, nowMs = Date.now()): void {
	if (doc.status !== "paused" || !doc.objective.trim()) return;
	doc.status = "active";
	doc.stopReason = null;
	if (doc.startedAtMs === null) doc.startedAtMs = nowMs;
	doc.updatedAtMs = nowMs;
	doc.revision += 1;
}

export function applyCheckpointMutation(
	doc: StoredGoalState,
	input: CheckpointGoalInput,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
	authority: "agent" | "operator" = "agent",
): void {
	// `progressMade` is recorded on the checkpoint for display, but it is
	// self-attested: it must not reset the no-progress breaker. Only a
	// net-new completed Plan step does (see evaluateTurnBoundary).
	const progressMade = input.progressMade === true;
	if (input.status !== undefined) {
		const agentResurrecting =
			authority === "agent" && input.status === "active" && AGENT_TERMINAL_STATUSES.has(doc.status);
		const agentRewritingTerminal =
			authority === "agent" &&
			(doc.status === "complete" || doc.status === "stopped") &&
			input.status !== doc.status;
		if (!agentResurrecting && !agentRewritingTerminal) {
			doc.status = input.status;
			doc.stopReason =
				input.status === "complete" ? input.note.trim() : input.status === "blocked" ? input.note.trim() : null;
		}
	}
	const entry: GoalCheckpoint = {
		turn: doc.turnsUsed,
		status: doc.status,
		progressMade,
		note: input.note.trim(),
		planCompleted: plan?.adopted ? plan.completed : null,
		planTotal: plan?.adopted ? plan.total : null,
		timestampMs: nowMs,
	};
	doc.checkpoints = [entry, ...doc.checkpoints].slice(0, MAX_CHECKPOINTS);
	doc.updatedAtMs = nowMs;
	doc.revision += 1;
}

export function buildGoalContinuationPrompt(doc: StoredGoalState, plan: LinkedPlanProgress | null): string {
	const lines: string[] = [
		`[Autonomous Goal Continuation — turn ${doc.turnsUsed + 1}${doc.budgets.maxTurns ? `/${doc.budgets.maxTurns}` : ""}]`,
		"",
		`Objective: ${doc.objective}`,
	];
	if (doc.rubric) {
		lines.push(`Acceptance rubric: ${doc.rubric}`);
	}
	if (plan?.adopted) {
		lines.push(
			`Session Plan progress: ${plan.completed}/${plan.total} (${plan.percent}%)${
				plan.nextStep ? ` — next step: "${plan.nextStep}"` : ""
			}`,
		);
	}
	lines.push(
		"",
		"Continue concrete work toward the objective. Advance `rcarmo__plan` items as steps complete, call `rcarmo__goals__goal__checkpoint` to record verified progress or mark `status: 'complete'` when the acceptance rubric is satisfied, or `status: 'blocked'` if human input is required.",
	);
	return lines.join("\n");
}
