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
		let repository = vcs.repo(directory);
		// A project's `dados/` carries its own `.git` only to keep `git clean` away (workspace rule): the project is the repo above.
		if (repository && path.basename(repository.primaryRoot()) === "dados") {
			repository = vcs.repo(path.dirname(repository.primaryRoot())) ?? repository;
		}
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
		cwd?: unknown;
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
	input?: unknown,
	cwd = process.cwd(),
): { file: string; verifiedRead: boolean; directory?: boolean }[] {
	const details = result.details;
	if (name === "bash") return result.isError ? [] : bashProjectPaths(input, details?.cwd, cwd);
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

/**
 * Agents work mostly through `bash`: the directory a command ran in (a leading `cd`) and the existing files it names
 * are evidence too. Paths are only candidates: the caller keeps files (and the run directory) that resolve to a project.
 */
function bashProjectPaths(input: unknown, ranIn: unknown, cwd: string): { file: string; verifiedRead: boolean; directory?: boolean }[] {
	const command = (input as { command?: unknown } | undefined)?.command;
	if (typeof command !== "string") return [];
	const home = process.env.HOME ?? "";
	const base = typeof ranIn === "string" && path.isAbsolute(ranIn) ? ranIn : cwd;
	const out: { file: string; verifiedRead: boolean; directory?: boolean }[] = [];
	if (base !== cwd) out.push({ file: base, verifiedRead: false, directory: true });
	const seen = new Set<string>();
	for (const raw of command.split(/[\s"'`()|;&<>]+/)) {
		if (seen.size >= 64) break;
		// Shell syntax the scanner cannot resolve: variables, globs, braces, options, assignments.
		if (!raw || /[$*?{}[\]=]/.test(raw) || raw.startsWith("-") || !/[/.]/.test(raw) || /^[A-Za-z][\w+.-]*:\/\//.test(raw)) continue;
		const file = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(base, raw);
		if (seen.has(file)) continue;
		seen.add(file);
		out.push({ file, verifiedRead: false });
	}
	return out;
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

/**
 * Display-only project of the session (`workProject`): where the agent works, `bash` included. Never authorizes
 * memory. Agents touch other projects in passing, so it follows the leader: a root needs two distinct units and
 * replaces the current one only by gathering strictly more.
 */
export class WorkProjectDetector {
	root: string | undefined;
	readonly #units = new Map<string, Set<string>>();

	constructor(root?: string) {
		this.root = root;
		// A restored project had at least the two units that made it.
		if (root) this.#units.set(root, new Set(["restored:1", "restored:2"]));
	}

	observe(unit: string, root: string): string | undefined {
		const units = this.#units.get(root) ?? new Set<string>();
		units.add(unit);
		this.#units.set(root, units);
		const current = this.root ? (this.#units.get(this.root)?.size ?? 0) : 1;
		if (root !== this.root && units.size >= 2 && units.size > current) this.root = root;
		return this.root;
	}
}
