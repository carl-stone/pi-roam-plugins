# Worker write target

Use `resolveWriteTarget` before a worker creates a file or replaces one at a caller-supplied path. Draw.io uses it for validated diagram XML; Office uses it for generated workbooks and documents. Each worker decides which formats and callers to accept and performs its own write.

## Adopt it

Import `resolveWriteTarget` from [the worker entry point](worker.ts). Resolve the caller's path with `env.absolutePath`, and validate the format and the content before calling the helper: it may create missing parent folders.

```ts
const target = await resolveWriteTarget(env, fullPath, overwrite, ctx);
const written = await env.writeFile(target, content, ctx);
```

For paths within the working folder, the nearest existing ancestor must resolve within that folder before the helper creates directories. An explicitly named path outside the working folder is allowed if the worker has write access. A final symlink is refused, and a regular file can be replaced only with `overwrite: true`.

These are best-effort pathname checks. `ExecutionEnv.writeFile` has no no-follow or exclusive-create option. Another process can replace the target or any directory on the path between operations. The helper is not an authorization boundary, an atomic overwrite check or a compare-and-swap.

Run the Draw.io and Office worker tests separately with `SELECTED_PLUGINS=<slug> bun run test:plugins`. Each stages the plugin with `shared/` and checks nested creation, overwrite and the path policy.
