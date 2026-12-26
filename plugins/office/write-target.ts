import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

type WriteEnv = Pick<ExecutionEnv, "canonicalPath" | "createDir" | "cwd" | "fileInfo" | "joinPath">;

function splitPath(fullPath: string, windows: boolean): { parent: string; basename: string } {
	const idx = windows ? Math.max(fullPath.lastIndexOf("/"), fullPath.lastIndexOf("\\")) : fullPath.lastIndexOf("/");
	const basename = idx >= 0 ? fullPath.slice(idx + 1) : fullPath;
	if (!basename || basename === "." || basename === "..")
		throw invalid("args", `rcarmo.office: invalid output path "${fullPath}".`);
	if (idx < 0) return { parent: ".", basename };
	let parent = fullPath.slice(0, idx);
	if (parent === "") parent = fullPath[idx]!;
	// "C:file" is drive-relative on Windows; the parent of "C:\file" is the root.
	if (/^[A-Za-z]:$/.test(parent)) parent += fullPath[idx];
	return { parent, basename };
}

function parentOf(path: string, windows: boolean): string | undefined {
	const idx = windows ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");
	if (idx <= 0) return undefined;
	const parent = path.slice(0, idx);
	return /^[A-Za-z]:$/.test(parent) ? parent + path[idx] : parent;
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
 * Resolve where a write may actually land, refusing to follow symlinks the
 * caller did not name: a final-component symlink is always refused, and when
 * the target is lexically inside the working folder its canonical parent must
 * stay inside the canonical working folder (a planted directory link must not
 * redirect the write outside). Explicit paths elsewhere are canonicalised and
 * written where they point. Returns the canonical target to write to.
 *
 * The environment has no no-follow write, so a concurrent swap of the final
 * component between this check and the write cannot be excluded; pinning the
 * canonical parent narrows the race to that last component.
 */
export async function resolveOfficeWriteTarget(
	env: WriteEnv,
	fullPath: string,
	overwrite: boolean | undefined,
	ctx: Context,
): Promise<string> {
	const windows = /^[A-Za-z]:[\\/]/.test(env.cwd) || env.cwd.startsWith("\\\\");
	const { parent, basename } = splitPath(fullPath, windows);
	const underCwd = Boolean(env.cwd) && isWithin(fullPath, env.cwd, windows);
	let canonicalCwd: string | undefined;
	if (underCwd) {
		const resolved = await env.canonicalPath(env.cwd, ctx);
		if (!resolved.ok)
			throw invalid("args", `rcarmo.office: cannot resolve the working folder: ${resolved.error.message}`);
		canonicalCwd = resolved.value;
	}
	const refuseEscape = (canonicalParent: string) => {
		if (canonicalCwd !== undefined && !isWithin(canonicalParent, canonicalCwd, windows))
			throw invalid("args", "rcarmo.office: output path escapes the working folder through a symbolic link.");
	};

	// Check the nearest existing ancestor before creating anything, so mkdir
	// itself never follows a planted link out of the working folder.
	let ancestor: string | undefined = parent;
	while (ancestor !== undefined) {
		const info = await env.fileInfo(ancestor, ctx);
		if (info.ok) {
			const resolved = await env.canonicalPath(ancestor, ctx);
			if (!resolved.ok)
				throw invalid("args", `rcarmo.office: cannot resolve output folder: ${resolved.error.message}`);
			if (canonicalCwd !== undefined && isWithin(ancestor, env.cwd, windows)) refuseEscape(resolved.value);
			const resolvedInfo = await env.fileInfo(resolved.value, ctx);
			if (!resolvedInfo.ok || resolvedInfo.value.kind !== "directory")
				throw invalid("args", "rcarmo.office: output folder is not a directory.");
			break;
		}
		if (info.error.code !== "not_found")
			throw invalid("args", `rcarmo.office: cannot inspect output folder: ${info.error.message}`);
		ancestor = parentOf(ancestor, windows);
	}
	const made = await env.createDir(parent, { recursive: true }, ctx);
	if (!made.ok) throw invalid("args", `rcarmo.office: cannot create output folder: ${made.error.message}`);

	const resolvedParent = await env.canonicalPath(parent, ctx);
	if (!resolvedParent.ok)
		throw invalid("args", `rcarmo.office: cannot resolve output folder: ${resolvedParent.error.message}`);
	refuseEscape(resolvedParent.value);
	const parentInfo = await env.fileInfo(resolvedParent.value, ctx);
	if (!parentInfo.ok || parentInfo.value.kind !== "directory")
		throw invalid("args", "rcarmo.office: output folder is not a directory.");

	const joined = await env.joinPath([resolvedParent.value, basename], ctx);
	if (!joined.ok) throw invalid("args", `rcarmo.office: invalid output path "${fullPath}": ${joined.error.message}`);
	const target = joined.value;

	const info = await env.fileInfo(target, ctx);
	if (!info.ok) {
		if (info.error.code === "not_found") return target;
		throw invalid("args", `rcarmo.office: cannot inspect target: ${info.error.message}`);
	}
	if (info.value.kind === "symlink")
		throw invalid(
			"args",
			"rcarmo.office: target is a symbolic link, not a regular file; refusing to write through it.",
		);
	if (info.value.kind !== "file") throw invalid("args", "rcarmo.office: target is not a regular file.");
	if (!overwrite) throw invalid("args", "rcarmo.office: target already exists. Pass overwrite: true to replace it.");
	// Belt and braces for environments whose fileInfo follows links: the
	// canonical target must be the file we just inspected (basename case may
	// differ on case-insensitive filesystems).
	const resolvedTarget = await env.canonicalPath(target, ctx);
	if (!resolvedTarget.ok)
		throw invalid("args", `rcarmo.office: cannot resolve target: ${resolvedTarget.error.message}`);
	const resolvedParts = splitPath(resolvedTarget.value, windows);
	if (
		comparable(resolvedParts.parent, windows) !== comparable(resolvedParent.value, windows) ||
		resolvedParts.basename.toLowerCase() !== basename.toLowerCase()
	)
		throw invalid(
			"args",
			"rcarmo.office: target is a symbolic link, not a regular file; refusing to write through it.",
		);
	return target;
}
