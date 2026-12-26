import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { diagramKind, MAX_DIAGRAM_BYTES } from "./contract.ts";
import { decodeBytes, parseDiagram } from "./mxgraph-xml.ts";

export function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function requireDiagramPath(path: string) {
	const kind = diagramKind(path);
	if (!kind) throw invalid("args", "Expected a .drawio, .dio, .drawio.svg or .dio.svg file.");
	return kind;
}

export function parseForPath(path: string, text: string) {
	const kind = requireDiagramPath(path);
	try {
		const parsed = parseDiagram(text);
		if ((parsed.inspection.format === "svg") !== (kind === "svg")) {
			throw new Error(
				kind === "svg" ? "Expected an SVG with diagram content." : "Expected Draw.io XML, not an SVG wrapper.",
			);
		}
		return parsed;
	} catch (error) {
		// XML errors may include document text. Bound the text that reaches the caller.
		throw invalid("args", reason(error).slice(0, 512));
	}
}

/** A bounded read of an opened regular file, using the same pi-env API on local and SSH machines. */
export async function readBytes(env: ExecutionEnv, path: string, ctx: Context): Promise<Uint8Array | undefined> {
	const opened = await env.openBinaryReader(path, { noFollow: true }, ctx);
	if (!opened.ok) {
		if (opened.error.code === "not_found") return undefined;
		throw invalid("args", `Cannot open diagram: ${opened.error.message}`);
	}
	const reader = opened.value;
	try {
		const read = await reader.read(0, MAX_DIAGRAM_BYTES + 1, ctx);
		if (!read.ok) throw invalid("args", `Cannot read diagram: ${read.error.message}`);
		if (read.value.length > MAX_DIAGRAM_BYTES) throw invalid("args", "Diagram exceeds the 2 MiB file limit.");
		return read.value;
	} finally {
		await reader.close(BACKGROUND_CONTEXT);
	}
}

function splitPath(fullPath: string, windows: boolean): { parent: string; basename: string } {
	const idx = windows ? Math.max(fullPath.lastIndexOf("/"), fullPath.lastIndexOf("\\")) : fullPath.lastIndexOf("/");
	const basename = idx >= 0 ? fullPath.slice(idx + 1) : fullPath;
	if (!basename || basename === "." || basename === "..") throw invalid("args", "Invalid diagram path.");
	if (idx < 0) return { parent: ".", basename };
	let parent = fullPath.slice(0, idx);
	if (parent === "") parent = fullPath[idx]!;
	// "C:file" is drive-relative on Windows; the parent of "C:\file" is the root.
	if (/^[A-Za-z]:$/.test(parent)) parent += fullPath[idx];
	return { parent, basename };
}

/** Separator- and (for Windows-style paths) case-normalised form for containment checks. */
function comparable(path: string, windows: boolean): string {
	let normalized = windows ? path.replace(/\\/g, "/") : path;
	if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
	if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")) normalized = normalized.toLowerCase();
	return normalized;
}

function isWithin(path: string, root: string, windows: boolean): boolean {
	const child = comparable(path, windows);
	const base = comparable(root, windows);
	return child === base || child.startsWith(base.endsWith("/") ? base : `${base}/`);
}

/**
 * Resolve where a diagram write may actually land, refusing to follow
 * symlinks the caller did not name: a final-component symlink is always
 * refused, and when the target is lexically inside the working folder its
 * canonical parent must stay inside the canonical working folder (a planted
 * directory link must not redirect the write outside). Explicit paths
 * elsewhere are canonicalised and written where they point. Returns the
 * canonical target to write to.
 *
 * The environment has no no-follow write, so a concurrent swap of the final
 * component between this check and the write cannot be excluded; pinning the
 * canonical parent narrows the race to that last component.
 */
export async function resolveWriteTarget(
	env: ExecutionEnv,
	fullPath: string,
	overwrite: boolean | undefined,
	ctx: Context,
): Promise<string> {
	const windows = /^[A-Za-z]:[\\/]/.test(env.cwd) || env.cwd.startsWith("\\\\");
	const { parent, basename } = splitPath(fullPath, windows);
	const resolvedParent = await env.canonicalPath(parent, ctx);
	if (!resolvedParent.ok) throw invalid("args", `Cannot resolve the diagram folder: ${resolvedParent.error.message}`);
	if (env.cwd && isWithin(fullPath, env.cwd, windows)) {
		const canonicalCwd = await env.canonicalPath(env.cwd, ctx);
		if (!canonicalCwd.ok) throw invalid("args", `Cannot resolve the working folder: ${canonicalCwd.error.message}`);
		if (!isWithin(resolvedParent.value, canonicalCwd.value, windows))
			throw invalid("args", "Diagram path escapes the working folder through a symbolic link.");
	}
	const parentInfo = await env.fileInfo(resolvedParent.value, ctx);
	if (!parentInfo.ok || parentInfo.value.kind !== "directory")
		throw invalid("args", "The diagram folder is not a directory.");

	const joined = await env.joinPath([resolvedParent.value, basename], ctx);
	if (!joined.ok) throw invalid("args", joined.error.message);
	const target = joined.value;

	const current = await env.fileInfo(target, ctx);
	if (!current.ok) {
		if (current.error.code === "not_found") return target;
		throw invalid("args", current.error.message);
	}
	if (current.value.kind === "symlink")
		throw invalid("args", "The target is a symbolic link, not a regular file; refusing to write through it.");
	if (!overwrite || current.value.kind !== "file")
		throw invalid("args", "The target already exists or is not a regular file.");
	// Belt and braces for environments whose fileInfo follows links: the
	// canonical target must be the file just inspected (basename case may
	// differ on case-insensitive filesystems).
	const resolvedTarget = await env.canonicalPath(target, ctx);
	if (!resolvedTarget.ok) throw invalid("args", resolvedTarget.error.message);
	const resolvedParts = splitPath(resolvedTarget.value, windows);
	if (
		comparable(resolvedParts.parent, windows) !== comparable(resolvedParent.value, windows) ||
		resolvedParts.basename.toLowerCase() !== basename.toLowerCase()
	)
		throw invalid("args", "The target is a symbolic link, not a regular file; refusing to write through it.");
	return target;
}

export function fileText(bytes: Uint8Array): string {
	try {
		return decodeBytes(bytes);
	} catch {
		throw invalid("args", "Diagram is not valid UTF-8.");
	}
}

/** Tie the revision to both the bytes and their resolved target. */
export function fileRevision(path: string, data: Uint8Array): string {
	return createHash("sha256").update(path).update("\0").update(data).digest("hex");
}
