import { expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiScopedDbPaths } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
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
		seed.getMnemopiSessionState()!.rememberHumanFact("The deploy host is project-a-canary.");
		const aDb = getMnemopiScopedDbPaths(seed.getMnemopiSessionState()!.config)[0]!;
		await seed.newSession();
		expect(seed.getMnemopiSessionState()!.sessionId).toBe(seed.sessionId);
		await seed.dispose();
		const seedB = await start(b);
		seedB.getMnemopiSessionState()!.rememberHumanFact("The deploy host is project-b-canary.");
		const bDb = getMnemopiScopedDbPaths(seedB.getMnemopiSessionState()!.config)[0]!;
		await seedB.dispose();
		const legacySettings = Settings.isolated({
			"memory.backend": "mnemopi", "mnemopi.scoping": "global", "mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none", "mnemopi.autoRetain": false, "compaction.enabled": false,
		});
		const legacy = await start(root, legacySettings);
		await legacy.applyMemoryBackend();
		const legacyState = legacy.getMnemopiSessionState()!;
		legacyState.rememberScoped("The deploy host is legacy-canary.");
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
