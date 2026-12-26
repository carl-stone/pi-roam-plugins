import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slotOf } from "./invite.ts";

// One local capability per pi-env start. An admitted worker never receives
// the controller socket, a peer key or a reusable ticket.
export async function broker(parent: string, machine: string, allowed: () => boolean) {
	const dir = await mkdtemp(join(tmpdir(), "hydra-"));
	const live = new Set<() => void>();
	let closed = false;
	return {
		async open() {
			if (closed || !allowed()) throw new Error("Hydra access denied");
			const path = join(dir, randomBytes(16).toString("hex"));
			await new Promise<void>((resolve, reject) => {
				let used = false;
				let input: Socket | undefined;
				let remote: Socket | undefined;
				const server = createServer((socket) => {
					if (used || closed || !allowed()) {
						socket.destroy();
						return;
					}
					used = true;
					clearTimeout(timer);
					server.close();
					input = socket;
					remote = connect(parent);
					input.on("error", stop).once("close", stop);
					remote.on("error", stop).once("close", stop);
					remote.write(slotOf(machine));
					input.pipe(remote).pipe(input);
				});
				function stop() {
					if (!live.delete(stop)) return;
					clearTimeout(timer);
					if (server.listening) server.close();
					input?.destroy();
					remote?.destroy();
					reject(new Error("Hydra grant closed"));
				}
				const timer = setTimeout(stop, 10000);
				live.add(stop);
				server.once("error", stop);
				server.listen(path, () => {
					if (closed || !live.has(stop)) {
						server.close();
						stop();
					} else resolve();
				});
			});
			return path;
		},
		async close() {
			closed = true;
			for (const stop of live) stop();
			await rm(dir, { recursive: true, force: true });
		},
	};
}
