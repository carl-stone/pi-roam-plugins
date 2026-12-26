# Check Docker hosts in Portainer

When someone asks about container status, stack ownership or disk usage, identify the Portainer connection and Docker environment separately. Start with a read-only inventory.

## Identify the host

Inspect `api("rcarmo__portainer__endpoint")` in Code Mode. Call `rcarmo__portainer__endpoint__discover({})`. Match the endpoint name and workspace, check `may` for `use` and review the connection’s guardrails. Ask if the target is ambiguous.

1. Pass the Thing ID as `endpoint` to `rcarmo__portainer__endpoint__overview({ endpoint })`. To narrow the result, add the numeric Docker host ID as `environment_id`. Offline or inaccessible hosts can have missing counts.
2. Check `rcarmo__portainer__endpoint__workflow_help({ workflow: "container.list" })`. In workflows, the Docker host number goes in `endpoint_id`. Call `rcarmo__portainer__endpoint__workflow({ endpoint, endpoint_id, workflow: "container.list" })` to check Compose ownership.
3. For visual review, `rcarmo__portainer__endpoint__open_pane({})` shows the read-only dashboard. A container’s CPU percentage counts one core as 100%. I/O counters are cumulative.

## Respect the connection policy

New connections are read-only. People with Edit manage keys and guardrails. Portainer also checks account permissions. Never request a key or use a raw request to bypass a refusal.

Confirm the exact target, impact and recovery plan before any change, especially a redeployment or deletion. After an interrupted operation, inspect the current state before retrying. Keep logs, environment values and credentials out of chat.
