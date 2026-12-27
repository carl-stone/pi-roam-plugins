// Run on a native Linux runner. Substitute a private Unix listener for systemd
// socket activation; both Iroh endpoints and the bundled pi-env are real.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { invite, slotOf } from "../../plugins/hydra/invite.ts";
import { readReport } from "../../plugins/hydra/metrics.server.ts";

const dir = await mkdtemp(join(tmpdir(), "hydra-"));
const socket = join(dir, "env");
const home = join(dir, "execution home");
const shell = "/bin/bash";
const bundle = resolve(process.argv[2]);
const binary = join(dir, "pi-roam-hydra");
const children = new Set();
const relayFixture = process.argv[3];
let relay;
async function testRoute() {
	if (!relayFixture) return "127.0.0.1:49197";
	relay = spawn(resolve(relayFixture), [], { stdio: ["pipe", "pipe", "inherit"] });
	const lines = createInterface({ input: relay.stdout });
	const [url] = await once(lines, "line", { signal: AbortSignal.timeout(5000) });
	assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
	return url;
}
function start(...args) {
	const p = spawn(binary, args, { stdio: "ignore" });
	children.add(p);
	p.on("exit", () => children.delete(p));
	return p;
}
async function stop(p) {
	if (p.exitCode !== null || p.signalCode) return;
	const done = once(p, "exit");
	p.kill();
	await done;
}
async function exists(path) {
	return stat(path).then(
		() => true,
		(e) => {
			if (e.code === "ENOENT") return false;
			throw e;
		},
	);
}
async function wait(check, attempts = 100) {
	for (let i = 0; i < attempts; i++) {
		if (await check()) return;
		await delay(50);
	}
	throw new Error("Hydra fixture timed out");
}
async function pathStatus(parent, slot) {
	const client = createConnection(join(parent, "connect"));
	client.setTimeout(1500, () => client.destroy(new Error("path query timed out")));
	try {
		client.write(`?${slot}`);
		let result = "";
		for await (const data of client) result += data;
		assert.match(result, /^(offline|connecting|relay|direct)\n$/);
		return result.trim();
	} finally {
		client.destroy();
	}
}
const server = createServer((s) => {
	s.on("error", () => s.destroy());
	function hello() {
		const buf = s.read(33);
		if (!buf) return;
		const line = buf.toString();
		s.off("readable", hello);
		assert.match(line, /^[a-f0-9]{32}\n$/);
		// Reproduce systemd's home, login shell and credentials for a selected account.
		const child = spawn(join(dir, "run-env"), [String(process.getuid()), String(process.getgid())], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, SHELL: shell },
			stdio: ["pipe", "pipe", "inherit"],
		});
		child.stdin.on("error", () => s.destroy());
		child.stdin.write(buf);
		s.pipe(child.stdin);
		child.stdout.pipe(s);
		s.on("close", () => child.stdin.end());
	}
	s.on("readable", hello);
});
try {
	execFileSync("tar", ["xzf", bundle, "-C", dir]);
	await mkdir(home, { mode: 0o700 });
	const addr = await testRoute();
	const parent = join(dir, "p");
	await mkdir(parent, { mode: 0o700 });
	const link = join(dir, "a");
	await mkdir(link, { mode: 0o700 });
	server.listen(socket);
	await once(server, "listening");
	await writeFile(join(parent, "distribution"), `${addr} https://example.invalid ${"a".repeat(64)} ${"b".repeat(64)}`);
	// Removing both IP transports proves these sessions cannot bypass the relay.
	const runParent = () => start("parent", parent, relayFixture ? "relay-only" : addr);
	const daemon = runParent();
	await wait(() => exists(join(parent, "public")));
	assert.equal((await stat(join(parent, "connect"))).mode & 0o777, 0o700);
	const slot = slotOf("fixture");
	assert.equal(await pathStatus(parent, slot), "offline");
	const ticket = join(parent, slot, "invite");
	const pin = join(parent, slot, "peer");
	await mkdir(join(parent, slot), { mode: 0o700 });
	await invite(parent, "fixture");
	const conf = `${await readFile(join(parent, "public"), "utf8")} ${addr} ${slot}`;
	const grant = await readFile(ticket);
	async function agent(name, secret) {
		const path = join(dir, name);
		await mkdir(path, { mode: 0o700, recursive: true });
		await writeFile(join(path, "parent"), conf);
		if (secret) await writeFile(join(path, "invite"), secret);
		return start("agent", path, relayFixture ? "relay-only" : "127.0.0.1:0", socket);
	}
	await utimes(ticket, 0, 0);
	const expired = await agent("expired", grant);
	await delay(500);
	await stop(expired);
	assert.ok(!(await exists(pin)));
	await utimes(ticket, new Date(), new Date());
	const wrong = await agent("wrong", "a".repeat(64));
	await delay(500);
	await stop(wrong);
	assert.ok(!(await exists(pin)));
	const first = await agent("a", grant);
	await wait(async () => !(await exists(join(link, "invite"))));
	const peer = await readFile(pin, "utf8");
	assert.ok(!(await exists(ticket)));
	await stop(first);
	const replay = await agent("replay", grant);
	await delay(500);
	assert.ok(await exists(join(dir, "replay", "invite")));
	await stop(replay);
	assert.equal(await readFile(pin, "utf8"), peer);
	const connected = await agent("a");
	const expected = relayFixture ? "relay" : "direct";
	await wait(async () => (await pathStatus(parent, slot)) === expected);
	console.log(`Hydra package: selected Iroh path: ${expected}`);
	const tests = spawn(process.execPath, ["--test", "tools/hydra/contract.ts"], {
		env: { ...process.env, PI_HYDRA_DIR: parent, HYDRA_FIXTURE_HOME: home, HYDRA_FIXTURE_SHELL: shell },
		stdio: "inherit",
		timeout: 30000,
	});
	assert.equal((await once(tests, "exit"))[0], 0);
	const history = join(parent, slot, "history.v1");
	await wait(async () => (await stat(history).catch(() => null))?.size === 36288, 400);
	assert.equal((await stat(history)).size, 36288);
	const report = (scale) => readReport(parent, "fixture", scale, AbortSignal.timeout(2500));
	for (const scale of ["hour", "day", "week"]) {
		const live = await report(scale);
		assert.equal(live.path, expected);
		assert.equal(live.samples.at(-1)?.path, expected);
	}
	const before = await report("week");
	await stop(connected);
	await stop(daemon);
	runParent();
	// The old socket file may still exist until the new daemon has bound.
	await wait(async () => (await pathStatus(parent, slot).catch(() => null)) === "offline");
	assert.deepEqual(await report("week"), { ...before, path: "offline" });
	await agent("a");
	await wait(async () => (await pathStatus(parent, slot)) === expected);
	await rm(pin);
	assert.equal((await report("day")).path, "unpaired");
	await wait(async () => (await pathStatus(parent, slot)) === "offline");
} finally {
	for (const p of children) await stop(p);
	if (relay) {
		relay.stdin.end();
		await stop(relay);
	}
	server.close();
	await rm(dir, { recursive: true, force: true });
}
