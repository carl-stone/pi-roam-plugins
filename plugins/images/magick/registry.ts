import type { RasterFormat } from "../codec/limits.ts";
import { colourSpecs } from "./colour.ts";
import { compressionSpecs } from "./compression.ts";
import { filtersSpecs } from "./filters.ts";
import { geometrySpecs } from "./geometry.ts";
import { bindingInventory, imageProperties } from "./inventory.ts";
import { measureSpecs } from "./measure.ts";
import { pixelsSpecs } from "./pixels.ts";
import { type Args, type PrimitiveId, type PrimitiveSpec, validate } from "./spec.ts";

export const specs: readonly PrimitiveSpec[] = [
	...geometrySpecs,
	...measureSpecs,
	...pixelsSpecs,
	...colourSpecs,
	...filtersSpecs,
	...compressionSpecs,
];
export const byId = new Map<string, PrimitiveSpec>(specs.map((entry) => [entry.id, entry]));
if (byId.size !== specs.length) throw Error("Duplicate primitive descriptor");
const nonCallable: Partial<Record<PrimitiveId, string>> = {
	"image.readFromCanvas": "Requires a DOM canvas, which the headless codec does not expose.",
	"image.writeToCanvas": "Requires a DOM canvas, which the headless codec does not expose.",
	"image.encipher": "Passphrases cannot be passed through recorded tool arguments.",
	"image.decipher": "Passphrases cannot be passed through recorded tool arguments.",
};
const sourcesAndSinks = new Set([
	"image.ping",
	"image.read",
	"image.write",
	"collection.ping",
	"collection.read",
	"collection.write",
]);

export type Step = { op: string; args?: Args };
export type CheckedStep = { op: PrimitiveId; args: Args };
export const MAX_STEPS = 12;
export const MAX_SOURCES = 4;
export const MAX_SEQUENCE = 8;

export function checkSteps(
	steps: readonly Step[],
	sources: readonly string[],
	willWrite: boolean,
	outputFormat?: RasterFormat,
): CheckedStep[] {
	if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS)
		throw Error("Image pipelines require 1–12 steps");
	const permitted = new Set(sources);
	if (permitted.size !== sources.length || sources.length > MAX_SOURCES)
		throw Error("Use up to four distinct auxiliary image identifiers");
	const used = new Set<string>();
	let changes = false;
	const checked = steps.map((step, index) => {
		if (!step || typeof step !== "object" || !Object.keys(step).every((key) => key === "op" || key === "args"))
			throw Error(`Step ${index + 1} has unexpected fields`);
		const descriptor = byId.get(step.op);
		if (!descriptor) throw Error(`Step ${index + 1}: image primitive unavailable; use help for the inventory`);
		if (descriptor.outputFormats && (!outputFormat || !descriptor.outputFormats.includes(outputFormat))) {
			throw Error(`Step ${index + 1} requires ${descriptor.outputFormats.join(" or ").toUpperCase()} output`);
		}
		const args = step.args ?? {};
		validate(descriptor.args, args, `step ${index + 1} args`);
		for (const field of descriptor.sourceFields ?? []) {
			const id = args[field];
			if (typeof id !== "string" || !permitted.has(id))
				throw Error(`Step ${index + 1}: auxiliary image is not declared`);
			used.add(id);
		}
		changes ||= descriptor.effect !== "inspect";
		return { op: descriptor.id, args };
	});
	if (used.size !== permitted.size) throw Error("The job declares an unused auxiliary image");
	if (changes !== willWrite)
		throw Error(
			changes
				? "A transforming pipeline requires an explicit output file"
				: "A read-only pipeline does not accept an output file",
		);
	return checked;
}

const inventory = Object.entries(bindingInventory)
	.flatMap(([scope, methods]) =>
		Object.entries(methods).map(([name, overloads]) => {
			const id = `${scope}.${name}` as PrimitiveId;
			const spec = byId.get(id);
			const status = spec?.status ?? (nonCallable[id] ? "unavailable" : sourcesAndSinks.has(id) ? "io" : "pending");
			return {
				id,
				scope,
				status,
				overloads,
				...(spec
					? { effect: spec.effect, description: spec.description }
					: {
							reason:
								nonCallable[id] ??
								(sourcesAndSinks.has(id)
									? "Use workspace input/output on the Images tools, not a path-taking binding call."
									: "No qualified adapter in this release."),
						}),
			};
		}),
	)
	.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export function primitiveHelp(options: {
	scope?: string;
	query?: string;
	primitive?: string;
	cursor?: number;
	limit?: number;
}) {
	if (options.primitive) {
		const item = inventory.find(({ id }) => id === options.primitive);
		if (!item) throw Error("Unknown image primitive; call help with scope magick for the inventory");
		const spec = byId.get(item.id);
		return {
			...item,
			...(spec
				? {
						argsSchema: spec.args,
						resultSchema: spec.result,
						example: { op: spec.id, args: spec.example },
						...(spec.restrictions ? { restrictions: spec.restrictions } : {}),
					}
				: {}),
		};
	}
	const matches = inventory.filter(
		({ id, scope }) =>
			(!options.scope || options.scope === "magick" || options.scope === scope) &&
			(!options.query || id.toLowerCase().includes(options.query.toLowerCase())),
	);
	const start = options.cursor ?? 0;
	const size = options.limit ?? 20;
	const counts: Record<string, number> = {};
	for (const { status } of matches) counts[status] = (counts[status] ?? 0) + 1;
	return {
		matches: matches.length,
		counts,
		entries: matches.slice(start, start + size),
		nextCursor: start + size < matches.length ? start + size : null,
		...(options.scope === "image" ? { properties: [...imageProperties] } : {}),
	};
}
