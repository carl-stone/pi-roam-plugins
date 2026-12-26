# Update a shared session plan

When someone wants a checklist or a progress update, read the session’s existing plan first. Keep other people’s steps and mark work complete only after checking the result.

## Make a small change

Inspect `api("rcarmo__plan")` in Code Mode. Use `rcarmo__plan__read({})` to get `plan`, `markdown` and `revision`. The checklist belongs to the whole session, survives conversation resets and can affect when a linked goal stops.

For example, after verifying the named step, use a unique match and guard against concurrent edits:

```
const current = await tools.rcarmo__plan__read({});
return tools.rcarmo__plan__patch({
  expectedRevision: current.revision,
  patches: [{ operation: "update", match: "Check totals", status: "completed" }]
});
```

Batch `add`, `update` or `remove` operations by unique text or 1-based index. Keep at most one `in_progress` step; others are `pending` or `completed`. For exact text changes use `rcarmo__plan__edit`. On conflict, read again and reconcile before retrying.

## Replace or share

Confirm before replacing shared work with `rcarmo__plan__update` (structured steps), `rcarmo__plan__write` (Markdown, up to 64 KiB) or `rcarmo__plan__reset` (five starter items). Pass `expectedRevision` each time.

People need Read to follow and Send to edit or submit. **Save and send** can steer a running turn. `rcarmo__plan__pane__close({})` requests closure but leaves unsaved drafts open.
