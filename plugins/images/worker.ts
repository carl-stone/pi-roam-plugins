import { dirname } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet, invalid, map, unknown } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { HELP_TOOL, PROCESS_TOOL, ProcessInput, ProcessResult } from "./contract.ts";
import { HelpInput, help } from "./help.ts";
import { imagesPlugin } from "./plugin.ts";
import { processImage } from "./process.ts";
import { codecRunner } from "./run-codec.ts";
import { SessionFiles } from "./session-files.ts";

export default defineFacet((host) => {
	contribute(host, imagesPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);
		let busy = false;
		const helpTool = defineTool({
			name: HELP_TOOL,
			description: "Find image edits, format support, limits and recipes. Does not read or write files.",
			parameters: HelpInput,
			structuredOutputSchema: map(unknown()),
			replay: "safe",
			async execute(args) {
				try {
					return answered(help(args));
				} catch (error) {
					throw invalid("args", error instanceof Error ? error.message : "Could not describe image tools");
				}
			},
		});
		const processTool = defineTool({
			name: PROCESS_TOOL,
			description:
				"Inspect, transform, rasterise or animate images in the active working folder. Use image help for operation details and examples. Writes an output file unless inspecting; replacing a file requires explicit overwrite.",
			parameters: ProcessInput,
			structuredOutputSchema: ProcessResult,
			replay: "unsafe",
			async execute(args, api, ctx) {
				if (busy) throw invalid("args", "One image job is already running in this session");
				const env = api.env;
				const here = harness.value;
				if (!env || !here || here.closing)
					throw invalid("args", "Images requires Work on the active session machine and a working folder");
				busy = true;
				try {
					const cwd = env.cwd;
					const environment = env.id;
					const key = conversationKey(api.conversationId);
					const captured = await here.location(key, ctx);
					if (!captured) throw Error("Images requires an active working folder");
					const assertCurrent = async () => {
						ctx.abortSignal?.throwIfAborted();
						const location = await here.location(key, ctx);
						if (
							harness.value !== here ||
							here.closing ||
							location?.machine !== captured.machine ||
							location.folder !== captured.folder
						) {
							throw Error("The conversation moved or closed during image processing");
						}
						const fresh = await here.env(location, ctx);
						ctx.abortSignal?.throwIfAborted();
						if (!fresh || fresh.id !== environment || fresh.cwd !== cwd || env.cwd !== cwd)
							throw Error("The session execution environment changed");
					};
					await assertCurrent();
					const files = await SessionFiles.open(env, ctx, assertCurrent);
					return answered(await processImage(args, files, codecRunner(dirname(pluginFile("package.json")))));
				} catch (error) {
					ctx.abortSignal?.throwIfAborted();
					throw invalid(
						"args",
						error instanceof Error && !("code" in error)
							? error.message
							: "Could not process or write the workspace image",
					);
				} finally {
					busy = false;
				}
			},
		});
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: imagesPlugin.id("extension"),
				namespace: {
					name: "rcarmo__images__tools",
					description: "Offline deterministic image manipulation and inspection.",
				},
				tools: [helpTool, processTool],
			}),
		]);
	});
});
