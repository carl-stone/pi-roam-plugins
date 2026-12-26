import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { locked, slotOf } from "./grants.ts";
import { validOrigin } from "./relay.ts";

export { slotOf } from "./grants.ts";
export function directory(dataDir?: string) {
	const dir = process.env.PI_HYDRA_DIR ?? (dataDir ? join(dataDir, "hydra") : undefined);
	if (!dir?.startsWith("/")) throw new Error("Set PI_HYDRA_DIR to the private parent directory.");
	return dir;
}

// Keep the full relay origin in private parent state. The settings view
// needs only the capabilities, never the download URL or endpoint identity.
export function validRoute(route: string) {
	if (route === "auto" || route === "public") return true;
	const direct = /^([0-9.]+):([0-9]{1,5})$/.exec(route);
	if (direct)
		return direct[1] !== "0.0.0.0" && isIPv4(direct[1] ?? "") && Number(direct[2]) > 0 && Number(direct[2]) <= 65535;
	if (route.startsWith("auto+")) return route.startsWith("auto+https://") && validOrigin(route.slice(5));
	return validOrigin(route);
}
function mode(route: string) {
	if (!validRoute(route)) return "unavailable";
	if (route === "auto" || route === "public") return route;
	if (route.startsWith("auto+")) return "private-auto";
	return route.includes("://") ? "private" : "direct";
}
export async function setupMode(dir: string) {
	const file = await open(join(dir, "distribution"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!(await file.stat()).isFile()) return "unavailable";
		const contents = Buffer.alloc(4097);
		const { bytesRead } = await file.read(contents);
		if (bytesRead >= contents.length) return "unavailable";
		return mode(contents.toString("utf8", 0, bytesRead).trim().split(/\s+/)[0] ?? "");
	} finally {
		await file.close();
	}
}
interface Options {
	mode: string;
	rendezvous: boolean;
	relay: string;
}
function clientRoute(parent: string, options?: Options) {
	if (!options) return parent;
	const current = mode(parent);
	if (current !== options.mode || current === "unavailable")
		throw new Error("Parent settings changed. Reopen machine settings.");
	const { rendezvous, relay } = options;
	if (rendezvous && current !== "auto" && current !== "private-auto")
		throw new Error("Rendezvous is disabled on this parent.");
	if (relay && (current === "direct" || !relay.startsWith("https://") || !validOrigin(relay)))
		throw new Error("Use an HTTPS relay origin without a path, credentials or query.");
	const route = rendezvous ? parent : parent === "auto" ? "public" : parent.replace(/^auto\+/, "");
	return relay ? `${route},${relay}` : route;
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
export async function invite(dir: string, machine: string, options?: Options) {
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
		const route = clientRoute(address, options);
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
			`printf '%s\\n' '${peer} ${route} ${slot} ${ticket}' | sh install.sh)`,
		].join("; ");
	});
}
