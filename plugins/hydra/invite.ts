import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { PairingOptions } from "./contract.ts";
import { locked, slotOf } from "./grants.ts";
import { validOrigin } from "./relay.ts";
import { installerCommand, validExecutionUser } from "./setup.ts";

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
function clientRoute(parent: string, options?: PairingOptions) {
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
async function createInvitation(dir: string, machine: string, options?: PairingOptions) {
	const executionUser = options?.executionUser ?? "";
	if (!validExecutionUser(executionUser)) throw new Error("Invalid Hydra execution account.");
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
		return { base, x64, arm64, executionUser, record: `${peer} ${route} ${slot} ${ticket}` };
	});
}

export async function inviteRecord(dir: string, machine: string, options: PairingOptions) {
	return (await createInvitation(dir, machine, options)).record;
}

export async function invite(dir: string, machine: string, options?: PairingOptions) {
	const { base, x64, arm64, executionUser, record } = await createInvitation(dir, machine, options);
	return [
		`(`,
		`  set +x +v; set -eu; umask 077`,
		`  case $(uname -m) in`,
		`    x86_64) a=x64 h=${x64} ;;`,
		`    aarch64|arm64) a=arm64 h=${arm64} ;;`,
		`    *) echo 'Unsupported architecture' >&2; exit 1 ;;`,
		`  esac`,
		`  d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT`,
		`  cd "$d"`,
		`  url="${base}/pi-roam-hydra-linux-$a.tar.gz"`,
		`  if command -v curl >/dev/null; then curl -fsSL "$url" -o bundle`,
		`  else wget -qO bundle "$url"; fi`,
		`  printf '%s  bundle\\n' "$h" | sha256sum -c -`,
		`  tar --no-same-owner --no-same-permissions -xzf bundle`,
		`  ${installerCommand(executionUser)} <<'HYDRA_PAIRING'`,
		record,
		`HYDRA_PAIRING`,
		`)`,
	].join("\n");
}
