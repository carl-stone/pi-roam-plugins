// Pure state transitions, budget limiters, `rcarmo.plan` progress correlation,
// and 3-strike no-progress circuit breaker for `rcarmo.goals`.

import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import type { CheckpointGoalInput, GoalCheckpoint, GoalStatus } from "./contract.ts";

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

/** Raw `rcarmo.plan` `readPlan` payload shape (`StructuredSessionPlanSchema`): there is no summary. */
interface RawLinkedPlan {
	readonly adopted?: unknown;
	readonly revision?: unknown;
	readonly plan?: unknown;
}

type PlanItem = { readonly step: string; readonly status: "pending" | "in_progress" | "completed" };

function isPlanItem(item: unknown): item is PlanItem {
	if (!item || typeof item !== "object") return false;
	const { step, status } = item as Partial<PlanItem>;
	return (
		typeof step === "string" &&
		!!step.trim() &&
		(status === "pending" || status === "in_progress" || status === "completed")
	);
}

/** Derive progress from the checklist, and leave malformed data unknown. */
export function deriveLinkedPlanProgress(raw: unknown): LinkedPlanProgress | null {
	if (!raw || typeof raw !== "object") return null;
	const { adopted, revision, plan } = raw as RawLinkedPlan;
	if (
		typeof adopted !== "boolean" ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		!Array.isArray(plan) ||
		!plan.every(isPlanItem)
	)
		return null;
	const completed = plan.filter((item) => item.status === "completed").length;
	const total = plan.length;
	const next = plan.find((item) => item.status === "in_progress") ?? plan.find((item) => item.status === "pending");
	return {
		adopted,
		revision,
		completed,
		total,
		percent: total > 0 ? Math.round((completed / total) * 100) : 0,
		nextStep: next?.step ?? null,
	};
}

/**
 * Identity of the goal a run started under. A set/reset stamps a new
 * `startedAtMs`; tightening budgets or checkpointing keeps it, so a run is
 * charged only to the goal that was active when it began (or that the agent
 * itself activated mid-run), never to a replacement goal.
 */
export interface GoalIdentity {
	readonly objective: string;
	readonly startedAtMs: number | null;
}

export function goalIdentityOf(doc: Pick<StoredGoalState, "objective" | "startedAtMs">): GoalIdentity {
	return { objective: doc.objective, startedAtMs: doc.startedAtMs };
}

export function sameGoalIdentity(
	identity: GoalIdentity | null | undefined,
	doc: Pick<StoredGoalState, "objective" | "startedAtMs">,
): boolean {
	return identity != null && identity.objective === doc.objective && identity.startedAtMs === doc.startedAtMs;
}

/** Live-cell publication guard: a delayed refresh must not undo a newer revision. */
export function shouldPublishGoalSnapshot(currentRevision: number, nextRevision: number): boolean {
	return nextRevision > currentRevision;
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
 * The budget a goal has already reached, if any. Checked at the turn
 * boundary and again when a continuation is admitted (and when it starts),
 * because token charging between evaluation and admission — or plain elapsed
 * time while a follow-up sits queued — can cross a limit in between.
 */
export function budgetLimitReason(
	doc: Pick<StoredGoalState, "budgets" | "tokensUsed" | "turnsUsed" | "startedAtMs">,
	nowMs = Date.now(),
): string | null {
	if (doc.budgets.maxTokens !== null && doc.tokensUsed >= doc.budgets.maxTokens) {
		return `Token budget reached (${doc.tokensUsed} / ${doc.budgets.maxTokens} tokens).`;
	}
	if (doc.budgets.maxTurns !== null && doc.turnsUsed >= doc.budgets.maxTurns) {
		return `Turn budget reached (${doc.turnsUsed} / ${doc.budgets.maxTurns} turns).`;
	}
	if (doc.budgets.maxDurationMinutes !== null && doc.startedAtMs !== null) {
		const elapsedMinutes = (nowMs - doc.startedAtMs) / 60_000;
		if (elapsedMinutes >= doc.budgets.maxDurationMinutes) {
			return `Time budget reached (${elapsedMinutes.toFixed(1)} / ${doc.budgets.maxDurationMinutes} min).`;
		}
	}
	return null;
}

export interface TurnBoundaryOptions {
	/**
	 * How the run ended: `answered` (stop/length/terminate), `failed`
	 * (model error, no model, faulted, …), or `aborted` by the operator.
	 * A failed run counts as a turn and a no-progress strike unless the Plan
	 * completed new steps, so repeated errors trip the breaker instead of
	 * leaving the goal active forever. An aborted run counts as a turn but
	 * pauses the goal: never auto-continue work the operator just cancelled.
	 */
	readonly ending?: "answered" | "failed" | "aborted";
	/** The Plan read timed out: progress is unknown, so strikes neither reset nor increment. */
	readonly planUnknown?: boolean;
}

/**
 * Evaluates a finished run against:
 * 1. Explicit completion via `rcarmo.plan` when all adopted plan steps are `completed`
 * 2. Token, turn, and wall-clock time budgets (`budget_limited`)
 * 3. Progress detection across `rcarmo.plan` completions + `goal__checkpoint`, tripping the
 *    3-strike no-progress circuit breaker (`blocked`) after 3 consecutive unadvancing turns!
 *
 * Response tokens are charged as each response lands; `turnTokens` here is
 * only for callers that still hold an uncharged remainder.
 */
export function evaluateTurnBoundary(
	doc: StoredGoalState,
	turnTokens: number,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
	options: TurnBoundaryOptions = {},
): TurnBoundaryOutcome {
	if (doc.status !== "active") {
		return { shouldContinue: false, nextStatus: doc.status, stopReason: doc.stopReason };
	}
	const ending = options.ending ?? "answered";

	doc.tokensUsed += Math.max(0, Math.round(turnTokens));
	doc.turnsUsed += 1;
	doc.updatedAtMs = nowMs;
	doc.revision += 1;

	// Check if `rcarmo.plan` made forward progress since the previous turn boundary.
	let planProgressed = false;
	if (plan?.adopted) {
		planProgressed =
			plan.completed > doc.lastSeenPlanCompleted ||
			(ending === "answered" && plan.revision > doc.lastSeenPlanRevision);
		doc.lastSeenPlanRevision = plan.revision;
		doc.lastSeenPlanCompleted = plan.completed;

		// If all adopted plan checklist steps are complete, complete the goal cleanly!
		if (plan.total > 0 && plan.completed >= plan.total) {
			doc.status = "complete";
			doc.stopReason = "All session Plan checklist steps completed.";
			doc.consecutiveNoProgress = 0;
			doc.turnCheckpointProgress = false;
			return { shouldContinue: false, nextStatus: "complete", stopReason: doc.stopReason };
		}
	}

	const checkpointProgress = doc.turnCheckpointProgress;
	doc.turnCheckpointProgress = false;
	if (ending === "aborted") {
		// The operator cancelled this run; record the turn, honour budgets,
		// then pause instead of queueing another continuation behind them.
		const limit = budgetLimitReason(doc, nowMs);
		if (limit !== null) {
			doc.status = "budget_limited";
			doc.stopReason = limit;
			return { shouldContinue: false, nextStatus: "budget_limited", stopReason: doc.stopReason };
		}
		doc.status = "paused";
		doc.stopReason = "Turn aborted; resume the goal to continue.";
		return { shouldContinue: false, nextStatus: "paused", stopReason: doc.stopReason };
	}

	// A failed run's self-attested checkpoint progress does not clear strikes;
	// only completed Plan steps prove the retry is getting anywhere.
	const madeProgress = planProgressed || (ending !== "failed" && checkpointProgress);
	if (madeProgress) {
		doc.consecutiveNoProgress = 0;
	} else if (!options.planUnknown) {
		doc.consecutiveNoProgress += 1;
	}

	const limit = budgetLimitReason(doc, nowMs);
	if (limit !== null) {
		doc.status = "budget_limited";
		doc.stopReason = limit;
		return { shouldContinue: false, nextStatus: "budget_limited", stopReason: doc.stopReason };
	}

	// 3-strike no-progress circuit breaker!
	const strikeLimit = Math.max(1, doc.maxNoProgressStrikes || DEFAULT_MAX_NO_PROGRESS_STRIKES);
	if (doc.consecutiveNoProgress >= strikeLimit) {
		doc.status = "blocked";
		doc.stopReason =
			ending === "failed"
				? `Circuit breaker tripped after ${doc.consecutiveNoProgress} consecutive turns without progress (last run failed).`
				: `Circuit breaker tripped after ${doc.consecutiveNoProgress} consecutive turns without progress.`;
		return { shouldContinue: false, nextStatus: "blocked", stopReason: doc.stopReason };
	}

	return { shouldContinue: true, nextStatus: "active", stopReason: null };
}

export function applyCheckpointMutation(
	doc: StoredGoalState,
	input: CheckpointGoalInput,
	plan: LinkedPlanProgress | null,
	nowMs = Date.now(),
): void {
	const progressMade = input.progressMade !== false;
	// Keep provisional progress until the run actually answers. A failed run
	// cannot clear the breaker merely by claiming progress in a checkpoint.
	if (progressMade) doc.turnCheckpointProgress = true;
	if (input.status !== undefined) {
		doc.status = input.status;
		doc.stopReason =
			input.status === "complete" ? input.note.trim() : input.status === "blocked" ? input.note.trim() : null;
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

export function buildGoalContinuationPrompt(
	doc: Pick<StoredGoalState, "objective" | "rubric" | "turnsUsed" | "budgets">,
	plan: LinkedPlanProgress | null,
): string {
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
