import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ProjectBindingDetector,
	projectFilesOfToolResult,
	projectRootsInPrompt,
	resolveProjectRoot,
} from "@oh-my-pi/pi-coding-agent/mnemopi/project-binding";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("project binding", () => {
	it("binds the leading root and stops only when another root overtakes it", () => {
		const detector = new ProjectBindingDetector();
		expect(detector.observe("/a/one", "/a")).toEqual({ state: "pending" });
		expect(detector.observe("/a/one", "/a")).toEqual({ state: "pending" });
		expect(detector.observe("/a/two", "/a")).toEqual({ state: "bound", root: "/a" });
		// A file of another project in passing keeps the binding.
		expect(detector.observe("/b/one", "/b")).toEqual({ state: "bound", root: "/a" });
		expect(detector.observe("/b/two", "/b")).toEqual({ state: "bound", root: "/a" });
		expect(detector.observe("/b/three", "/b")).toEqual({ state: "ambiguous" });
		expect(detector.observe("/a/three", "/a")).toEqual({ state: "ambiguous" });
	});

	it("binds only a strict leader and keeps a restored binding", () => {
		const tied = new ProjectBindingDetector();
		tied.observe("/a/one", "/a");
		tied.observe("/b/one", "/b");
		expect(tied.observe("/b/two", "/b")).toEqual({ state: "bound", root: "/b" });
		const restored = new ProjectBindingDetector({ state: "bound", root: "/a" });
		expect(restored.observe("/b/one", "/b")).toEqual({ state: "bound", root: "/a" });
	});

	it("takes evidence from bash commands and the directory they ran in", () => {
		const files = projectFilesOfToolResult(
			"bash",
			{ details: { cwd: "/w/p" } },
			{ command: "rg -n x src/a.ts '/abs/b.md' $D/c *.ts {a,b}/d --flag=e/f ~/g/h https://x.y/z" },
			"/w",
		);
		expect(files).toEqual([
			{ file: "/w/p", verifiedRead: false, directory: true },
			{ file: "/w/p/src/a.ts", verifiedRead: false },
			{ file: "/abs/b.md", verifiedRead: false },
			{ file: path.join(process.env.HOME ?? "", "g/h"), verifiedRead: false },
		]);
		expect(projectFilesOfToolResult("bash", { isError: true }, { command: "cat a/b" }, "/w")).toEqual([]);
	});

	it("uses the project repository for a file in its dados/ repository", () => {
		using temp = TempDir.createSync("@project-binding-marker-");
		const project = path.join(temp.path(), "project");
		const data = path.join(project, "dados");
		fs.mkdirSync(data, { recursive: true });
		for (const dir of [project, data]) expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				project,
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"--allow-empty",
				"-qm",
				"initial",
			]).exitCode,
		).toBe(0);
		fs.writeFileSync(path.join(data, "file"), "ok");
		expect(resolveProjectRoot(path.join(data, "file"))).toBe(fs.realpathSync(project));
	});

	it("counts edits and ignores internal URL reads", () => {
		const skill = {
			details: {
				resolvedPath: "/cat/skills/s/SKILL.md",
				meta: { source: { type: "internal", value: "skill://s" } },
			},
		};
		expect(projectFilesOfToolResult("read", skill)).toEqual([]);
		expect(projectFilesOfToolResult("read", { details: { resolvedPath: "/p/a" } })).toEqual([
			{ file: "/p/a", verifiedRead: true },
		]);
		expect(projectFilesOfToolResult("edit", { details: { path: "/p/a" } })).toEqual([
			{ file: "/p/a", verifiedRead: false },
		]);
		expect(
			projectFilesOfToolResult("edit", { details: { perFileResults: [{ path: "/p/a" }, { path: "/q/b" }] } }).map(
				f => f.file,
			),
		).toEqual(["/p/a", "/q/b"]);
		expect(projectFilesOfToolResult("edit", { isError: true, details: { path: "/p/a" } })).toEqual([]);
	});

	it("treats prompt paths as hints and ignores attachment notices", () => {
		using temp = TempDir.createSync("@project-binding-hint-");
		const project = path.join(temp.path(), "project");
		fs.mkdirSync(project);
		fs.writeFileSync(path.join(project, "file"), "ok");
		const file = path.join(project, "file");
		expect(projectRootsInPrompt(`Anexo enviado por ${file}`, [temp.path()], []).size).toBe(0);
		expect(projectRootsInPrompt("leia o anexo e project/file", [temp.path()], [], temp.path())).toEqual(
			new Set([project]),
		);
		const detector = new ProjectBindingDetector();
		detector.hint(projectRootsInPrompt(`Veja ${file}`, [temp.path()], []));
		// The hinted project leads by one unit: another root needs one more file to overtake it.
		expect(detector.observe("/other/one", "/other")).toEqual({ state: "pending" });
		expect(detector.observe("/other/two", "/other")).toEqual({ state: "bound", root: "/other" });
	});

	it("uses the innermost repository and the primary worktree", () => {
		using temp = TempDir.createSync("@project-binding-git-");
		const outer = path.join(temp.path(), "outer");
		const inner = path.join(outer, "inner");
		fs.mkdirSync(inner, { recursive: true });
		for (const dir of [outer, inner]) {
			expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
		}
		fs.writeFileSync(path.join(inner, "file"), "test");
		expect(resolveProjectRoot(path.join(inner, "file"))).toBe(inner);
		const linked = path.join(temp.path(), "linked");
		expect(
			Bun.spawnSync([
				"git",
				"-C",
				inner,
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"--allow-empty",
				"-qm",
				"initial",
			]).exitCode,
		).toBe(0);
		expect(Bun.spawnSync(["git", "-C", inner, "worktree", "add", "-qb", "linked-test", linked]).exitCode).toBe(0);
		expect(resolveProjectRoot(linked)).toBe(inner);
	});

	it("resolves category projects and rejects escaping links", () => {
		using temp = TempDir.createSync("@project-binding-");
		const category = path.join(temp.path(), "clients");
		const project = path.join(category, "group", "project");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(path.join(project, "file"), "ok");
		fs.symlinkSync(temp.path(), path.join(category, "escape"));
		expect(resolveProjectRoot(path.join(project, "file"), [category])).toBe(project);
		const categoryFile = path.join(category, "README.md");
		fs.writeFileSync(categoryFile, "metadata");
		expect(resolveProjectRoot(categoryFile, [category])).toBeUndefined();
		expect(resolveProjectRoot(path.join(project, "file"), [category], ["group"])).toBeUndefined();
		expect(resolveProjectRoot(path.join(category, "escape", "clients", "group", "project", "file"), [category])).toBe(
			project,
		);
		const outside = path.join(temp.path(), "outside");
		fs.writeFileSync(outside, "outside");
		expect(resolveProjectRoot(path.join(category, "escape", "outside"), [category])).toBeUndefined();
	});

	it("persists transitions to an existing header-only session", async () => {
		using temp = TempDir.createSync("@project-binding-header-");
		const session = SessionManager.create(temp.path(), temp.path());
		await session.ensureOnDisk();
		await session.setProjectBinding({ state: "pending" });
		await session.setProjectBinding({ state: "bound", root: temp.path() });
		const reopened = await SessionManager.open(session.getSessionFile()!, temp.path());
		expect(reopened.getProjectBinding()).toEqual({ state: "bound", root: temp.path() });
		expect(reopened.getHeader()?.projectBindingTransition?.revision).toBe(2);
	});

	it("does not carry a later binding into an earlier branch", async () => {
		using temp = TempDir.createSync("@project-binding-fork-");
		const session = SessionManager.create(temp.path(), temp.path());
		await session.setProjectBinding({ state: "pending" });
		const before = session.appendMessage({ role: "user", content: "before", timestamp: 1 });
		await session.setProjectBinding({ state: "bound", root: temp.path() });
		const branch = session.createBranchedSession(before)!;
		const reopened = await SessionManager.open(branch, temp.path());
		expect(reopened.getProjectBinding()).toEqual({ state: "pending" });
	});

	it("restores the binding in effect at the selected branch", async () => {
		using temp = TempDir.createSync("@project-binding-branch-");
		const session = SessionManager.create(temp.path(), temp.path());
		await session.setProjectBinding({ state: "pending" });
		await session.setProjectBinding({ state: "bound", root: temp.path() });
		const beforeConflict = session.appendMessage({ role: "user", content: "before conflict", timestamp: 1 });
		await session.setProjectBinding({ state: "ambiguous" });
		const branch = session.createBranchedSession(beforeConflict)!;
		const reopened = await SessionManager.open(branch, temp.path());
		expect(reopened.getProjectBinding()).toEqual({ state: "bound", root: temp.path() });
	});
});
