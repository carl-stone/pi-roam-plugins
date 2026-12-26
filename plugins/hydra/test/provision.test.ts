import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { admin, BACKGROUND_CONTEXT as ctx, Request, RequestInbox } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { Hydra, type HydraId } from "../contract.ts";
import { invite, provisionDistribution, provisionInvitation, slotOf } from "../invite.ts";
import { Provision, ProvisionReview, type ProvisionStatus } from "../provision-contract.ts";
import { Fixture } from "./fixtures/provision-machine.ts";

it("requires a live owner approval, then installs once via private native stdin", { timeout: 45_000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-provision-"));
	const previous = process.env.PI_HYDRA_DIR;
	process.env.PI_HYDRA_DIR = dir;
	const parent = createServer((socket) => socket.end());
	t.after(async () => {
		if (previous === undefined) delete process.env.PI_HYDRA_DIR;
		else process.env.PI_HYDRA_DIR = previous;
		await new Promise<void>((resolve) => parent.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});
	parent.listen(join(dir, "connect"));
	await once(parent, "listening");
	await writeFile(join(dir, "public"), "0".repeat(64));
	await writeFile(join(dir, "distribution"), `auto https://release.invalid/hydra ${"1".repeat(64)} ${"2".repeat(64)}`);
	await writeFile(join(dir, "trace"), "");
	const root = join(dir, "source");
	const plugin = await stagePlugin(root, "hydra");
	const fixture = join(dir, "fixture");
	await mkdir(fixture);
	await writeFile(
		join(fixture, "plugin.json"),
		JSON.stringify({
			name: "test.hydramachine",
			version: "0.0.1",
			title: "Mock transport",
			description: "A private native transport fixture.",
			requires: ["pi.environments"],
		}),
	);
	await copyFile(new URL("./fixtures/provision-machine.ts", import.meta.url), join(fixture, "server.ts"));
	const server = await testServer({ plugins: [root, fixture, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const harness = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			const by = await owner(server, ctx);
			const other = await person(server, { name: "Workspace admin", in: [harness.workspace], role: admin }, ctx);
			const things = await thingsStore(server.host, ctx);
			const worker = { kind: "worker", session: harness.session } as const;
			const make = (kind: typeof Hydra.name | typeof Fixture.name, name: string) =>
				things.make(
					{ kind, name, workspace: harness.workspace, input: {}, by: { kind: "person", person: by.person } },
					ctx,
				);
			const machine = (await make(Hydra.name, "Hydra endpoint")) as HydraId;
			const transport = (await make(Fixture.name, "Trusted Linux guest")) as MachineId;
			const propose = (machine: HydraId) =>
				server.host.root(async (c) => (await c.get(Provision, {})).propose({ machine, transport }, c), ctx, {
					principal: worker,
				});
			const status = (operation: string) =>
				server.host.root(async (c) => (await c.get(Provision, {})).status({ operation }, c), ctx, {
					principal: worker,
				});
			const review = () =>
				server.host.root(
					async (c) => {
						const inbox = await c.get(RequestInbox, {});
						const page = await inbox.page({ closed: false, limit: 10 }, c);
						const row = page.rows.find(
							(row) => row.type === ProvisionReview.name && row.workspace === harness.workspace,
						);
						assert.ok(row, "owner has a native review");
						return row;
					},
					ctx,
					{ principal: by },
				);
			const answer = (request: Awaited<ReturnType<typeof review>>["request"], allow: boolean, principal = by) =>
				server.host.root(async (c) => (await c.get(Request, { request })).answer!({ answer: { allow } }, c), ctx, {
					principal,
				});
			const finished = async (operation: string, expected: ProvisionStatus) => {
				for (let i = 0; i < 120; i++) {
					const current = (await status(operation)).status;
					if (current !== "awaiting approval" && current !== "installing") {
						assert.equal(current, expected);
						return;
					}
					await delay(25);
				}
				assert.fail("Provisioning did not finish");
			};

			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `return await tools.rcarmo__hydra__provision__request(${JSON.stringify({ machine, transport })})`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Review requested."),
			]);
			assert.equal((await harness.ask("Ask the owner to provision the fixture", ctx)).status, "done");
			const [result] = harness.results();
			assert.ok(result && !result.isError, result?.text);
			const { operation } = JSON.parse(result.text.slice(result.text.indexOf("{")));
			assert.deepEqual(await status(operation), { status: "awaiting approval" });
			const row = await review();
			assert.match(row.description, /Hydra endpoint.*Trusted Linux guest.*rendezvous lookup off/);
			assert.equal(
				Object.keys(row.input as object)
					.sort()
					.join(),
				"machine,machineName,transport,transportKind,transportName",
			);
			await assert.rejects(answer(row.request, true, other));
			await assert.rejects(propose(machine));
			await assert.rejects(stat(join(dir, slotOf(machine), "invite")));
			assert.equal(await readFile(join(dir, "trace"), "utf8"), "");
			await writeFile(join(dir, "mode"), "ok");
			await answer(row.request, true);
			await finished(operation, "paired");
			await assert.rejects(propose(machine));
			const [argv] = (await readFile(join(dir, "trace"), "utf8"))
				.trim()
				.split("\n")
				.map((row) => JSON.parse(row));
			assert.deepEqual(argv.slice(0, 3), ["/bin/sh", "-eu", "-c"]);
			assert.match(argv[3], /sha256sum -c[\s\S]*\/bin\/sh install\.sh/);
			assert.deepEqual(argv.slice(4), [
				"hydra-install",
				"https://release.invalid/hydra",
				"1".repeat(64),
				"2".repeat(64),
			]);

			for (const [mode, expected] of [
				["reject", "refused"],
				["exit", "failed"],
				["lost", "unknown"],
			] as const) {
				const next = (await make(Hydra.name, mode)) as HydraId;
				await writeFile(join(dir, "mode"), mode);
				const receipt = await propose(next);
				await answer((await review()).request, mode !== "reject");
				await finished(receipt.operation, expected);
				await assert.rejects(stat(join(dir, slotOf(next), "invite")), { code: "ENOENT" });
			}
			const revoked = (await make(Hydra.name, "revoked")) as HydraId;
			const receipt = await propose(revoked);
			const role = {
				workspace: harness.workspace,
				thing: transport,
				party: { kind: "agent", session: harness.session },
				source: { kind: "manual" },
				by: { kind: "person", person: by.person },
			} as const;
			await things.setRole({ ...role, role: "none" }, ctx);
			await answer((await review()).request, true);
			await finished(receipt.operation, "refused");
			await assert.rejects(propose(revoked));
			await assert.rejects(stat(join(dir, slotOf(revoked), "invite")), { code: "ENOENT" });

			// An automatic install cannot replace a live manual invite or be displaced mid-run by one.
			const setup = await provisionDistribution(dir, revoked);
			const automated = await provisionInvitation(dir, revoked, setup);
			await assert.rejects(invite(dir, revoked), /installation is in progress/);
			await automated.retire();
			await invite(dir, revoked);
			await assert.rejects(provisionInvitation(dir, revoked, setup), /invitation is already pending/);

			assert.equal(
				(await readFile(join(dir, "trace"), "utf8")).trim().split("\n").length,
				3,
				"no extra dispatch or replay",
			);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
