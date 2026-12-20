import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ProjectBinding } from "../session/session-entries";

function within(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Resolve only existing paths; configured category symlinks cannot escape their category. */
export function resolveProjectRoot(candidate: string, roots: readonly string[] = [], excluded: readonly string[] = []): string | undefined {
	try {
		const absolute = path.resolve(candidate);
		const real = fs.realpathSync(absolute);
		const categories = roots.flatMap(root => {
			try {
				return [{ lexical: path.resolve(root), real: fs.realpathSync(root) }];
			} catch {
				return [];
			}
		});
		for (const category of categories) {
			if (within(category.lexical, absolute) && !within(category.real, real)) return undefined;
		}
		if (excluded.some(item => path.isAbsolute(item)
			? within(path.resolve(item), absolute) || within(path.resolve(item), real)
			: absolute.split(path.sep).includes(item) || real.split(path.sep).includes(item))) return undefined;
		const directory = fs.statSync(real).isDirectory() ? real : path.dirname(real);
		const repository = vcs.repo(directory);
		if (repository) {
			let root = fs.realpathSync(repository.primaryRoot());
			if (path.basename(root) === "src" && categories.some(category => path.dirname(path.dirname(root)) === category.real)) root = path.dirname(root);
			return root;
		}
		for (const category of categories) {
			if (!within(category.real, real)) continue;
			const parts = path.relative(category.real, real).split(path.sep).filter(Boolean);
			if (!parts.length) return undefined;
			const first = path.join(category.real, parts[0]);
			if (!fs.statSync(first).isDirectory()) return undefined;
			if (!fs.readdirSync(first, { withFileTypes: true }).some(entry => entry.isFile())) {
				if (parts.length === 1) return undefined;
				const second = path.join(first, parts[1]);
				return fs.statSync(second).isDirectory() ? second : undefined;
			}
			return first;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** Existing absolute paths in human text are hints, not authorization to bind. */
export function projectRootsInPrompt(prompt: string, roots: readonly string[], excluded: readonly string[], cwd = process.cwd()): Set<string> {
	const found = new Set<string>();
	for (const line of prompt.split("\n")) {
		if (/^\s*(?:anexo enviado|attachment (?:sent|uploaded))\b/i.test(line)) continue;
		for (const match of line.matchAll(/(?:^|[\s`"'(])((?:\/|~\/|\.{1,2}\/|[\w.-]+\/)[^\s`"'<>),;]+)/g)) {
			const candidate = match[1].startsWith("~/")
				? path.join(process.env.HOME ?? "", match[1].slice(2))
				: path.resolve(cwd, match[1]);
			const root = resolveProjectRoot(candidate, roots, excluded);
			if (root) found.add(root);
		}
	}
	return found;
}

interface ObservedToolResult {
	isError?: boolean;
	details?: {
		resolvedPath?: unknown;
		path?: unknown;
		perFileResults?: readonly { path?: unknown }[];
		meta?: { source?: { type?: string; value?: unknown } };
	};
}

/**
 * Files a native read/write/edit result is evidence for. Internal URLs (skill://, omp://, local://…) are
 * harness resources, not the session's project: a skill file under a category would bind or split every session.
 */
export function projectFilesOfToolResult(
	name: string,
	result: ObservedToolResult,
): { file: string; verifiedRead: boolean }[] {
	const details = result.details;
	if (!details || details.meta?.source?.type === "internal") return [];
	if (name === "edit") {
		if (result.isError) return [];
		const paths = details.perFileResults?.map(entry => entry.path) ?? [details.path];
		return paths
			.filter((file): file is string => typeof file === "string" && path.isAbsolute(file))
			.map(file => ({ file, verifiedRead: false }));
	}
	const source = details.meta?.source;
	const file = details.resolvedPath ?? (source?.type === "path" ? source.value : undefined);
	return typeof file === "string" ? [{ file, verifiedRead: name === "read" && result.isError !== true }] : [];
}

/** Conservative evidence accumulator; callers persist each changed binding. */
export class ProjectBindingDetector {
	binding: ProjectBinding;
	readonly #files = new Set<string>();
	#candidate: string | undefined;
	#hint: string | undefined;

	constructor(binding: ProjectBinding = { state: "pending" }) {
		this.binding = binding;
	}

	hint(roots: Set<string>): ProjectBinding {
		if (this.binding.state === "ambiguous" || roots.size === 0) return this.binding;
		if (roots.size > 1) return (this.binding = { state: "ambiguous" });
		const root = roots.values().next().value!;
		const previous = this.binding.state === "bound" ? this.binding.root : this.#candidate ?? this.#hint;
		if (previous && previous !== root) return (this.binding = { state: "ambiguous" });
		this.#hint = root;
		return this.binding;
	}

	observe(file: string, root: string): ProjectBinding {
		if (this.binding.state === "ambiguous") return this.binding;
		const previous = this.binding.state === "bound" ? this.binding.root : this.#candidate ?? this.#hint;
		if (previous && previous !== root) return (this.binding = { state: "ambiguous" });
		if (this.binding.state === "bound") return this.binding;
		this.#candidate = root;
		this.#files.add(file);
		if (this.#files.size >= 2) this.binding = { state: "bound", root };
		return this.binding;
	}
}
