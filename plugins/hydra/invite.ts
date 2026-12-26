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

// `auto` explicitly enables public Iroh relay selection and signed discovery.
// A private relay is an origin, never a capability URL or a shell expression.
export function validRoute(route: string) {
	if (route === "auto") return true;
	const direct = /^([0-9.]+):([0-9]{1,5})$/.exec(route);
	if (direct)
		return direct[1] !== "0.0.0.0" && isIPv4(direct[1] ?? "") && Number(direct[2]) > 0 && Number(direct[2]) <= 65535;
	if (
		!/^(?:https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?|http:\/\/127\.0\.0\.1:[0-9]{1,5})$/.test(route) ||
		route.length > 267
	)
		return false;
	try {
		const parsed = new URL(route);
		return (
			parsed.port !== "0" &&
			parsed.hostname.length <= 253 &&
			parsed.hostname === route.split("//")[1]?.split(":")[0]?.toLowerCase() &&
			parsed.hostname
				.split(".")
				.every((label) => label.length > 0 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-"))
		);
	} catch {
		return false;
	}
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
export async function invite(dir: string, machine: string) {
	return locked(dir, async () => {
		const slot = slotOf(machine);
		const folder = join(dir, slot);
		const peer = await readFile(join(dir, "public"), "utf8");
		const [address, base, x64, arm64, extra] = (await readFile(join(dir, "distribution"), "utf8"))
			.trim()
			.split(/\s+/);
		if (
			extra !== undefined ||
			!address ||
			!validRoute(address) ||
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
			`if command -v curl >/dev/null; then curl -fsSL "$url" -o bundle; else wget -qO bundle "$url"; fi`,
			`echo "$h  bundle" | sha256sum -c -`,
			`tar --no-same-owner --no-same-permissions -xzf bundle`,
			`printf '%s\\n' '${peer} ${address} ${slot} ${ticket}' | sh install.sh)`,
		].join("; ");
	});
}
