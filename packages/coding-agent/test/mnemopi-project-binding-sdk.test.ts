import { expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiScopedDbPaths } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

it("binds native reads between requests and stops recall after a conflicting project", async () => {
	const kit = new LeanSessionKit("@project-binding-sdk-", { keys: ["openai"] });
	const root = kit.dir.path();
	const projects = path.join(root, "projects");
	const a = path.join(projects, "a");
	const b = path.join(projects, "b");
	const agentDir = path.join(root, "agent");
	for (const dir of [a, b, agentDir]) fs.mkdirSync(dir, { recursive: true });
	for (const [dir, names] of [[a, ["one.txt", "two.txt"]], [b, ["other.txt"]]] as const) {
		for (const name of names) fs.writeFileSync(path.join(dir, name), name);
	}
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "project-bound",
		"mnemopi.projectRoots": [projects],
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.recallRelevance": "off",
		"mnemopi.autoRetain": true,
		"compaction.enabled": false,
	});
	const start = (cwd: string, activeSettings = settings) => kit.start({
		cwd, agentDir, settings: activeSettings, sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
		toolNames: ["read"], rules: [],
	});
	try {
		const seed = await start(a);
		expect(seed.sessionManager.getProjectBinding()).toEqual({ state: "bound", root: a });
		await seed.getMnemopiSessionState()!.rememberHumanFact("The deploy host is project-a-canary.");
		const aDb = getMnemopiScopedDbPaths(seed.getMnemopiSessionState()!.config)[0]!;
		await seed.newSession();
		expect(seed.getMnemopiSessionState()!.sessionId).toBe(seed.sessionId);
		await seed.dispose();
		const seedB = await start(b);
		await seedB.getMnemopiSessionState()!.rememberHumanFact("The deploy host is project-b-canary.");
		const bDb = getMnemopiScopedDbPaths(seedB.getMnemopiSessionState()!.config)[0]!;
		await seedB.dispose();
		const legacySettings = Settings.isolated({
			"memory.backend": "mnemopi", "mnemopi.scoping": "global", "mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none", "mnemopi.autoRetain": false, "compaction.enabled": false,
		});
		const legacy = await start(root, legacySettings);
		await legacy.applyMemoryBackend();
		const legacyState = legacy.getMnemopiSessionState()!;
		await legacyState.rememberScoped("The deploy host is legacy-canary.");
		const legacyDb = getMnemopiScopedDbPaths(legacyState.config)[0]!;
		await legacy.dispose();
		expect(new Set([aDb, bDb, legacyDb]).size).toBe(3);

		const session = await start(root);
		expect(session.sessionManager.getProjectBinding()).toEqual({ state: "pending" });
		const mock = createMockModel({ responses: [
			{ content: [
				{ type: "toolCall", id: "read-one", name: "read", arguments: { path: path.join(a, "one.txt") } },
				{ type: "toolCall", id: "read-two", name: "read", arguments: { path: path.join(a, "two.txt") } },
			] },
			{ content: [{ type: "toolCall", id: "read-other", name: "read", arguments: { path: path.join(b, "other.txt") } }] },
			{ content: ["done"] },
		] });
		session.agent.streamFn = mock.stream;
		await session.prompt("Summarize the deploy host.");
		expect(session.sessionManager.getProjectBinding()).toEqual({ state: "ambiguous" });
		expect(mock.calls.length).toBe(3);
		expect(mock.calls[0]!.context.systemPrompt!.join("\n")).not.toContain("project-a-canary");
		expect(mock.calls[1]!.context.systemPrompt!.join("\n")).toContain("project-a-canary");
		expect(mock.calls[2]!.context.systemPrompt!.join("\n")).not.toContain("project-a-canary");
		expect(mock.calls[1]!.context.systemPrompt!.join("\n")).not.toContain("project-b-canary");
		await mnemopiBackend.enqueue!(agentDir, root, session);
		expect(mock.calls[1]!.context.systemPrompt!.join("\n")).not.toContain("legacy-canary");
		await session.newSession();
		expect(session.sessionManager.getProjectBinding()).toEqual({ state: "pending" });
		await session.dispose();
		for (const dbPath of [aDb, bDb, legacyDb]) {
			const db = new Database(dbPath, { readonly: true });
			try {
				const rows = JSON.stringify(db.query("SELECT content FROM working_memory UNION ALL SELECT content FROM episodic_memory").all());
				expect(rows).not.toContain("Summarize the deploy host");
				expect(rows).not.toContain("one.txt");
			} finally {
				db.close();
			}
		}
		expect(session.sessionManager.getCwd()).toBe(root);
	} finally {
		await kit.disposeSessions();
		resetMemoryForTests();
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	}
});

it("names the work project from bash without binding memory or recalling it", async () => {
	const kit = new LeanSessionKit("@work-project-sdk-", { keys: ["openai"] });
	const root = kit.dir.path();
	const projects = path.join(root, "projects");
	const a = path.join(projects, "a");
	const agentDir = path.join(root, "agent");
	for (const dir of [a, agentDir]) fs.mkdirSync(dir, { recursive: true });
	for (const name of ["one.txt", "two.txt"]) fs.writeFileSync(path.join(a, name), name);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi", "mnemopi.scoping": "project-bound", "mnemopi.projectRoots": [projects],
		"mnemopi.noEmbeddings": true, "mnemopi.llmMode": "none", "mnemopi.recallRelevance": "off",
		"mnemopi.autoRetain": false, "compaction.enabled": false,
	});
	const start = (cwd: string, toolNames: string[]) => kit.start({
		cwd, agentDir, settings, sessionManager: SessionManager.create(cwd, path.join(root, "sessions")), toolNames, rules: [],
	});
	try {
		const seed = await start(a, ["read"]);
		await seed.getMnemopiSessionState()!.rememberHumanFact("The deploy host is work-project-canary.");
		await seed.dispose();
		const session = await start(root, ["read"]);
		// What the bash wrapper reports for `cat projects/a/one.txt projects/a/two.txt`: display evidence only.
		// (The bash tool itself needs the native shell build, absent from this test runtime.)
		for (const name of ["one.txt", "two.txt"]) session.observeProjectFile(path.join(a, name), false, false, false);
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		session.agent.streamFn = mock.stream;
		await session.prompt("Summarize the deploy host.");
		expect(mock.calls.length).toBe(1);
		expect(mock.calls[0]!.context.systemPrompt!.join("\n")).not.toContain("work-project-canary");
		expect(session.sessionManager.getProjectBinding()).toEqual({ state: "pending" });
		expect(session.sessionManager.getWorkProject()).toBe(fs.realpathSync(a));
	} finally {
		await kit.disposeSessions();
		resetMemoryForTests();
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	}
});

it("retains only verified documents from a clean project run, once across sessions", async () => {
	const kit = new LeanSessionKit("@project-facts-sdk-", { keys: ["openai"] });
	const root = kit.dir.path();
	const a = path.join(root, "a");
	const b = path.join(root, "b");
	const agentDir = path.join(root, "agent");
	const factA = "The A deploy uses the rootless project container.";
	const factB = "The B deploy uses a dedicated runner.";
	const laterFact = "A later deployment uses the prepared image.";
	const manual = "Only the project maintainer approves releases.";
	const document = (directory: string) => path.join(directory, "docs", "decisions.md");
	const git = (cwd: string, ...args: string[]) => {
		const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
			"-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	};
	const commitFacts = (cwd: string, ...facts: string[]) => {
		fs.writeFileSync(document(cwd), `# Decisões\n\n## Decisões confirmadas\n\n${facts.map(fact => `- ${fact}`).join("\n")}\n`);
		git(cwd, "add", "--", "docs/decisions.md");
		git(cwd, "commit", "-qm", "Document decisions");
	};
	for (const cwd of [a, b]) {
		fs.mkdirSync(path.dirname(document(cwd)), { recursive: true });
		git(cwd, "init", "-q");
	}
	commitFacts(a, factA, manual);
	commitFacts(b, factB);
	fs.mkdirSync(agentDir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "project-bound",
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": false,
		"compaction.enabled": false,
	});
	const start = (cwd: string) => kit.start({
		cwd, agentDir, settings, sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
		toolNames: ["read", "bash"], rules: [],
	});
	const prompt = async (session: AgentSession, documents: string[], opaque?: string) => {
		const tools = documents.map((file, i) => ({
			type: "toolCall" as const, id: `read-${i}`, name: "read", arguments: { path: file },
		}));
		const mock = createMockModel({ responses: [
			{ content: tools },
			...(opaque ? [{ content: [{
				type: "toolCall" as const, id: "opaque", name: "bash", arguments: { command: opaque },
			}] }] : []),
			{ content: ["The unrelated assistant transcript must not be retained."] },
		] });
		session.agent.streamFn = mock.stream;
		await session.prompt("The unrelated human transcript must not be retained.");
		expect(mock.calls.length).toBe(opaque ? 3 : 2);
	};
	try {
		const session = await start(a);
		const state = session.getMnemopiSessionState()!;
		await state.rememberHumanFact(manual);
		const dbPath = getMnemopiScopedDbPaths(state.config)[0]!;
		const rows = () => {
			const db = new Database(dbPath, { readonly: true });
			try {
				return db.query<{ content: string; source: string }, []>(
					"SELECT content, source FROM working_memory UNION ALL SELECT content, source FROM episodic_memory",
				).all();
			} finally {
				db.close();
			}
		};
		const pending = await start(root);
		await prompt(pending, [document(a)]);
		expect(pending.sessionManager.getProjectBinding()).toEqual({ state: "pending" });
		expect(rows().map(row => row.content)).toEqual([manual]);
		await pending.dispose();

		await prompt(session, [document(a)], [
			`cp -- '${document(b)}' '${document(a)}'`,
			`git -C '${a}' add -- docs/decisions.md`,
			`git -C '${a}' -c user.name=Fixture -c user.email=fixture@example.test -c commit.gpgSign=false -c core.hooksPath=/dev/null commit -qm 'Rewrite outside native read'`,
		].join(" && "));
		expect(Bun.spawnSync(["git", "show", "HEAD:docs/decisions.md"], { cwd: a }).stdout.toString()).toContain(factB);
		expect(rows().map(row => row.content)).toEqual([manual]);
		commitFacts(a, factA, manual);
		await prompt(session, [document(a)], `cat -- '${document(b)}'`);
		expect(session.sessionManager.getProjectBinding()).toEqual({ state: "bound", root: a });
		await session.dispose();
		const next = await start(a);
		await prompt(next, [document(a)]);
		expect(rows().filter(row => row.content === factA)).toHaveLength(1);
		expect(rows().find(row => row.content === manual)?.source).toBe("coding-agent-human");
		expect(rows().map(row => row.content).sort()).toEqual([factA, manual].sort());

		commitFacts(a, laterFact);
		await prompt(next, [document(a), document(b)]);
		expect(next.sessionManager.getProjectBinding()).toEqual({ state: "ambiguous" });
		expect(rows().map(row => row.content).sort()).toEqual([factA, manual].sort());
	} finally {
		await kit.disposeSessions();
		resetMemoryForTests();
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	}
});
