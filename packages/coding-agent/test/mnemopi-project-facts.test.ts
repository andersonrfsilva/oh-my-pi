import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectFactDocument, readVerifiedProjectFacts } from "../src/mnemopi/project-facts";

const dirs: string[] = [];
function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "project-facts-"));
	dirs.push(root);
	git(root, "init", "-q");
	mkdirSync(join(root, "docs", "adr"), { recursive: true });
	return root;
}
function git(root: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
		cwd: root,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
function commit(root: string) {
	git(root, "add", ".");
	git(root, "commit", "-qm", "docs");
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("verified project facts", () => {
	it("extracts only safe standalone bullets in confirmed sections of committed files", () => {
		const root = repo();
		writeFileSync(
			join(root, "docs/decisions.md"),
			`## Propostas
- Ideia ainda não aprovada.
## Decisões confirmadas
- Usamos SQLite para persistência local.
- password: abcd
- KEY=abcdef
- Bearer abcdef
- A credencial é ghp_abcdefghijklmnopqrstuvwxyz0123.
- O valor é aB3dEfGh1JkLmN0pQrStUvWx.
- Veja https://example.org/outro.
- Consulte ../outro/projeto.
\`\`\`txt
- Saída que não é uma decisão.
## Invariantes
- Outra saída que não é uma decisão.
\`\`\`
## Invariantes
- Dados locais não são publicados.
- A unidade ativa é \`habblaud.service\`.
<!--
- Uma nota comentada não é uma decisão confirmada.
-->
### Detalhes
- Isto não é um fato independente.
`,
		);
		writeFileSync(
			join(root, "docs/adr/001-storage.md"),
			"# Storage\n\n**Status:** Accepted\n\n## Decision\n- Armazenamos dados apenas localmente.\n",
		);
		writeFileSync(
			join(root, "docs/adr/002-proposed.md"),
			"Status: Proposed\n\n## Decision\n- Escolhemos outra implementação.\n",
		);
		commit(root);
		expect(readVerifiedProjectFacts(root, "docs/decisions.md")).toEqual([
			"Usamos SQLite para persistência local.",
			"Dados locais não são publicados.",
			"A unidade ativa é habblaud.service.",
		]);
		expect(readVerifiedProjectFacts(root, "docs/adr/001-storage.md")).toEqual([
			"Armazenamos dados apenas localmente.",
		]);
		expect(readVerifiedProjectFacts(root, "docs/adr/002-proposed.md")).toEqual([]);
		writeFileSync(join(root, "docs/decisions.md"), "## Invariantes\n- Alteração ainda não confirmada.\n");
		expect(readVerifiedProjectFacts(root, "docs/decisions.md")).toEqual([]);
	});

	it("rejects fake paths, symlinks, and an enclosing git repository", () => {
		const root = repo();
		const file = join(root, "docs/decisions.md");
		writeFileSync(file, "## Invariantes\n- Os dados permanecem locais.\n");
		commit(root);
		expect(projectFactDocument(root, file, file)).toBe("docs/decisions.md");
		expect(projectFactDocument(root, file, join(root, "other"))).toBeUndefined();
		expect(projectFactDocument(root, `${root}/docs/../docs/decisions.md`, file)).toBeUndefined();
		expect(readVerifiedProjectFacts(root, "docs/../docs/decisions.md")).toEqual([]);
		expect(readVerifiedProjectFacts(join(root, "docs"), "docs/decisions.md")).toEqual([]);
		const outside = mkdtempSync(join(tmpdir(), "project-facts-outside-"));
		dirs.push(outside);
		writeFileSync(join(outside, "decisions.md"), "## Invariantes\n- Os dados permanecem locais.\n");
		rmSync(file);
		symlinkSync(join(outside, "decisions.md"), file);
		expect(readVerifiedProjectFacts(root, "docs/decisions.md")).toEqual([]);
		rmSync(join(root, "docs"), { recursive: true });
		symlinkSync(outside, join(root, "docs"));
		expect(readVerifiedProjectFacts(root, "docs/decisions.md")).toEqual([]);
	});
});
