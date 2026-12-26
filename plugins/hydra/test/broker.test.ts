import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { broker } from "../broker.ts";
import { slotOf } from "../invite.ts";
import { stream } from "../transport.ts";

it("a worker grant is scoped, single use and cut off on loss of Work", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-test-"));
	const path = join(dir, "parent");
	const parent = createServer((s) => s.pipe(s));
	parent.listen(path);
	await once(parent, "listening");
	let allowed = true;
	const grants = await broker(path, "example", () => allowed);
	try {
		const issued = await grants.open();
		const client = connect(issued);
		const received = once(client, "data");
		const closed = once(client, "close");
		assert.equal((await received)[0].toString(), slotOf("example"));
		await assert.rejects(once(connect(issued), "connect"));
		const unused = await grants.open();
		allowed = false;
		await assert.rejects(grants.open());
		const late = connect(unused);
		await once(late, "close");
		await grants.close();
		await closed;
	} finally {
		await grants.close();
		parent.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("rejects an unpaired worker and never spends an old grant on a replacement machine", async () => {
	let pin: string | undefined;
	const grants = await broker(
		"/not-a-hydra-parent",
		"target",
		() => true,
		undefined,
		() => pin,
	);
	try {
		await assert.rejects(grants.open(), /unpaired/);
		pin = "original";
		const grant = await grants.open();
		pin = "replacement";
		const socket = connect(grant);
		const closed = once(socket, "close");
		await closed;
		assert.equal(socket.bytesRead, 0);
	} finally {
		await grants.close();
	}
});

it("latches attempt teardown, bounds pending grants and removes their paths and listeners", async () => {
	const life = new AbortController();
	const canceled = new AbortController();
	const grants = await broker("/absent-hydra-test-parent", "example", () => true, life.signal);
	try {
		const issuing = grants.open(canceled.signal);
		canceled.abort();
		await assert.rejects(issuing, /Hydra grant closed/);
		assert.equal(getEventListeners(canceled.signal, "abort").length, 0);
		const pending = await Promise.all(Array.from({ length: 8 }, () => grants.open()));
		assert.equal(new Set(pending).size, pending.length);
		assert.equal((await stat(dirname(pending[0]!))).mode & 0o777, 0o700);
		await assert.rejects(grants.open(), /Too many Hydra channels/);
		life.abort();
		await assert.rejects(grants.open(), /Hydra access denied/);
		await grants.close();
		await assert.rejects(stat(dirname(pending[0]!)), { code: "ENOENT" });
		assert.equal(getEventListeners(life.signal, "abort").length, 0);
	} finally {
		await grants.close();
	}
});

it("transport abort sends no late token and releases its listener", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-test-"));
	const path = join(dir, "parent");
	const parent = createServer((socket) => socket.resume());
	parent.listen(path);
	await once(parent, "listening");
	try {
		const life = new AbortController();
		const events = { log: assert.fail, end: assert.fail, data: () => assert.fail("late data") };
		const canceled = stream(path, "", "test-token", events, life.signal);
		life.abort();
		await assert.rejects(canceled, /Hydra parent unavailable/);
		assert.equal(getEventListeners(life.signal, "abort").length, 0);
		const accepted = once(parent, "connection");
		const open = new AbortController();
		const transport = await stream(path, "slot", "token", events, open.signal);
		const [peer] = await accepted;
		const ended = once(peer, "close");
		open.abort();
		await transport.close();
		await ended;
		assert.equal(getEventListeners(open.signal, "abort").length, 0);
	} finally {
		await new Promise<void>((resolve) => parent.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	}
});
