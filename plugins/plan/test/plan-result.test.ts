import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	fauxAssistantMessage,
	fauxToolCall,
	ToolResultEntry,
} from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { SessionPlan } from "../contract.ts";
import { previewPlanMarkdown } from "../markdown.ts";
import { planResultRevision } from "../result-subject.ts";

it("uses top-level Markdown headings and source identities, ignoring headings without visible steps", () => {
	const preview = previewPlanMarkdown(
		[
			"- [ ] Before headings",
			"",
			"# Empty section",
			"",
			"## Investigate ##",
			"",
			"1. [x] Duplicate",
			"   ### Nested heading",
			"   - [ ] Duplicate",
			"",
			"> ## Quote",
			"> - [ ] Example",
			"",
			"```markdown",
			"## Fenced",
			"- [x] Example",
			"```",
			"",
			"## <!-- no section -->",
			"- [ ] Still investigating",
			"",
			"Fix and",
			"verify <em>now</em>",
			"--------------",
			"- [-] <img src=x onerror=alert(1)>",
			"",
			"## Investigate",
			"- [ ] Duplicate",
			"",
			"## No tasks follow",
		].join("\r\n"),
	);
	assert.deepEqual(
		preview.sections.map(({ heading, steps }) => [heading?.label, steps.map(({ step }) => step)]),
		[
			[undefined, ["Before headings"]],
			["Investigate", ["Duplicate", "Duplicate", "Still investigating"]],
			["Fix and verify now", ["<img src=x onerror=alert(1)>"]],
			["Investigate", ["Duplicate"]],
		],
	);
	const offsets = preview.sections.flatMap(({ steps }) => steps.map(({ from }) => from));
	assert.equal(new Set(offsets).size, 6);
	assert.equal(preview.sections[2]?.steps[0]?.status, "in_progress");
	assert.deepEqual(preview.summary, { completed: 1, total: 6, pending: 4, inProgress: 1, percent: 17 });
	assert.equal(preview.omitted, 0);
	const flat = previewPlanMarkdown("- [ ] One\n- [x] Two");
	assert.equal(flat.sections.length, 1);
	assert.equal(flat.sections[0]?.heading, undefined);
	assert.deepEqual(
		flat.sections[0]?.steps.map(({ step }) => step),
		["One", "Two"],
	);
	assert.deepEqual(previewPlanMarkdown("# No checklist").sections, []);
});

it("counts the full plan and keeps the late current step within six rows", () => {
	const preview = previewPlanMarkdown(
		[
			"# Starting",
			...Array.from({ length: 5 }, (_, i) => `- [ ] Step ${i + 1}`),
			"",
			"## Done",
			"- [x] A hidden completed step",
			"",
			"## Current",
			"- [-] Keep this step",
			"- [x] Another hidden completed step",
		].join("\n"),
	);
	assert.equal(preview.omitted, 2);
	assert.equal(preview.summary.total, 8);
	assert.equal(preview.summary.completed, 2);
	assert.deepEqual(
		preview.sections.map(({ heading }) => heading?.label),
		["Starting", "Current"],
	);
	assert.equal(preview.sections[1]?.steps[0]?.step, "Keep this step");
	assert.equal(preview.sections.flatMap(({ steps }) => steps).length, 6);
});

it("accepts only positive safe revision-only subjects", () => {
	assert.equal(planResultRevision({ revision: 1 }), 1);
	for (const subject of [
		undefined,
		null,
		{},
		{ revision: -1 },
		{ revision: 0 },
		{ revision: 0.5 },
		{ revision: "1" },
		{ revision: Number.MAX_SAFE_INTEGER + 1 },
		{ revision: 1, markdown: "private" },
	]) {
		assert.equal(planResultRevision(subject), undefined);
	}
});

it("keeps revision-only subjects in real settled mutation calls and no revision for reads or failures", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "plan-result-worker-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const plugin = await stagePlugin(root, "plan", ["@lezer/markdown", "@lezer/common", "@lezer/highlight"]);
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	test.after(() => server.close(context));
	const harness = await testHarness(server, { plugins: [plugin] }, context);
	try {
		const code = `
			const plan = tools.rcarmo__plan__plan;
			const markdown = '# Starting\\n- [ ] Private step';
			await tools.rcarmo__plan__write({ markdown });
			await plan({ action: 'read' });
			await plan({ action: 'get' });
			await plan({ expectedRevision: 1 });
			await tools.rcarmo__plan__read({});
			try { await tools.rcarmo__plan__write({ markdown, expectedRevision: 0 }); } catch {}
			try { await tools.rcarmo__plan__write({ markdown: '- [-] One\\n- [-] Two' }); } catch {}
			await plan({ markdown });
			await plan({ action: 'set', markdown });
			await tools.rcarmo__plan__patch({ patches: [{ operation: 'update', index: 1, status: 'completed' }] });
			await tools.rcarmo__plan__edit({ oldText: 'Private step', newText: 'Another step' });
			await tools.rcarmo__plan__update({ plan: [{ step: 'Flat plan', status: 'pending' }] });
			return await tools.rcarmo__plan__reset({});`;
		harness.respond([
			() => fauxAssistantMessage(fauxToolCall(CODEMODE_TOOL_NAME, { code }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage("Done with the calls."),
		]);
		assert.equal((await harness.ask("Exercise Plan tools", context)).status, "done");
		const open = await harness.harness(context);
		const conv = await open.durable.conversation(conversationId(ROOT_CONVERSATION), context);
		const entries = await conv!.entries({ order: "descending" }, 20, undefined, context);
		const results = entries.items.filter(ToolResultEntry.is);
		assert.equal(results.length, 1);
		const result = results[0]?.model?.[0];
		assert.ok(result?.role === "toolResult" && result.toolName === CODEMODE_TOOL_NAME);
		const { calls } = result.details as { calls: { name: string; status: string; subject?: unknown }[] };
		assert.deepEqual(
			calls.map(({ name, status, subject }) => [name.replace(/^rcarmo__plan__/, ""), status, subject]),
			[
				["write", "ok", { revision: 1 }],
				["plan", "ok", {}],
				["plan", "ok", {}],
				["plan", "ok", {}],
				["read", "ok", undefined],
				["write", "error", {}],
				["write", "error", {}],
				["plan", "ok", { revision: 2 }],
				["plan", "ok", { revision: 3 }],
				["patch", "ok", { revision: 4 }],
				["edit", "ok", { revision: 5 }],
				["update", "ok", { revision: 6 }],
				["reset", "ok", { revision: 7 }],
			],
		);
		assert.match(harness.results().at(-1)?.text ?? "", /"revision":7/);
		const outsider = await person(server, { name: "Without access" }, context);
		await assert.rejects(
			harness.host.root(
				async (call) => {
					const plan = await call.get(SessionPlan, { session: harness.session });
					try {
						return await plan.readPlan!({}, call);
					} finally {
						plan.release();
					}
				},
				context,
				{ principal: outsider },
			),
		);
	} finally {
		await harness.close(context);
	}
});
