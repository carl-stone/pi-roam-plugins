import { hydraPlugin } from "./plugin.ts";
export const messages = hydraPlugin.messages({
	en: {
		title: "Hydra machine",
		edit: "Pair",
		owner: "Only a Pi owner can pair a Hydra machine.",
		denied: "The agent cannot work on this machine here.",
		ready: "Ready",
		waiting: "Waiting for pairing",
		offline: "Unavailable",
		issue: "Create installation command",
		copy: "Copy installation command",
		copied: "Copied",
		instructions:
			"Run as root on a Linux x64 or ARM64 host with systemd. The command expires in 10 minutes. Keep it private.",
	},
});
