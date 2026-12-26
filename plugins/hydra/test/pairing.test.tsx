// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { Hydra, type LinkPath } from "../contract.ts";
import web from "../web.tsx";

function Page() {
	return <PageView current page={usePageView()} />;
}
for (const [width, owner] of [
	[375, true],
	[1280, true],
	[375, false],
] as const)
	it(`machine settings for ${owner ? "an owner" : "a non-owner"} at ${width}px`, async () => {
		const pi = ids.workspace("pi");
		const thing = ids.thing("hydra", Hydra);
		const paired = standInValue<boolean>(false);
		const issued: unknown[] = [];
		const revoked: number[] = [];
		const path = standInValue<LinkPath>(owner ? "unpaired" : "direct");
		const mode = standInValue<string>("auto");
		const viewport = { phone: width < 600, width, height: 800 };
		const page = await fixturePage(
			{
				viewport,
				as: { person: ids.person("owner"), name: "Alex", owner },
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Root",
					things: [{ thing, kind: Hydra.name, name: "Lab", ticks: ["read", "use", "pair"] }],
				},
				serve: [
					standIn(Hydra, ({ self }) => ({
						status: self.derive([paired.watch(self)], ([p]) =>
							p ? ("ready" as const) : ("unavailable" as const),
						),
						paired: paired.watch(self),
						setupMode: mode.watch(self),
						linkPath: path.watch(self),
						pairingRevision: self.derive([paired.watch(self)], ([isPaired]) => (isPaired ? 123 : 0)),
						revoke: async (revision) => {
							revoked.push(revision);
							paired.set(false);
							path.set("unpaired");
							return null;
						},
						invite: async () => {
							throw new Error("expected explicit options");
						},
						inviteWith: async (options) => {
							issued.push(options);
							return "stand-in only";
						},
					})),
				],
				builtIns: ["things", "environments", "transcript", "mentions", "preferences"],
				facets: [{ name: "rcarmo.hydra", facet: web }],
				address: `/w/${pi}/t/${thing}/settings`,
			},
			ctx,
		);
		try {
			page.render(<Page />);
			if (!owner) {
				paired.set(true);
				const status = await page.screen.findByRole("status", { name: "Link status" });
				assert.equal(status.textContent, "Connected · Direct");
				assert.ok(page.screen.queryByRole("button", { name: "Revoke pairing" }) === null);
				assert.ok(page.screen.queryByRole("button", { name: "Create installation command" }) === null);
				return;
			}
			const issue = await page.screen.findByRole("button", { name: "Create installation command" });
			const discovery = await page.screen.findByRole("checkbox", { name: "Rendezvous discovery" });
			discovery.focus();
			await page.user.keyboard(" ");
			await page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.ok(document.activeElement === discovery));
			assert.ok(page.screen.queryByText("Iroh public"));
			assert.equal(page.screen.queryByRole("textbox", { name: "Relay URL" }) === null, true);
			issue.focus();
			await page.user.keyboard("{Enter}");
			const copy = await page.screen.findByRole("button", { name: "Copy installation command" });
			assert.deepEqual(issued, [{ mode: "auto", rendezvous: false, relay: "" }]);
			await waitFor(() => assert.ok(document.activeElement === copy));
			await page.behavior.setViewport(viewport, "light");
			await waitFor(() => assert.ok(document.activeElement === copy));
			assert.ok(!document.body.textContent?.includes("stand-in only"));
			paired.set(true);
			path.set("connecting");
			await waitFor(() => assert.ok(!copy.isConnected));
			const status = await page.screen.findByRole("status", { name: "Link status" });
			assert.equal(status.textContent, "Connecting");
			for (const [category, label] of [
				["relay", "Connected · Relay"],
				["direct", "Connected · Direct"],
				["offline", "Offline"],
				["unavailable", "Status unavailable"],
			] as const) {
				path.set(category);
				await waitFor(() => assert.equal(status.textContent, label));
			}
			const revoke = await page.screen.findByRole("button", { name: "Revoke pairing" });
			revoke.focus();
			await page.user.keyboard("{Enter}");
			let dialog = await page.screen.findByRole("dialog", { name: "Revoke this machine’s pairing?" });
			const cancel = within(dialog).getByRole("button", { name: "Cancel" });
			await waitFor(() => assert.equal(document.activeElement === cancel, true));
			await page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.equal(document.activeElement === cancel, true));
			await page.user.keyboard("{Enter}");
			await waitFor(() => assert.equal(document.activeElement === revoke, true));
			assert.deepEqual(revoked, []);
			await page.user.keyboard("{Enter}");
			dialog = await page.screen.findByRole("dialog", { name: "Revoke this machine’s pairing?" });
			await page.user.click(within(dialog).getByRole("button", { name: "Revoke pairing" }));
			await page.screen.findByRole("button", { name: "Create installation command" });
			assert.deepEqual(revoked, [123]);
			assert.equal(status.textContent, "Waiting for pairing");
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(ctx);
		}
	});
