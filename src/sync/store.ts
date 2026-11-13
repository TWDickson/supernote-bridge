/* Where the sync engine reads and writes notes. The plugin backs it with the
   Obsidian vault API; the headless runner with the vault folder on disk. Paths
   are vault-relative with `/` separators; each store normalises them its own
   way before touching a file. */

export type Frontmatter = Record<string, unknown>;

export interface NoteStore {
	/** Every Markdown note in the vault, with its parsed frontmatter. */
	notes(): Array<{ path: string; frontmatter: Frontmatter }>;
	frontmatter(path: string): Frontmatter;
	exists(path: string): boolean;
	/** Creates the folder and any missing parents. "" is the vault root. */
	ensureFolder(path: string): Promise<void>;
	/** Creates a note; fails if the path is taken. */
	create(path: string, content: string): Promise<void>;
	/** Rewrites a note's whole text atomically with respect to other edits. */
	process(path: string, fn: (content: string) => string): Promise<void>;
	/** Changes frontmatter keys, leaving the body and other keys alone. */
	processFrontMatter(path: string, fn: (frontmatter: Frontmatter) => void): Promise<void>;
}
