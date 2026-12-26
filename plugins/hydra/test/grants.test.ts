import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { forgetSlot, locked, makeSlot, slotOf } from "../grants.ts";
import { invite } from "../invite.ts";

it("holds the Rust directory lock throughout async work, releases it on error and rejects unsafe permissions", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-lock-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	const probe = () => spawnSync("/usr/bin/flock", ["-xn", dir, "true"]).status;
	await assert.rejects(
		locked(dir, async () => {
			await stat(dir);
			assert.equal(probe(), 1);
			throw new Error("cancel");
		}),
		/cancel/,
	);
	assert.equal(probe(), 0);
	await chmod(dir, 0o755);
	await assert.rejects(makeSlot(dir, "a"), /private/);
});
it("rotation leaves one valid ticket and a stale call cannot resurrect a removed slot", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-grant-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	await writeFile(join(dir, "public"), "0".repeat(64));
	await writeFile(
		join(dir, "distribution"),
		`127.0.0.1:42860 https://example.invalid ${"a".repeat(64)} ${"b".repeat(64)}`,
	);
	await makeSlot(dir, "m");
	const commands = await Promise.all([invite(dir, "m"), invite(dir, "m")]);
	const active = await readFile(join(dir, slotOf("m"), "invite"), "utf8");
	assert.equal(commands.filter((cmd) => cmd.includes(active)).length, 1);
	await forgetSlot(dir, "m");
	await assert.rejects(invite(dir, "m"), { code: "ENOENT" });
	await assert.rejects(stat(join(dir, slotOf("m"))), { code: "ENOENT" });
});

it("separates direct, managed discovery and private relay routes without accepting shell syntax", async () => {
	const { validRoute } = await import("../invite.ts");
	for (const r of [
		"auto",
		"https://relay.example",
		"https://relay.example:443",
		"http://127.0.0.1:8800",
		"192.0.2.1:42860",
	])
		assert.ok(validRoute(r));
	for (const r of [
		"",
		"auto;false",
		"http://relay.example",
		"https://user@relay.example",
		"https://host/path",
		"https://127.1",
		"https://not..valid",
		"0.0.0.0:1234",
		"https://relay.example:0",
		"https://host?key=1",
		"https://h'",
		"https://relay.example:65536",
		"192.0.2.1:0",
		"0.0.0.0:0",
	])
		assert.ok(!validRoute(r));
});
