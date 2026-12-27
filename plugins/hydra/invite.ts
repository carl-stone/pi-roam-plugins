import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { PairingOptions } from "./contract.ts";
import { locked, slotOf } from "./grants.ts";
import { validOrigin } from "./relay.ts";
import { archivePreparation, installerCommand, validExecutionUser } from "./setup.ts";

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

async function distribution(dir: string, options?: PairingOptions | "no-lookup") {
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
	const route = clientRoute(
		address,
		options === "no-lookup" ? { mode: mode(address), rendezvous: false, relay: "" } : options,
	);
	return { peer, route, base, x64, arm64 };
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

function pairingRecord(machine: string, peer: string, route: string, ticket: string) {
	return `${peer} ${route} ${slotOf(machine)} ${ticket}`;
}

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
async function createInvitation(dir: string, machine: string, options?: PairingOptions) {
	const executionUser = options?.executionUser ?? "";
	if (!validExecutionUser(executionUser)) throw new Error("Invalid Hydra execution account.");
	return locked(dir, async () => {
		const { base, x64, arm64, peer, route } = await distribution(dir, options);
		const folder = await unpairedSlot(dir, machine);
		const ticket = await writeTicket(folder, "replace");
		return { base, x64, arm64, executionUser, record: pairingRecord(machine, peer, route, ticket) };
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
		...archivePreparation({ base, x64, arm64 }).map((line) => `  ${line}`),
		`  ${installerCommand(executionUser)} <<'HYDRA_PAIRING'`,
		record,
		`HYDRA_PAIRING`,
		`)`,
	].join("\n");
}

export async function provisionDistribution(dir: string, machine: string) {
	await unpairedSlot(dir, machine);
	if (!(await lstat(join(dir, "connect"))).isSocket()) throw new Error("The Hydra parent needs to be running.");
	return distribution(dir, "no-lookup");
}
export type ProvisionDistribution = Awaited<ReturnType<typeof provisionDistribution>>;

export async function provisionInvitation(dir: string, machine: string, expected: ProvisionDistribution) {
	return locked(dir, async () => {
		await checkProvisionDistribution(dir, machine, expected);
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
			record: `${pairingRecord(machine, expected.peer, expected.route, ticket)}\n`,
			retire: () =>
				locked(dir, async () => {
					const file = join(folder, "invite");
					// If retiring the invite fails, leave the lease to expire with it.
					await removeIfEqual(file, ticket);
					await removeIfEqual(lease, attempt);
				}),
		};
	});
}

export async function checkProvisionDistribution(dir: string, machine: string, expected: ProvisionDistribution) {
	const current = await provisionDistribution(dir, machine);
	if ((["peer", "route", "base", "x64", "arm64"] as const).some((key) => current[key] !== expected[key]))
		throw new Error("The Hydra parent distribution changed after review.");
}

async function removeIfEqual(file: string, expected: string) {
	try {
		if ((await readFile(file, "utf8")) === expected) await rm(file, { force: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}
