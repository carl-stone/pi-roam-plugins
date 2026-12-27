export function validExecutionUser(user: string) {
	return user === "" || (/^[a-z_][a-z0-9_-]{0,31}$/.test(user) && user !== "root" && user !== "pi-hydra-link");
}

// Blank and the managed account name both keep the default installer behaviour,
// including reuse of a retained binding and support for old bundles.
export function installerCommand(user: string) {
	return user && user !== "pi-hydra" ? `sh ./install.sh --user ${user}` : "sh ./install.sh";
}

export type ArchiveDistribution = { readonly base: string; readonly x64: string; readonly arm64: string };

// Both installation paths use the same release names, download and digest check.
// These inputs are validated literals for the settings paste block, and fixed
// positional references in the server's private-stdin operation.
export function archivePreparation({ base, x64, arm64 }: ArchiveDistribution) {
	return [
		`case $(uname -m) in`,
		`  x86_64) a=x64 h=${x64} ;;`,
		`  aarch64|arm64) a=arm64 h=${arm64} ;;`,
		`  *) echo 'Unsupported architecture' >&2; exit 1 ;;`,
		`esac`,
		`d=$(mktemp -d); trap 'rm -rf -- "$d"' EXIT`,
		`cd "$d"`,
		`url="${base}/pi-roam-hydra-linux-$a.tar.gz"`,
		`{`,
		`  if command -v curl >/dev/null; then curl -q -fsSL --proto '=http,https' --proto-redir '=http,https' "$url" -o bundle`,
		`  else wget --no-config -qO bundle "$url"; fi`,
		`  printf '%s  bundle\\n' "$h" | sha256sum -c -`,
		`  tar --no-same-owner --no-same-permissions -xzf bundle`,
		`} </dev/null`,
	];
}
