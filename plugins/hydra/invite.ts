import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";

export const slotOf = (machine: string) => createHash("sha256").update(machine).digest("hex").slice(0, 32);
export function directory() {
	const dir = process.env.PI_HYDRA_DIR;
	if (!dir?.startsWith("/")) throw new Error("Set PI_HYDRA_DIR to the private parent directory.");
	return dir;
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
export async function invite(dir: string, machine: string) {
	const info = await stat(dir);
	if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
		throw new Error("Hydra needs a private parent directory.");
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
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const ticket = randomBytes(32).toString("hex");
	const pending = join(folder, `pending-${randomBytes(8).toString("hex")}`);
	await writeFile(pending, ticket, { mode: 0o600, flag: "wx" });
	await rename(pending, join(folder, "invite"));
	if (
		await stat(join(folder, "peer")).then(
			() => true,
			(e) => {
				if (e.code === "ENOENT") return false;
				throw e;
			},
		)
	) {
		await rm(join(folder, "invite"), { force: true });
		throw new Error("Already paired.");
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
		`tar xzf bundle`,
		`printf '%s\\n' '${peer} ${address} ${slot} ${ticket}' | sh install.sh)`,
	].join("; ");
}
