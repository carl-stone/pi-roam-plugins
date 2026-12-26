import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { Hydra } from "../contract.ts";
import web from "../web.tsx";

function Page() {
	return <PageView current page={usePageView()} />;
}
for (const width of [375, 1280])
	it(`pairs in machine settings at ${width}px`, async () => {
		const pi = ids.workspace("pi");
		const thing = ids.thing("hydra", Hydra);
		const paired = standInValue<boolean>(false);
		let issued = 0;
		const viewport = { phone: width < 600, width, height: 800 };
		const page = await pageStandIns(
			{
				viewport,
				as: { person: ids.person("owner"), name: "Alex", owner: true },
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
						invite: async () => {
							issued++;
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
			const issue = await page.screen.findByRole("button", { name: "Create installation command" });
			issue.focus();
			page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.ok(document.activeElement === issue));
			await page.user.keyboard("{Enter}");
			const copy = await page.screen.findByRole("button", { name: "Copy installation command" });
			assert.equal(issued, 1);
			await waitFor(() => assert.ok(document.activeElement === copy));
			page.behavior.setViewport(viewport, "light");
			await waitFor(() => assert.ok(document.activeElement === copy));
			assert.ok(!document.body.textContent?.includes("stand-in only"));
			paired.set(true);
			await waitFor(() => assert.ok(!copy.isConnected));
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(ctx);
		}
	});
