import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ProjectBinding } from "../session/session-entries";

function within(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Resolve only existing paths; configured category symlinks cannot escape their category. */
export function resolveProjectRoot(
	candidate: string,
	roots: readonly string[] = [],
	excluded: readonly string[] = [],
): string | undefined {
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
		if (
			excluded.some(item =>
				path.isAbsolute(item)
					? within(path.resolve(item), absolute) || within(path.resolve(item), real)
					: absolute.split(path.sep).includes(item) || real.split(path.sep).includes(item),
			)
		)
			return undefined;
		const directory = fs.statSync(real).isDirectory() ? real : path.dirname(real);
		let repository = vcs.repo(directory);
		// A project's `dados/` carries its own `.git` only to keep `git clean` away (workspace rule): the project is the repo above.
		if (repository && path.basename(repository.primaryRoot()) === "dados") {
			repository = vcs.repo(path.dirname(repository.primaryRoot())) ?? repository;
		}
		if (repository) {
			let root = fs.realpathSync(repository.primaryRoot());
			if (
				path.basename(root) === "src" &&
				categories.some(category => path.dirname(path.dirname(root)) === category.real)
			)
				root = path.dirname(root);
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
export function projectRootsInPrompt(
	prompt: string,
	roots: readonly string[],
	excluded: readonly string[],
	cwd = process.cwd(),
): Set<string> {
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
function bashProjectPaths(
	input: unknown,
	ranIn: unknown,
	cwd: string,
): { file: string; verifiedRead: boolean; directory?: boolean }[] {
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
		if (
			!raw ||
			/[$*?{}[\]=]/.test(raw) ||
			raw.startsWith("-") ||
			!/[/.]/.test(raw) ||
			/^[A-Za-z][\w+.-]*:\/\//.test(raw)
		)
			continue;
		const file = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(base, raw);
		if (seen.has(file)) continue;
		seen.add(file);
		out.push({ file, verifiedRead: false });
	}
	return out;
}

/**
 * Evidence accumulator by plurality; callers persist each changed binding. Agents touch other projects in passing
 * (a catalogue lookup, a shared library), so a stray file must not end the session's binding:
 * - pending binds the first root with two distinct observed units that leads every other root;
 * - bound turns ambiguous (for good) only when another root gathers more units than the bound one.
 * A prompt path is one unit for its root, never enough to bind on its own.
 */
export class ProjectBindingDetector {
	binding: ProjectBinding;
	readonly #units = new Map<string, Set<string>>();

	constructor(binding: ProjectBinding = { state: "pending" }) {
		this.binding = binding;
		// A restored binding had at least the two units that made it.
		if (binding.state === "bound") this.#units.set(binding.root, new Set(["restored:1", "restored:2"]));
	}

	hint(roots: Set<string>): ProjectBinding {
		for (const root of roots) this.#add(root, `hint:${root}`);
		return this.#decide();
	}

	observe(file: string, root: string): ProjectBinding {
		this.#add(root, file);
		return this.#decide();
	}

	#add(root: string, unit: string): void {
		if (this.binding.state === "ambiguous") return;
		const units = this.#units.get(root) ?? new Set<string>();
		units.add(unit);
		this.#units.set(root, units);
	}

	#decide(): ProjectBinding {
		if (this.binding.state === "ambiguous") return this.binding;
		const count = (root: string) => this.#units.get(root)?.size ?? 0;
		if (this.binding.state === "bound") {
			const bound = this.binding.root;
			if ([...this.#units.keys()].some(root => root !== bound && count(root) > count(bound))) {
				this.binding = { state: "ambiguous" };
			}
			return this.binding;
		}
		for (const [root, units] of this.#units) {
			const observed = [...units].filter(unit => !unit.startsWith("hint:")).length;
			if (observed >= 2 && [...this.#units.keys()].every(other => other === root || count(other) < units.size)) {
				return (this.binding = { state: "bound", root });
			}
		}
		return this.binding;
	}
}
