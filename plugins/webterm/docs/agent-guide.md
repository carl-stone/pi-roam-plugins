# Show Ghostty or work in a Webterm shell

When someone asks to see Ghostty, show the pane without starting a shell. Only use terminal tools when the request involves a running process or a new interactive session.

## Show or hide the pane

Inspect `api("rcarmo__webterm")` in Code Mode. `rcarmo__webterm__pane__open({})` shows the session pane. `rcarmo__webterm__pane__close({})` requests that viewers hide it. Shells survive pane closure and browser reloads. A person can choose a target with **New…** in the pane or **New Ghostty terminal…** in the command palette without moving the conversation. Pi Roam’s built-in Terminals has a separate window list.

## Work in the intended window

Agent terminal operations require Work on the machine.

1. Call `rcarmo__webterm__terminal__list({})`. Match the machine, window number and working folder. Pass the window’s `id` as `terminal`. For a requested new shell, use `rcarmo__webterm__terminal__open({})` to start at the conversation’s location. Pass `machine` to choose another machine and optionally pass `cwd`; without `cwd` a different machine starts in its own home folder. The target must provide native kept terminals. An optional `command` runs immediately.
2. Get permission before capturing scrollback with `rcarmo__webterm__terminal__read({ terminal })`. Pass the returned byte `cursor` on the next read. Redact secrets before sharing.
3. Check the active program before sending input, and confirm before taking over a person’s shell. Use `rcarmo__webterm__terminal__send({ terminal, text })` or pass `keys` such as `["Enter"]`. Check output before retrying. `sent: true` cannot establish command success.

Confirm the exact window before `rcarmo__webterm__terminal__close({ terminal })`: this terminates the shell.
