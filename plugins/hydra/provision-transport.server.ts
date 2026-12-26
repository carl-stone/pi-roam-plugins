import { awaitWithContext, type Context } from "@earendil-works/pi-roam/v1";
import { openProcess } from "@earendil-works/pi-roam/v1/server";
import type { ProvisionDistribution } from "./invite.ts";

// Fixed installer operation. The transport is trusted to run this once and not log stdin.
// A future transport can adapt this single operation without passing credentials or offering a shell tool.
export type InstallTransport = (
	setup: ProvisionDistribution,
	stdin: () => Promise<string>,
	ctx: Context,
) => Promise<boolean>;

const script = `
[ "$(id -u)" = 0 ] && [ "$(uname -s)" = Linux ] && [ -d /run/systemd/system ] || exit 1
umask 077
case $(uname -m) in
    x86_64) a=x64 h=$2;;
    aarch64|arm64) a=arm64 h=$3;;
    *) exit 1;;
esac
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
cd "$d"
url=$1/pi-roam-hydra-linux-$a.tar.gz
if command -v curl >/dev/null; then
    curl -fsSL --proto '=https' --proto-redir '=https' -o bundle -- "$url"
else
    wget -q --https-only -O bundle -- "$url"
fi
printf '%s  bundle\\n' "$h" | sha256sum -c -
tar --no-same-owner --no-same-permissions -xzf bundle
/bin/sh install.sh
`;

export function machineInstaller(connection: Parameters<typeof openProcess>[0]): InstallTransport {
	return async (setup, stdin, ctx) => {
		ctx.abortSignal?.throwIfAborted();
		const opening = openProcess(connection, {
			cwd: "/",
			argv: ["/bin/sh", "-eu", "-c", script, "hydra-install", setup.base, setup.x64, setup.arm64],
			inheritEnv: false,
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
			onStdout: () => {},
			onStderr: () => {},
		});
		const proc = await awaitWithContext(opening, ctx).catch((error) => {
			void opening.then(
				(late) => late.close(),
				() => {},
			);
			throw error;
		});
		try {
			ctx.abortSignal?.throwIfAborted();
			const record = await stdin();
			ctx.abortSignal?.throwIfAborted();
			proc.write(record);
			proc.closeStdin();
			return (await awaitWithContext(proc.exited, ctx)) === 0;
		} finally {
			proc.close();
		}
	};
}
