import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { cleanPath } from "../sync/paths";
import type { Frontmatter, NoteStore } from "../sync/store";
import { editFrontmatter, readFrontmatter } from "./frontmatter";

/**
 * The sync engine's note store for a vault folder on disk, for the headless
 * runner. Hidden files and folders (`.obsidian`, `.trash`) are skipped, as
 * Obsidian does. Writes go through a hidden temp file and a rename, so Obsidian
 * Sync and other readers never see half a note.
 */
export class FsNoteStore implements NoteStore {
	/** Written by this run, so a dry run can report them without touching disk. */
	readonly written: string[] = [];

	private readonly root: string;

	constructor(
		root: string,
		private readonly dryRun = false,
	) {
		this.root = path.resolve(root);
	}

	notes(): Array<{ path: string; frontmatter: Frontmatter }> {
		const found: Array<{ path: string; frontmatter: Frontmatter }> = [];
		const walk = (dir: string, prefix: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.name.startsWith(".")) continue;
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
				else if (entry.isFile() && entry.name.endsWith(".md")) {
					found.push({ path: rel.normalize("NFC"), frontmatter: readFrontmatter(this.read(rel)) });
				}
			}
		};
		walk(this.root, "");
		return found;
	}

	frontmatter(notePath: string): Frontmatter {
		return this.exists(notePath) ? readFrontmatter(this.read(notePath)) : {};
	}

	exists(notePath: string): boolean {
		return existsSync(this.abs(notePath));
	}

	async ensureFolder(folder: string): Promise<void> {
		if (cleanPath(folder) === "" || this.dryRun) return;
		mkdirSync(this.abs(folder), { recursive: true });
	}

	async create(notePath: string, content: string): Promise<void> {
		if (this.exists(notePath)) throw new Error(`${notePath} already exists`);
		this.write(notePath, content);
	}

	async process(notePath: string, fn: (content: string) => string): Promise<void> {
		const before = this.read(notePath);
		const after = fn(before);
		if (after !== before) this.write(notePath, after);
	}

	async processFrontMatter(notePath: string, fn: (frontmatter: Frontmatter) => void): Promise<void> {
		await this.process(notePath, (content) => editFrontmatter(content, fn));
	}

	private abs(notePath: string): string {
		const rel = cleanPath(notePath).normalize("NFC");
		const full = path.resolve(this.root, rel);
		if (full !== this.root && !full.startsWith(this.root + path.sep)) throw new Error(`${notePath} is outside the vault`);
		return full;
	}

	private read(notePath: string): string {
		return readFileSync(this.abs(notePath), "utf8");
	}

	private write(notePath: string, content: string): void {
		this.written.push(notePath);
		if (this.dryRun) return;
		const full = this.abs(notePath);
		const temp = path.join(path.dirname(full), `.${path.basename(full)}.snb-tmp`);
		writeFileSync(temp, content, "utf8");
		renameSync(temp, full);
	}
}
