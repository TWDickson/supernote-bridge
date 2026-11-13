import type { Frontmatter } from "../sync/store";

/* Frontmatter for the headless runner, which has no Obsidian YAML parser.
   It reads top-level scalar keys only (all the sync engine looks at) and keeps
   values as strings, so 64-bit file ids written bare stay exact. An edit
   rewrites only the lines of keys that changed; everything else in the
   frontmatter keeps its bytes. */

const OPEN = /^---\r?\n/;
const KEY_LINE = /^([^\s#:][^:]*?):(?:[ \t]+(.*))?$/;

interface Parsed {
	/** Lines between the fences, or null when the note has no frontmatter. */
	lines: string[] | null;
	body: string;
}

function split(content: string): Parsed {
	if (!OPEN.test(content)) return { lines: null, body: content };
	const rest = content.replace(OPEN, "");
	const close = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
	if (!close) return { lines: null, body: content };
	const inner = rest.slice(0, close.index).replace(/\r?\n$/, "");
	return { lines: inner === "" ? [] : inner.split(/\r?\n/), body: rest.slice(close.index + close[0].length) };
}

function scalar(raw: string | undefined): unknown {
	const value = (raw ?? "").trim();
	if (value === "") return null;
	if (value.startsWith('"')) {
		try {
			return JSON.parse(value) as unknown;
		} catch (_err) {
			return value;
		}
	}
	if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'");
	return value.replace(/\s+#.*$/, "");
}

export function readFrontmatter(content: string): Frontmatter {
	const { lines } = split(content);
	const fm: Frontmatter = {};
	for (const line of lines ?? []) {
		const kv = KEY_LINE.exec(line);
		if (kv?.[1]) fm[kv[1].trim()] = scalar(kv[2]);
	}
	return fm;
}

function render(key: string, value: unknown): string {
	return `${key}: ${JSON.stringify(value)}`;
}

/** Applies `fn` to the frontmatter and writes back only what it changed. */
export function editFrontmatter(content: string, fn: (fm: Frontmatter) => void): string {
	const before = readFrontmatter(content);
	const after: Frontmatter = { ...before };
	fn(after);

	const { lines, body } = split(content);
	const out: string[] = [];
	let skipping = false;
	for (const line of lines ?? []) {
		const kv = KEY_LINE.exec(line);
		if (kv?.[1]) {
			const key = kv[1].trim();
			skipping = !(key in after);
			if (skipping) continue;
			out.push(after[key] === before[key] ? line : render(key, after[key]));
			continue;
		}
		/* Indented and list lines belong to the key above them. */
		if (!skipping) out.push(line);
	}
	for (const key of Object.keys(after)) if (!(key in before)) out.push(render(key, after[key]));

	if (lines === null && out.length === 0) return content;
	return `---\n${out.join("\n")}${out.length ? "\n" : ""}---\n${body}`;
}
