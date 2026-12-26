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

async function distribution(dir: string, options?: Options) {
	const peer = await readFile(join(dir, "public"), "utf8");
	const [address, base, x64, arm64, extra] = (await readFile(join(dir, "distribution"), "utf8")).trim().split(/\s+/);
	if (
		extra !== undefined ||
		!address ||
		!validRoute(address) ||
		!base ||
		!/^https?:\/\/[a-zA-Z0-9.:_/-]+$/.test(base) ||
		!x64 ||
		!arm64 ||
		![peer, x64, arm64].every((v) => /^[a-f0-9]{64}$/.test(v))
	)
		throw new Error("Invalid Hydra distribution settings.");
	return { peer, route: clientRoute(address, options), base, x64, arm64 };
}

async function unpairedSlot(dir: string, machine: string) {
	const folder = join(dir, slotOf(machine));
	const info = await lstat(folder);
	if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
		throw new Error("Invalid Hydra machine directory.");
	try {
		await lstat(join(folder, "peer"));
		throw new Error("Already paired.");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return folder;
}

const TTL_MS = 600_000;

async function fresh(path: string) {
	try {
		return Date.now() - (await lstat(path)).mtimeMs < TTL_MS;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return false;
	}
}

async function writeTicket(folder: string, publish: "exclusive" | "replace") {
	const file = join(folder, "invite");
	const ticket = randomBytes(32).toString("hex");
	const pending = join(folder, `pending-${randomBytes(8).toString("hex")}`);
	if (publish === "exclusive" && (await fresh(file))) throw new Error("An invitation is already pending.");
	if (publish === "replace" && (await fresh(join(folder, ".provisioning"))))
		throw new Error("An approved Hydra installation is in progress.");
	await writeFile(pending, ticket, { mode: 0o600, flag: "wx" });
	try {
		await rename(pending, file);
	} finally {
		await rm(pending, { force: true });
	}
	return ticket;
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
export async function invite(dir: string, machine: string, options?: Options) {
	return locked(dir, async () => {
		const { peer, route, base, x64, arm64 } = await distribution(dir, options);
		const folder = await unpairedSlot(dir, machine);
		const ticket = await writeTicket(folder, "replace");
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
			`printf '%s\\n' '${peer} ${route} ${slotOf(machine)} ${ticket}' | sh install.sh)`,
		].join("; ");
	});
}

export async function provisionDistribution(dir: string, machine: string) {
	await unpairedSlot(dir, machine);
	if (!(await lstat(join(dir, "connect"))).isSocket()) throw new Error("The Hydra parent needs to be running.");
	const setup = await distribution(dir, { mode: await setupMode(dir), rendezvous: false, relay: "" });
	if (!setup.base.startsWith("https://")) throw new Error("Automated provisioning requires an HTTPS release URL.");
	return setup;
}
export type ProvisionDistribution = Awaited<ReturnType<typeof provisionDistribution>>;

export async function provisionInvitation(dir: string, machine: string, expected: ProvisionDistribution) {
	return locked(dir, async () => {
		if (JSON.stringify(await provisionDistribution(dir, machine)) !== JSON.stringify(expected))
			throw new Error("The Hydra parent distribution changed after review.");
		const folder = await unpairedSlot(dir, machine);
		const lease = join(folder, ".provisioning");
		if (await fresh(lease)) throw new Error("An approved Hydra installation is in progress.");
		await rm(lease, { force: true });
		const attempt = randomBytes(16).toString("hex");
		await writeFile(lease, attempt, { mode: 0o600, flag: "wx" });
		const ticket = await writeTicket(folder, "exclusive").catch(async (error) => {
			await rm(lease, { force: true });
			throw error;
		});
		return {
			record: `${expected.peer} ${expected.route} ${slotOf(machine)} ${ticket}\n`,
			retire: () =>
				locked(dir, async () => {
					const file = join(folder, "invite");
					await removeIfEqual(file, ticket);
					await removeIfEqual(lease, attempt);
				}),
		};
	});
}

async function removeIfEqual(file: string, expected: string) {
	try {
		if ((await readFile(file, "utf8")) === expected) await rm(file, { force: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}
