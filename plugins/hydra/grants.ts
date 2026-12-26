import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

export const slotOf = (machine: string) => createHash("sha256").update(machine).digest("hex").slice(0, 32);

// Linux flock is attached to the open file description, not the helper PID.
// fd 3 in flock and fd in Pi reference the SAME description. Pi keeps the
// lock after the helper exits, until the handle closes in finally. Rust locks
// this directory inode too. No shell, ticket or user-supplied argv.
export async function locked<T>(dir: string, write: () => Promise<T>): Promise<T> {
	const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const info = await handle.stat();
		if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
			throw new Error("Hydra needs a private parent directory.");
		await new Promise<void>((resolve, reject) => {
			const lock = spawn("/usr/bin/flock", ["--exclusive", "--timeout", "5", "3"], {
				stdio: ["ignore", "ignore", "ignore", handle.fd],
				env: {},
			});
			lock.once("error", reject);
			lock.once("exit", (code) =>
				code === 0 ? resolve() : reject(new Error("Cannot lock the Hydra parent directory.")),
			);
		});
		return await write();
	} finally {
		await handle.close();
	}
}

export function makeSlot(dir: string, machine: string) {
	return locked(dir, () => mkdir(join(dir, slotOf(machine)), { mode: 0o700 }));
}

export function forgetSlot(dir: string, machine: string) {
	return locked(dir, () => rm(join(dir, slotOf(machine)), { recursive: true, force: true }));
}

// Never read or transmit the key. Fingerprint the pin's filesystem generation
// so replacing a pin with the same peer cannot satisfy an old confirmation.
export function pinVersion(dir: string, machine: string): string | undefined {
	try {
		const pin = lstatSync(join(dir, slotOf(machine), "peer"), { bigint: true });
		if (!pin.isFile() || pin.uid !== BigInt(process.getuid?.() ?? -1)) throw new Error("Invalid Hydra pin");
		return `${pin.dev}:${pin.ino}:${pin.ctimeNs}:${pin.birthtimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function revokePairing(dir: string, machine: string, expected: string, disconnected: () => Promise<void>) {
	return locked(dir, async () => {
		const folder = join(dir, slotOf(machine));
		const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			const info = await handle.stat();
			if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
				throw new Error("Invalid Hydra machine directory");
			if (pinVersion(dir, machine) !== expected) return false;
			// Burn any leftover invitation first. Never leave a window for the
			// retired peer to claim the machine via an older ticket.
			await rm(join(folder, "invite"), { force: true });
			await rm(join(folder, "history.v1"), { force: true });
			await rm(join(folder, "peer"));
			try {
				await handle.sync();
			} finally {
				await disconnected();
			}
			return true;
		} finally {
			await handle.close();
		}
	});
}
