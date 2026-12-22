import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactMemorySecrets } from "../memory-backend/redact";

const MAX_BYTES = 64 * 1024;
const MAX_FACTS = 10;
const DOCUMENT = /^docs\/(?:decisions\.md|adr\/[A-Za-z0-9][A-Za-z0-9_-]*\.md)$/;

/** Cheap lexical gate; the caller must supply the observed real path. */
export function projectFactDocument(root: string, lexicalFile: string, realFile: string): string | undefined {
	if (!isAbsolute(root) || !isAbsolute(lexicalFile) || !isAbsolute(realFile) || resolve(root) !== root) return;
	if (resolve(lexicalFile) !== lexicalFile || lexicalFile !== realFile) return;
	const document = relative(root, realFile).split(sep).join("/");
	return DOCUMENT.test(document) ? document : undefined;
}

// Only standalone bullets in named confirmed sections count; ADRs also need an explicit accepted status.
export function readVerifiedProjectFacts(root: string, relativeDocument: string): string[] {
	if (!DOCUMENT.test(relativeDocument) || !isAbsolute(root) || resolve(root) !== root) return [];
	const file = join(root, relativeDocument);
	let fd: number | undefined;
	try {
		if (realpathSync(root) !== root || realpathSync(file) !== file || !projectFactDocument(root, file, file))
			return [];
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_BYTES) return [];
		const env = {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			GIT_NO_LAZY_FETCH: "1",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
		};
		const git = (...args: string[]) =>
			Bun.spawnSync(["git", ...args], { cwd: root, env, stderr: "ignore", timeout: 1000 });
		const top = git("rev-parse", "--show-toplevel");
		if (top.exitCode !== 0 || realpathSync(top.stdout.toString().trim()) !== root) return [];
		const tree = git("ls-tree", "HEAD^{commit}", "--", relativeDocument);
		const object = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\r\n]+)\n$/.exec(tree.stdout.toString());
		if (tree.exitCode !== 0 || object?.[2] !== relativeDocument) return [];
		const size = git("cat-file", "-s", object[1]!);
		if (
			size.exitCode !== 0 ||
			!/^\d+\n$/.test(size.stdout.toString()) ||
			Number(size.stdout.toString()) !== stat.size
		)
			return [];
		const blob = git("cat-file", "blob", object[1]!);
		if (blob.exitCode !== 0 || blob.stdout.length !== stat.size) return [];
		const data = Buffer.alloc(stat.size + 1);
		const length = readSync(fd, data, 0, data.length, 0);
		if (length !== stat.size || !data.subarray(0, length).equals(blob.stdout) || realpathSync(file) !== file)
			return [];
		const text = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
		const lines: string[] = [];
		let fence = "";
		let comment = false;
		for (const line of text.split(/\r?\n/)) {
			if (!fence && (comment || line.includes("<!--"))) {
				comment = !line.includes("-->");
				continue;
			}
			const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
			if (marker) {
				if (!fence) fence = marker[1]!;
				else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = "";
				continue;
			}
			if (!fence) lines.push(line);
		}
		const adr = relativeDocument.startsWith("docs/adr/");
		if (
			adr &&
			!lines.some(
				(line, i) =>
					/^\s*(?:\*\*)?status:?(?:\*\*)?\s*:?\s+(?:\*\*)?(?:accepted|aceito|aceita)(?:\*\*)?\s*$/i.test(line) ||
					(/^##\s+status\s*$/i.test(line) && /^\s*(?:accepted|aceito|aceita)\s*$/i.test(lines[i + 1] ?? "")),
			)
		)
			return [];
		const headings = adr
			? /^(?:Decision|Decisão)$/i
			: /^(?:Decisões confirmadas|Invariantes|Preferências|Soluções verificadas)$/i;
		const facts: string[] = [];
		let selected = false;
		for (const line of lines) {
			const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
			if (heading) {
				selected = heading[1] === "##" && headings.test(heading[2]!);
				continue;
			}
			if (!selected) continue;
			const match = line.match(/^[-*] ([^\s].*?)\s*$/);
			if (!match) continue;
			const fact = match[1]!.replace(/`([a-zA-Z0-9][a-zA-Z0-9_.-]{0,39})`/g, "$1");
			if (
				fact.length < 10 ||
				fact.length > 240 ||
				/[`<>\\/]|https?:|\b(?:password|senha|secret|segredo|token|key|chave|bearer|credential|credencial)\b|\b[A-Z_][A-Z0-9_]*\s*=|^(?:error|warn|info|debug|trace|exception|fatal)\s*:/i.test(
					fact,
				)
			)
				continue;
			if (
				/\b[A-Za-z0-9_-]{24,}\b/.test(fact) ||
				/\b(?=[A-Za-z0-9_-]{20,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/.test(fact)
			)
				continue;
			if (redactMemorySecrets(fact) !== fact) continue;
			facts.push(fact);
			if (facts.length === MAX_FACTS) break;
		}
		return facts;
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
