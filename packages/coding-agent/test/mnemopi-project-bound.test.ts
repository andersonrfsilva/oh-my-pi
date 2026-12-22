import { describe, expect, it } from "bun:test";
import { rejects } from "node:assert/strict";
import { existsSync } from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { accessExplicitGeneralMemory } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { getMnemopiScopedDbPaths, MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { TempDir } from "@oh-my-pi/pi-utils";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

describe("project-bound memory", () => {
	it("opens a separate general database only on explicit human access", async () => {
		await using tmp = await TempDir.create("@general-bound-");
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "project-bound",
			"mnemopi.dbPath": tmp.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
		});
		const session = { sessionId: "test", settings } as never;
		const project = loadMnemopiConfig(settings, tmp.path(), "/projects/a");
		await accessExplicitGeneralMemory(session, tmp.path(), "retain", "general aardvark canary");
		expect(await accessExplicitGeneralMemory(session, tmp.path(), "recall", "aardvark")).toContain(
			"general aardvark canary",
		);
		expect(existsSync(getMnemopiScopedDbPaths(project)[0])).toBe(false);
		expect(existsSync(tmp.join("mnemopi.db"))).toBe(false);
	});

	it("isolates project facts and revokes pending and subsequent reads", async () => {
		await using tmp = await TempDir.create("@project-bound-");
		const settings = Settings.isolated({
			"mnemopi.scoping": "project-bound",
			"mnemopi.dbPath": tmp.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.autoRetain": true,
		});
		expect(() => loadMnemopiConfig(settings, tmp.path())).toThrow();
		const a = loadMnemopiConfig(settings, tmp.path(), "/projects/a");
		const b = loadMnemopiConfig(settings, tmp.path(), "/projects/b");
		expect(a.autoRetain).toBe(false);
		expect(a.recallBanks).toEqual([a.bank]);
		expect(a.bank).not.toBe(b.bank);
		expect(existsSync(getMnemopiScopedDbPaths(a)[0])).toBe(false);
		let binding: { state: "bound"; root: string } | { state: "ambiguous" } = { state: "bound", root: "/projects/a" };
		const session = { settings, sessionManager: { getProjectBinding: () => binding } } as never;
		const state = new MnemopiSessionState({ sessionId: "test", config: a, session });
		try {
			const id = await state.rememberHumanFact("project alpha canary");
			expect((await state.getScopedMemory(id))?.row.content).toBe("project alpha canary");
			await expect(state.rememberScoped("tool canary")).rejects.toThrow();
			const pending = state.recallResultsScoped("alpha");
			binding = { state: "ambiguous" };
			state.invalidateProjectBinding();
			await rejects(pending, /no longer authorized/);
			await expect(state.getScopedMemory(id)).rejects.toThrow();
			expect(existsSync(getMnemopiScopedDbPaths(b)[0])).toBe(false);
		} finally {
			await state.dispose({ consolidate: false });
		}
	});
});
