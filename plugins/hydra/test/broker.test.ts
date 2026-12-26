import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { broker } from "../broker.ts";
import { slotOf } from "../invite.ts";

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
