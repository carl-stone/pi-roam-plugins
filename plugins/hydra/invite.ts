import { randomBytes } from "node:crypto";
import { type FileHandle, lstat, open, rename, rm } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { PairingOptions } from "./contract.ts";
import { type CheckAuthority, locked, readStateFile, slotOf, statePath, withStateDirectory } from "./grants.ts";
import { validOrigin } from "./relay.ts";
import { parseReleaseBase, verifiedBundleCommand } from "./release-download.ts";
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
const distributionLimit = 4096;

export async function setupMode(dir: string) {
	return withStateDirectory(dir, async (root) => {
		const contents = await readStateFile(statePath(root, "distribution"), distributionLimit);
		return mode(contents.trim().split(/\s+/)[0] ?? "");
	}).catch(() => "unavailable");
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

async function readDistribution(root: FileHandle, options?: PairingOptions) {
	const peer = await readStateFile(statePath(root, "public"), 64);
	const [address, base, x64, arm64, extra] = (await readStateFile(statePath(root, "distribution"), distributionLimit))
		.trim()
		.split(/\s+/);
	const release = base && parseReleaseBase(base);
	if (
		extra !== undefined ||
		!address ||
		!validRoute(address) ||
		!release ||
		![peer, x64, arm64].every((v) => v?.length === 64 && /^[a-f0-9]+$/.test(v))
	)
		throw new Error("Invalid Hydra distribution settings.");
	return { peer, route: clientRoute(address, options), release, x64, arm64 };
}

async function writeTicket(folder: FileHandle, authorize?: CheckAuthority) {
	const file = statePath(folder, "invite");
	const ticket = randomBytes(32).toString("hex");
	const pending = statePath(folder, ".invite.pending");
	await rm(pending, { force: true }); // Inactive staging from an interrupted rotation.
	const handle = await open(pending, "wx", 0o600);
	let published = false;
	try {
		try {
			await handle.writeFile(ticket);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await authorize?.();
		await rename(pending, file);
		published = true;
		await folder.sync();
		await authorize?.();
		return ticket;
	} catch (error) {
		// Roll forward, never restore the ticket that this rotation superseded.
		await rm(published ? file : pending, { force: true });
		await folder.sync();
		throw error;
	}
}

async function retireTicket(dir: string, slot: string, expected: string) {
	return locked(dir, (root) =>
		withStateDirectory(statePath(root, slot), async (folder) => {
			const file = statePath(folder, "invite");
			if ((await readStateFile(file, 64)) === expected) {
				await rm(file);
				await folder.sync();
			}
		}),
	).catch((error) => {
		// Removal of the slot or consumption of the invitation is already safe.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	});
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
async function createInvitation(dir: string, machine: string, options?: PairingOptions, authorize?: CheckAuthority) {
	const executionUser = options?.executionUser ?? "";
	if (!validExecutionUser(executionUser)) throw new Error("Invalid Hydra execution account.");
	const slot = slotOf(machine);
	let issued: string | undefined;
	try {
		const result = await locked(dir, async (root) => {
			await authorize?.();
			const setup = await readDistribution(root, options);
			// A stale request after deletion must never recreate an authorised slot.
			const ticket = await withStateDirectory(statePath(root, slot), async (folder) => {
				try {
					await lstat(statePath(folder, "peer"));
					throw new Error("Already paired.");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				issued = await writeTicket(folder, authorize);
				return issued;
			});
			return { ...setup, ticket };
		});
		// Closing the slot and lock descriptors can yield, too. Never deliver a
		// record to a caller who has since lost access. Retire only our own grant.
		await authorize?.();
		const { peer, route, ticket, ...assets } = result;
		return { ...assets, executionUser, record: `${peer} ${route} ${slot} ${ticket}` };
	} catch (error) {
		if (issued) await retireTicket(dir, slot, issued);
		throw error;
	}
}

export async function inviteRecord(dir: string, machine: string, options: PairingOptions, authorize?: CheckAuthority) {
	return (await createInvitation(dir, machine, options, authorize)).record;
}

export async function invite(dir: string, machine: string, options?: PairingOptions, authorize?: CheckAuthority) {
	const { release, x64, arm64, executionUser, record } = await createInvitation(dir, machine, options, authorize);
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
		`  base='${release.base}'`,
		...verifiedBundleCommand(release.protocol),
		`  ${installerCommand(executionUser)} <<'HYDRA_PAIRING'`,
		record,
		`HYDRA_PAIRING`,
		`)`,
	].join("\n");
}
