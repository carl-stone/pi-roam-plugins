import { randomBytes } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { locked, slotOf } from "./grants.ts";

export { slotOf } from "./grants.ts";
export function directory(dataDir?: string) {
	const dir = process.env.PI_HYDRA_DIR ?? (dataDir ? join(dataDir, "hydra") : undefined);
	if (!dir?.startsWith("/")) throw new Error("Set PI_HYDRA_DIR to the private parent directory.");
	return dir;
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
export async function invite(dir: string, machine: string) {
	return locked(dir, async () => {
		const slot = slotOf(machine);
		const folder = join(dir, slot);
		const peer = await readFile(join(dir, "public"), "utf8");
		const [address, base, x64, arm64] = (await readFile(join(dir, "distribution"), "utf8")).trim().split(/\s+/);
		const [ip, port] = address?.split(":") ?? [];
		if (
			!address ||
			!ip ||
			!isIPv4(ip) ||
			!port ||
			!/^\d{1,5}$/.test(port) ||
			Number(port) > 65535 ||
			Number(port) < 1 ||
			address !== `${ip}:${port}` ||
			!base ||
			!/^https?:\/\/[a-zA-Z0-9.:_/-]+$/.test(base) ||
			![peer, x64, arm64].every((v) => v?.length === 64 && /^[a-f0-9]+$/.test(v))
		)
			throw new Error("Invalid Hydra distribution settings.");
		// A stale request after deletion must never recreate an authorised slot.
		const info = await lstat(folder);
		if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
			throw new Error("Invalid Hydra machine directory.");
		try {
			await lstat(join(folder, "peer"));
			throw new Error("Already paired.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const ticket = randomBytes(32).toString("hex");
		const pending = join(folder, `pending-${randomBytes(8).toString("hex")}`);
		await writeFile(pending, ticket, { mode: 0o600, flag: "wx" });
		try {
			await rename(pending, join(folder, "invite"));
		} finally {
			await rm(pending, { force: true });
		}
		return [
			`(set -eu`,
			`umask 077`,
			`d=$(mktemp -d)`,
			`trap 'rm -rf "$d"' EXIT`,
			`cd "$d"`,
			`case $(uname -m) in x86_64) a=x64 h=${x64};; aarch64|arm64) a=arm64 h=${arm64};; *) echo 'Unsupported architecture' >&2; exit 1;; esac`,
			`url=${base}/pi-roam-hydra-linux-$a.tar.gz`,
			`if command -v curl >/dev/null; then curl -fsS "$url" -o bundle; else wget -qO bundle "$url"; fi`,
			`echo "$h  bundle" | sha256sum -c -`,
			`tar --no-same-owner --no-same-permissions -xzf bundle`,
			`printf '%s\\n' '${peer} ${address} ${slot} ${ticket}' | sh install.sh)`,
		].join("; ");
	});
}
