// roam-test: server shared/test/scheme.node.ts
// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { waitFor } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { Hydra } from "../contract.ts";
import { HydraDashboard } from "../dashboard.tsx";
import { LinkMetrics, windows } from "../metrics.ts";
import { HydraTimeframePreference } from "../pane-contract.ts";
import web from "../web.tsx";

for (const width of [375, 1280])
	it(`Hydra inventory and accessible Iroh history at ${width}px`, async () => {
		const session = ids.session("lab");
		const thing = ids.thing("labbox", Hydra);
		const viewport = { width, height: 820, phone: width < 600 };
		const queries: string[] = [];
		const page = await fixturePage(
			{
				viewport,
				tree: {
					workspace: ids.workspace("pi"),
					kind: ids.kind("pi.things.pi"),
					name: "Root",
					things: [
						{ thing, kind: Hydra.name, name: "Lab machine", ticks: ["read"] },
						{ thing: ids.thing("other", Hydra), kind: Hydra.name, name: "No access", ticks: [] },
					],
					children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Test" }],
				},
				preferences: [[HydraTimeframePreference, "day"]],
				serve: [
					{
						serve: (host) =>
							host.serve(
								LinkMetrics,
								({ scale, machine, workspace }) => {
									assert.equal(machine, thing);
									assert.equal(workspace, session);
									queries.push(scale);
									const { step } = windows[scale];
									const end = Math.floor(Date.now() / 1000 / step) * step;
									return {
										report: constant({
											path: "relay" as const,
											samples: Array.from({ length: 5 }, (_, i) => {
												const at = end - (4 - i) * step;
												return {
													at,
													last: at,
													path: "relay" as const,
													rtt: i + 2,
													streams: 2,
													rx: i * 100,
													tx: 1200,
													rxPackets: 5,
													txPackets: 3,
													lost: 0,
													window: 8192,
												};
											}),
										}),
									};
								},
								{ admit: () => constant(allow({})) },
							),
					},
				],
				builtIns: [
					"things",
					"chrome",
					"commands",
					"environments",
					"sessions",
					"preferences",
					"transcript",
					"mentions",
					"layout",
					"coding",
				],
				facets: [{ name: "rcarmo.hydra", facet: web }],
			},
			ctx,
		);
		try {
			page.render(<HydraDashboard session={session} />);
			await page.screen.findByText("Connected · Relay");
			assert.ok(page.screen.queryByText("No access") === null);
			assert.equal(page.screen.getAllByRole("slider").length, 8);
			const chart = page.screen.getByRole("slider", { name: "Lab machine · RTT" });
			chart.focus();
			await page.user.keyboard("{End}{ArrowLeft}");
			await page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.ok(document.activeElement === chart));
			assert.match(chart.getAttribute("aria-valuetext") ?? "", /5 ms/);
			await page.user.keyboard("{Escape}");
			await page.user.click(page.screen.getByRole("button", { name: "Week" }));
			await waitFor(() => assert.ok(queries.includes("week")));
			await page.behavior.setViewport(viewport, "light");
			await page.screen.findByText("Iroh · 60 min averages");
			assert.equal(queries[0], "day");
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(ctx);
		}
	});
