export function validExecutionUser(user: string) {
	return user === "" || (/^[a-z_][a-z0-9_-]{0,31}$/.test(user) && user !== "root" && user !== "pi-hydra-link");
}

// Blank and the managed account name both keep the default installer behaviour,
// including reuse of a retained binding and support for old bundles.
export function installerCommand(user: string) {
	return user && user !== "pi-hydra" ? `sh ./install.sh --user ${user}` : "sh ./install.sh";
}
