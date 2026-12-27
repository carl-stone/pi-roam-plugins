# Resource dashboard

`ResourceSection` owns an independent SearchField, match count, collapse and pagination. Give it translated labels, the current list, a function that exposes searchable terms, and a renderer using `ResourceCard`. Pass `loading` for an initial load and `unavailable` for a refused or offline source; neither should look like a valid empty inventory. The parent owns permissions, data reads and actions and can reset the page when an extra filter changes.

`Freshness` shows a server-supplied timestamp as a relative age, with an exact local time on hover or keyboard focus. The consumer supplies the words and optionally a stale threshold. Keep snapshot age separate from live readings or chart samples.

`DashboardAction` uses one translated `label` for the Elanor icon button’s accessible name and tooltip. Supply the icon, click handler and any disabled or expanded state. Keep permission checks in the consumer.

`useDashboardRefresh` schedules one read after the previous load settles and defers a due read while the pane is hidden. Consumers own the read, cancellation and pending state. `RefreshMinutesField` uses Elanor’s native number control; `refreshInterval` scales the saved minutes per hour to Hour, Day or Week.

Used by the Proxmox and Portainer cluster/endpoint pages and session panes. The components are web-only; `refresh.ts` can also be used in preference schemas. Stage the catalog root with `shared/` in tests.

Use the stylesheet’s `compact` class on session dashboards for 11.5 px labels and 12.5 px headings at the default browser text size. It also sets the metric grid’s type scale, without changing host controls or full-page dashboards.

## Format byte readings

Proxmox and Portainer use [`byte-readings.ts`](byte-readings.ts) for the value next to each reading. Import `formatRamBytes` for decimal MB, GB or TB, `formatBinaryBytes` for storage and cumulative counters, and `formatByteRate` for binary bytes per second. Pass the original byte count or rate, not a value already scaled to the chart axis. Each reading picks its own unit; the formatter never changes the chart scale. `null` or invalid readings show a dash, whereas zero is a reading.

For example, `formatRamBytes(312_000_000)` shows `312 MB`; `formatByteRate(1024)` shows `1 KiB/s`. Run `bun test shared/resource-dashboard/byte-readings.test.ts` for unit boundaries and run both plugins’ page tests for their labels and tooltips.

## Share one resource

Call [`useDashboardSend`](resource-send.tsx) once per dashboard. Pass the session pane’s own target. On a standalone dashboard, pass `undefined` to ask the person to choose a session and conversation before the preview. Only sessions in the person’s live workspace list appear; the selected conversation checks Send access separately. The plugin checks source access and formats the summary and reference separately. The [sender](../send-to-agent/README.md) checks conversation access and handles review and submission.

```tsx
const { summaryButton, reference } = useDashboardSend({
    target: sendTarget, source: t("paneTitle"), t,
    scope: t("sendScope", thing), summary: sendContext, available: canShare,
});
```

Render `summaryButton` in the header. In a card keyed by resource ID, render `reference(t("sendNode", node.node))` beside the status. Translate `sendReferenceLabel` with the item as its argument. Use the parent Thing ID for `scope`, never a connection URL. Set `available` to false during refresh or after a failure, and pass `null` for an unavailable summary.

Use [`resourceSharing`](test/reference.ts) to check the exact preview, destination and submitted fields with a stand-in. [`checkCardPreview`](test/reference-browser.ts) checks keyboard focus and the note across live theme changes on a phone and desktop.
