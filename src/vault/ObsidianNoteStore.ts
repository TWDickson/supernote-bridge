import { type App, normalizePath, TFile } from "obsidian";
import type { Frontmatter, NoteStore } from "../sync/store";

/** The sync engine's note store, backed by the open vault. */
export class ObsidianNoteStore implements NoteStore {
	constructor(private readonly app: App) {}

	notes(): Array<{ path: string; frontmatter: Frontmatter }> {
		return this.app.vault.getMarkdownFiles().map((file) => ({
			path: file.path,
			frontmatter: this.app.metadataCache.getFileCache(file)?.frontmatter ?? {},
		}));
	}

	frontmatter(path: string): Frontmatter {
		const file = this.file(path);
		return (file && this.app.metadataCache.getFileCache(file)?.frontmatter) ?? {};
	}

	exists(path: string): boolean {
		return this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null;
	}

	async ensureFolder(path: string): Promise<void> {
		const folder = normalizePath(path || "/");
		if (folder !== "/" && !this.app.vault.getFolderByPath(folder)) await this.app.vault.createFolder(folder);
	}

	async create(path: string, content: string): Promise<void> {
		await this.app.vault.create(normalizePath(path), content);
	}

	async process(path: string, fn: (content: string) => string): Promise<void> {
		await this.app.vault.process(this.required(path), fn);
	}

	async processFrontMatter(path: string, fn: (frontmatter: Frontmatter) => void): Promise<void> {
		await this.app.fileManager.processFrontMatter(this.required(path), fn);
	}

	private file(path: string): TFile | null {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
		return file instanceof TFile ? file : null;
	}

	private required(path: string): TFile {
		const file = this.file(path);
		if (!file) throw new Error(`${path} isn't in the vault any more.`);
		return file;
	}
}
