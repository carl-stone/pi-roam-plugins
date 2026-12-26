import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, type ViewId } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { editorPaneRoute } from "../contract.web.ts";

const path = "/workspace/example.md";
const machine = ids.thing("editor-fixture", Machine);
const content =
	"---\ntitle: 'Design review'\nrating: +4.50\nupdated: 2026-12-26T14:30:45Z\ntags: [editor, draft]\nlink: https://example.com/note\n---\n\n# Design review\n\n| Section | Owner | Status |\n| --- | --- | --- |\n| Properties | Alex | Ready |\n| Tables | Sam | Draft |\n";
const fixture = `
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { EditorService } from "./contract.ts";
export default defineFacet((host) => {
	const machine = ${JSON.stringify(machine)};
	const path = ${JSON.stringify(path)};
	const content = ${JSON.stringify(content)};
	host.serve(EditorService, () => ({
		findFiles: async () => ({ machine, rootFolder: "/workspace", items: [], truncated: false }),
		readFile: async () => ({ machine, path, content, size: content.length, mtimeMs: 1000, sha256: "editor_browser_fixture_1000", writable: true }),
		resolveMarkdownTarget: async () => ({ machine, resolvedPath: path, kind: "file" }),
		readMarkdownAsset: async () => { throw new Error("Unused in this fixture"); },
		saveFile: async () => { throw new Error("Save must refuse pending input"); },
	}), { admit: admitOwner });
});
`;

const toggle = '[data-editor-mode="live"]';
const root = "[data-editor-frontmatter-structured]";
const textInput = '[data-editor-frontmatter-input="scalar"]';
const nativeInput = '[data-editor-frontmatter-native="number"]';
const select = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

it(
	"edits properties and tables in phone and desktop panes and preserves focus across theme changes",
	{ skip: BROWSER_SKIP, timeout: 80_000 },
	async (test) => {
		const dir = await mkdtemp(join(tmpdir(), "editor-properties-browser-"));
		test.after(() => rm(dir, { recursive: true, force: true }));
		const plugin = await stagePlugin(dir, "editor");
		// The staged source uses the checkout's pinned client packages. No install or network access.
		const installed = fileURLToPath(new URL("../../../node_modules", import.meta.url));
		for (const name of ["@codemirror", "@lezer", "@replit", "@marijn", "crelt", "style-mod", "w3c-keyname"]) {
			await cp(join(installed, name), join(dir, "node_modules", name), { recursive: true, dereference: true });
		}
		await writeFile(join(plugin, "server.ts"), fixture);
		const page = await openPage({ plugins: [dir, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP }, ctx);
		const { server, browser } = page;
		try {
			assert.deepEqual(server.errors, []);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const harness = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, ctx);
			try {
				const address = targetPath(
					[pi, harness.workspace],
					{ kind: "workspace", workspace: harness.workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					["~side", "rcarmo.editor.pane", ...editorPaneRoute.format({ machine, path })],
				);
				for (const viewport of [DESKTOP, PHONE]) {
					await browser.size(viewport);
					await browser.colorScheme("light");
					await page.open(address);
					assert.deepEqual(server.errors, []);
					await browser.wait(
						`${select(toggle)}?.getBoundingClientRect().width > 0 && !!document.querySelector('[data-editor-status="clean"]')`,
					);
					await browser.evaluate("document.fonts.ready.then(() => true)");
					if (viewport.width === DESKTOP.width) {
						const divider = '[data-pane-divider][data-direction="row"]';
						const box = await browser.box(divider);
						await browser.drag(divider, box.x - 180, box.y + box.height / 2);
					}
					// A mode change keeps the mounted editor and swaps raw YAML for the property rows.
					assert.deepEqual(
						await browser.evaluate(
							`Array.from(document.querySelectorAll('[data-editor-mode]'),item=>item.dataset.editorMode)`,
						),
						["source", "live"],
					);
					await browser.click('[data-editor-mode="source"]');
					const editor = select("[data-editor-cm]");
					await browser.wait(
						`${editor}?.shadowRoot?.querySelector('.cm-content')?.textContent.includes('rating: +4.50') && !${select(root)}`,
					);
					await browser.click(toggle);
					await browser.wait(
						`${select(toggle)}.getAttribute('aria-pressed') === 'true' && !${editor}.shadowRoot.querySelector('.cm-content').textContent.includes('rating: +4.50')`,
					);
					await browser.wait(`!!${select(root)}`);
					await browser.click('[data-editor-frontmatter-icon="updated"]');
					const timeInput = select('[data-editor-frontmatter-native="datetime-local"]');
					await browser.wait(
						`${timeInput}?.value === '2026-12-26T14:30' && document.activeElement === ${timeInput}`,
					);
					await browser.escape();
					await browser.wait(
						`!${timeInput} && document.activeElement === ${select('[data-editor-frontmatter-icon="updated"]')}`,
					);
					await browser.click("[data-editor-frontmatter-add]");
					const name = select("[data-editor-frontmatter-add-name]");
					const triggerSelector = '[data-editor-frontmatter-add-form] [role="combobox"]';
					const trigger = select(triggerSelector);
					await browser.wait(`document.activeElement === ${name}`);
					await browser.call("Input.insertText", { text: "aliases" });
					assert.equal(
						await browser.evaluate(`(() => {
						const field=${name};
						const row=field.closest('[data-editor-frontmatter-row]');
						const value=row.querySelector('[data-editor-frontmatter-input="add"]');
						const existing=document.querySelector('[data-editor-frontmatter-rename="title"]').closest('[data-editor-frontmatter-row]');
						const box=field.getBoundingClientRect();
						return box.width>52 && box.right<=value.getBoundingClientRect().left &&
							row.scrollWidth <= row.clientWidth && getComputedStyle(row).gridTemplateColumns === getComputedStyle(existing).gridTemplateColumns;
					})()`),
						true,
					);
					await browser.click(triggerSelector);
					await browser.wait(`${trigger}?.getAttribute('aria-expanded') === 'true'`);
					await browser.escape();
					await browser.wait(
						`${trigger}?.getAttribute('aria-expanded') === 'false' && ${name}?.value === 'aliases'`,
					);
					await browser.wait(`document.activeElement === ${trigger}`);
					await browser.escape();
					await browser.wait(`!${name} && document.activeElement === ${select("[data-editor-frontmatter-add]")}`);
					await browser.click('[data-editor-frontmatter-rename="title"]');
					const key = select('[data-editor-frontmatter-input="rename"]');
					await browser.wait(
						`${key} && document.activeElement === ${key} && !!${key}.closest('[data-editor-frontmatter-key]')`,
					);
					await browser.escape();
					await browser.click('[data-editor-frontmatter-edit="title"]');
					const input = select(textInput);
					await browser.wait(`document.activeElement === ${input}`);
					await browser.evaluate(`${input}.select()`);
					await browser.call("Input.insertText", { text: "Unapplied note" });
					await browser.evaluate(`${input}.setSelectionRange(2, 5)`);
					const initialColor = await browser.evaluate(`getComputedStyle(${input}).color`);
					for (const scheme of ["dark", "light"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches &&
							(getComputedStyle(${input}).color === ${JSON.stringify(initialColor)}) === ${scheme === "light"}`);
						assert.equal(
							await browser.evaluate(`(() => {
							const input = ${input};
							const root = ${select(root)};
							const row = input.closest('[data-editor-frontmatter-row]');
							const bounds = root.getBoundingClientRect();
							const fits = [...root.querySelectorAll('input, button, a')].filter(el => el.offsetWidth).every(el => {
								const box = el.getBoundingClientRect();
								return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
							});
							const bar = document.querySelector('[data-editor-bar]');
							return fits && bar.scrollWidth <= bar.clientWidth && row.scrollWidth <= row.clientWidth &&
								document.activeElement === input && input.value === 'Unapplied note' && input.selectionStart === 2 && input.selectionEnd === 5;
						})()`),
							true,
						);
					}
					await browser.escape();
					await browser.wait(
						`!${input} && document.activeElement === ${select('[data-editor-frontmatter-edit="title"]')}`,
					);
					await browser.click('[data-editor-frontmatter-edit="rating"]');
					const native = select(nativeInput);
					await browser.wait(`${native}?.value === '4.50' && document.activeElement === ${native}`);
					await browser.evaluate(`${native}.select()`);
					await browser.call("Input.insertText", { text: "-" });
					await browser.wait(`${native}.validity.badInput && ${native}.value === ''`);
					const nativeBackground = await browser.evaluate(`getComputedStyle(${native}).backgroundColor`);
					await browser.colorScheme("dark");
					await browser.wait(
						`getComputedStyle(${native}).backgroundColor !== ${JSON.stringify(nativeBackground)}`,
					);
					assert.equal(
						await browser.evaluate(`document.activeElement === ${native} && ${native}.validity.badInput`),
						true,
					);
					await browser.click('[data-editor-frontmatter-pending] button[type="submit"]');
					await browser.wait(
						`${select("[data-editor-frontmatter-error]")}?.textContent.includes('complete, valid value') && document.activeElement === ${native}`,
					);
					await browser.escape();
					const shadow = `${editor}.shadowRoot`;
					const ownerCell = `${shadow}.querySelector('[data-table-editor] input[data-row="1"][data-col="1"]')`;
					await browser.wait(`!!${ownerCell}`);
					await browser.evaluate(`${ownerCell}.closest('td').click()`);
					await browser.wait(`${shadow}.activeElement===${ownerCell}`);
					await browser.call("Input.insertText", { text: "Jess|Lee" });
					await browser.wait(`${ownerCell}.value === 'Jess|Lee' && ${shadow}.activeElement===${ownerCell}`);
					await browser.colorScheme("light");
					await browser.wait(
						`matchMedia('(prefers-color-scheme: light)').matches && ${shadow}.activeElement===${ownerCell}`,
					);
					await browser.call("Input.dispatchKeyEvent", {
						type: "keyDown",
						key: "Tab",
						code: "Tab",
						windowsVirtualKeyCode: 9,
					});
					await browser.call("Input.dispatchKeyEvent", {
						type: "keyUp",
						key: "Tab",
						code: "Tab",
						windowsVirtualKeyCode: 9,
					});
					await browser.wait(
						`${shadow}.activeElement?.dataset.col==='2' && ${shadow}.activeElement?.dataset.row==='1'`,
					);
					assert.equal(
						await browser.evaluate(
							`(()=>{const table=${shadow}.querySelector('[data-table-editor]');return table.scrollWidth<=table.clientWidth+1;})()`,
						),
						true,
					);
					await browser.click('[data-editor-mode="source"]');
					await browser.wait(
						`!${shadow}.querySelector('[data-table-editor]') && ${shadow}.querySelector('.cm-content').textContent.includes('Jess\\\\|Lee')`,
					);
				}
				assert.deepEqual(browser.errors, []);
			} finally {
				await harness.close(ctx);
			}
		} finally {
			await page.close(ctx);
		}
	},
);
