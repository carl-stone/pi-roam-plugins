import { awaitWithContext, type Context } from "@earendil-works/pi-roam/v1";
import { openProcess } from "@earendil-works/pi-roam/v1/server";
import { type ArchiveDistribution, archivePreparation } from "./setup.ts";

// Fixed installer operation. The transport is trusted to run this once and not log stdin.
// A future transport can adapt this single operation without passing credentials or offering a shell tool.
export type InstallTransport = (
	setup: ArchiveDistribution,
	stdin: () => Promise<string>,
	ctx: Context,
) => Promise<boolean>;

const script = [
	`[ "$(id -u)" = 0 ] && [ "$(uname -s)" = Linux ] && [ -d /run/systemd/system ] || exit 1`,
	`umask 077`,
	...archivePreparation({ base: "$1", x64: "$2", arm64: "$3" }),
	`/bin/sh ./install.sh`,
].join("\n");

export function machineInstaller(connection: Parameters<typeof openProcess>[0]): InstallTransport {
	return async (setup, stdin, ctx) => {
		ctx.abortSignal?.throwIfAborted();
		const info = await awaitWithContext(connection.info(), ctx);
		if (info.os !== "linux") throw new Error("Hydra provisioning requires a Linux machine.");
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
