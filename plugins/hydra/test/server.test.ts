import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, type SessionId, until } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, kindServer, pluginFacet, within } from "@earendil-works/pi-roam/v1/testing";
import { Hydra, type HydraId } from "../contract.ts";
import { invite, slotOf } from "../invite.ts";
import { LinkMetrics } from "../metrics.ts";
import { Targets } from "../own.ts";
import { hydraPlugin } from "../plugin.ts";
import server from "../server.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const distribution = `127.0.0.1:41234 https://example.invalid/release ${"a".repeat(64)} ${"b".repeat(64)}`;
it("only owners pair machines; deleting one retires the grant", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-test-"));
	const prev = process.env.PI_HYDRA_DIR;
	process.env.PI_HYDRA_DIR = dir;
	t.after(async () => {
		if (prev === undefined) delete process.env.PI_HYDRA_DIR;
		else process.env.PI_HYDRA_DIR = prev;
		await rm(dir, { recursive: true, force: true });
	});
	await writeFile(join(dir, "public"), "0".repeat(64));
	await writeFile(join(dir, "distribution"), distribution);
	const k = await kindServer({ root, name: hydraPlugin.name, server }, Hydra, ctx, [
		await pluginFacet(builtInPlugin("environments"), "server", ctx),
	]);
	try {
		const admin = await k.person("Owner");
		const editor = await k.person("Editor");
		const make = (person: typeof admin.person) =>
			k.things.make(
				{ kind: Hydra.name, name: "test", workspace: k.pi, input: {}, by: { kind: "person", person } },
				ctx,
			);
		await assert.rejects(make(editor.person));
		await k.things.setOwner({ person: admin.person, owner: true }, ctx);
		const thing = (await make(admin.person)) as HydraId;
		const session = "test-worker" as SessionId;
		const principal = { kind: "worker", session } as const;
		const diagnostics = (caller: typeof principal | typeof editor) =>
			k.host.root(
				async (c) => {
					const metrics = await c.get(LinkMetrics, { workspace: k.pi, machine: thing, scale: "day" });
					await until(metrics.report, (report) => report.path === "unpaired", within("an unpaired status", c));
				},
				ctx,
				{ principal: caller },
			);
		await diagnostics(editor);
		await k.role(k.pi, thing, { kind: "person", person: editor.person }, "none");
		await assert.rejects(diagnostics(editor));
		await k.role(k.pi, thing, { kind: "person", person: editor.person }, "editor");
		const grantForWorker = () =>
			k.host.root(async (c) => (await c.get(Targets, { workspace: k.pi, machine: thing })).open(c), ctx, {
				principal,
			});
		await k.role(k.pi, thing, { kind: "agent", session }, "none");
		await assert.rejects(grantForWorker());
		await k.role(k.pi, thing, { kind: "agent", session }, "editor");
		await assert.rejects(diagnostics(principal));
		await k.host.root(
			async (c) => {
				const target = await c.get(Targets, { workspace: k.pi, machine: thing });
				const grant = await target.open(c);
				assert.ok((await stat(grant)).isSocket());
				await k.role(k.pi, thing, { kind: "agent", session }, "none");
				for (
					let i = 0;
					i < 100 &&
					(await stat(grant).then(
						() => true,
						() => false,
					));
					i++
				)
					await new Promise((r) => setTimeout(r, 20));
				await assert.rejects(stat(grant), { code: "ENOENT" });
			},
			ctx,
			{ principal },
		);
		await k.holding(editor, k.pi, thing, async (ref, c) => {
			assert.ok(ref.invite);
			await assert.rejects(ref.invite(c));
		});
		await k.holding(admin, k.pi, thing, async (ref, c) => {
			assert.ok(ref.invite);
			const command = await ref.invite(c);
			assert.ok(command.includes("x86_64") && command.includes("aarch64"));
		});
		const folder = join(dir, slotOf(thing));
		const grant = join(folder, "invite");
		const first = await readFile(grant, "utf8");
		assert.equal(first.length, 64);
		assert.equal((await stat(grant)).mode & 0o077, 0);
		const command = await invite(dir, thing);
		assert.ok(!command.includes(first));
		await k.holding(admin, k.pi, thing, async (ref, c) => {
			assert.ok(ref.paired);
			assert.equal(ref.paired.value, false);
			await writeFile(join(folder, "peer"), "paired");
			await until(ref.paired, Boolean, within("the pin", c));
		});
		await assert.rejects(invite(dir, thing), /Already paired/);
		await k.things.remove({ thing, workspace: k.pi }, ctx);
		for (
			let i = 0;
			i < 100 &&
			(await stat(folder).then(
				() => true,
				() => false,
			));
			i++
		)
			await new Promise((r) => setTimeout(r, 20));
		await assert.rejects(stat(folder), { code: "ENOENT" });
	} finally {
		await k.close();
	}
});
