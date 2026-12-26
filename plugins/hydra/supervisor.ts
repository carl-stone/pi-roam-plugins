import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fs } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// A verified parent can be run by the Pi server on hosts without systemd.
// This is an explicit local operator choice. Never download or run code on
// the strength of an invitation, a workspace setting or the distribution URL.
async function managed(dir: string, signal: AbortSignal) {
	const root = await open(dir, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW);
	try {
		const info = await root.stat();
		if (info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error("Unsafe parent directory");
		const cwd = `/proc/self/fd/${root.fd}`;
		const local = async (name: string, limit: number) => {
			const file = await open(`${cwd}/${name}`, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
			try {
				const st = await file.stat();
				if (
					!st.isFile() ||
					st.uid !== info.uid ||
					st.nlink !== 1 ||
					st.size > limit ||
					st.mode & 0o022 ||
					st.mode & 0o6000
				)
					throw new Error("Unsafe parent file");
				return file;
			} catch (error) {
				await file.close();
				throw error;
			}
		};
		const marker = await local("supervise.sha256", 65);
		const digest = await marker.readFile("utf8").finally(() => marker.close());
		if (!/^[a-f0-9]{64}\n?$/.test(digest)) throw new Error("Invalid parent checksum");
		const file = await local("pi-roam-hydra", 128 * 1024 * 1024);
		try {
			const hash = createHash("sha256");
			for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
			if (hash.digest("hex") !== digest.trim()) throw new Error("Unverified parent");
			signal.throwIfAborted();
			// Execute the verified descriptor, not a path looked up again. fd 4 also
			// anchors the private directory through exec, even across a rename.
			const child = spawn("/proc/self/fd/3", ["parent", "/proc/self/fd/4", "0.0.0.0:0"], {
				env: { PI_HYDRA_SUPERVISOR_PID: String(process.pid) },
				stdio: ["ignore", "ignore", "ignore", file.fd, root.fd],
			});
			const done = new Promise<void>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", () => resolve());
			});
			// Attach before asynchronously closing the descriptors in this process.
			void done.catch(() => {});
			return { child, done };
		} finally {
			await file.close();
		}
	} finally {
		await root.close();
	}
}

export async function supervise(dir: string, signal: AbortSignal, failed: () => void) {
	let timeout = 1000;
	while (!signal.aborted) {
		const started = Date.now();
		try {
			const { child, done } = await managed(dir, signal);
			const stop = () => {
				child.kill("SIGTERM");
			};
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
			try {
				await done;
			} finally {
				signal.removeEventListener("abort", stop);
			}
		} catch (error) {
			// Absent directory or opt-in marker: leave external supervision alone.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		}
		if (signal.aborted) return;
		if (Date.now() - started > 60000) timeout = 1000;
		if (timeout === 1000) failed();
		await delay(timeout, undefined, { signal, ref: false }).catch(() => {});
		timeout = Math.min(60000, timeout * 2);
	}
}
