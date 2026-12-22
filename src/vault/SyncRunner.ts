import type { SupernoteClient } from "../api/client";
import type { ServerFile, TranscriptPage } from "../api/types";
import type { SupernoteBridgeSettings } from "../settings/settings";
import { mergeBlocks, type PageOutcome, type ServerPage } from "../sync/blocks";
import { cleanPath, notebookName, vaultFolderFor } from "../sync/paths";
import { isSelected, shouldWalkInto, type FolderSelection } from "../sync/selection";
import { reflowText } from "../sync/reflow";
import { FM, LEGACY_KEYS, renderNewNote } from "../sync/schema";
import type { NoteStore } from "../sync/store";

interface Notebook {
	file: ServerFile;
	/** Device path, e.g. `Note/Work/Plan.note`. */
	path: string;
}

/** A page in a report: its id and its 1-based page number in the notebook. */
export interface PageRef {
	pageId: string;
	page: number;
}

/** What a sync did to one note, kept only when there's something to say. */
export interface NoteReport {
	path: string;
	created: boolean;
	updatedPages: number;
	/** Edited in Obsidian; kept, and the server's text for them is unchanged. */
	edited: PageRef[];
	/** Edited in Obsidian *and* changed on the server; the edit was kept. */
	conflicts: PageRef[];
	lostMarkup: Array<PageRef & { markup: string }>;
}

export interface SyncReport {
	/** When the sync finished, in ms since the epoch. */
	at: number;
	notes: NoteReport[];
	created: number;
	updated: number;
	unchanged: number;
	/** Notebooks with no text yet, or with pages whose text is kept until they are read again. */
	waitingForOcr: number;
	/** Pages corrected in Obsidian; kept, and sent back in a later version. */
	localEdits: number;
	/** Notes with pages edited here *and* changed on the server; the local text was kept. */
	conflicts: string[];
	/** Links, tags or block ids added in Obsidian whose words left the page in a
	 *  server update, as `note path: markup`. */
	lostMarkup: string[];
	errors: string[];
}

/**
 * One read-only pull: every synced notebook on the server becomes, or
 * updates, one note in the vault. Notes are found by `sn_file_id`, so the user
 * can rename or move them. Runs against any note store, so the plugin and the
 * headless runner write the same bytes.
 */
export class SyncRunner {
	constructor(
		private readonly store: NoteStore,
		private readonly client: SupernoteClient,
		private readonly settings: () => SupernoteBridgeSettings,
		private readonly selection: () => FolderSelection,
	) {}

	async run(): Promise<SyncReport> {
		const report: SyncReport = {
			at: 0,
			notes: [],
			created: 0,
			updated: 0,
			unchanged: 0,
			waitingForOcr: 0,
			localEdits: 0,
			conflicts: [],
			lostMarkup: [],
			errors: [],
		};
		const notebooks = await this.listNotebooks();
		const notes = this.indexNotes();

		for (const notebook of notebooks) {
			try {
				await this.syncNotebook(notebook, notes.get(notebook.file.id) ?? null, report);
			} catch (err) {
				report.errors.push(`${notebook.path}: ${(err as Error).message}`);
			}
		}
		report.at = Date.now();
		return report;
	}

	/* Every sync reads every notebook's text. The .note file's md5 can't stand
	   in for it: OCR finishes after upload, and a re-read (e.g. by Claude)
	   rewrites a page's text on the server without touching the file. */
	private async syncNotebook(notebook: Notebook, existing: string | null, report: SyncReport): Promise<void> {
		const transcript = await this.client.transcript(notebook.file.id);
		/* No pages means no text yet, not an empty notebook: the server drops
		   the whole list when no page has text. Merging it would remove every
		   block in the note. */
		if (!transcript?.length) {
			report.waitingForOcr++;
			return;
		}
		const pages = this.pagesFrom(transcript);

		if (!existing) {
			const identity = { fileId: notebook.file.id, source: notebook.path };
			const path = await this.create(notebook, renderNewNote(identity, notebookName(notebook.path), pages));
			report.created++;
			report.notes.push({ path, created: true, updatedPages: 0, edited: [], conflicts: [], lostMarkup: [] });
			return;
		}

		let outcomes: PageOutcome[] = [];
		let changed = false;
		await this.store.process(existing, (content) => {
			const merged = mergeBlocks(content, pages);
			outcomes = merged.outcomes;
			changed = merged.content !== content;
			return merged.content;
		});
		const frontmatter = this.store.frontmatter(existing);
		if (frontmatter[FM.source] !== notebook.path || LEGACY_KEYS.some((key) => key in frontmatter)) {
			await this.store.processFrontMatter(existing, (fm) => {
				fm[FM.source] = notebook.path;
				for (const key of LEGACY_KEYS) delete fm[key];
			});
		}

		const ref = (pageId: string): PageRef => ({ pageId, page: pages.findIndex((p) => p.pageId === pageId) + 1 });
		const note: NoteReport = {
			path: existing,
			created: false,
			updatedPages: outcomes.filter((o) => o.kind === "updated" || o.kind === "added" || o.kind === "removed").length,
			edited: outcomes.filter((o) => o.kind === "local-edit").map((o) => ref(o.pageId)),
			conflicts: outcomes.filter((o) => o.kind === "conflict").map((o) => ref(o.pageId)),
			lostMarkup: outcomes.flatMap((o) => (o.kind === "updated" ? (o.lostMarkup ?? []).map((markup) => ({ ...ref(o.pageId), markup })) : [])),
		};
		if (note.updatedPages || note.edited.length || note.conflicts.length) report.notes.push(note);

		if (outcomes.some((o) => o.kind === "pending")) report.waitingForOcr++;
		report.localEdits += note.edited.length;
		if (note.conflicts.length) report.conflicts.push(existing);
		for (const lost of note.lostMarkup) report.lostMarkup.push(`${existing}: ${lost.markup}`);
		if (changed) report.updated++;
		else report.unchanged++;
	}

	/**
	 * Drop the Obsidian edits on some pages of a synced note and take the
	 * server's current text for them ("take server text"). Links and tags
	 * added there are kept where their words still are. Returns how many pages
	 * changed.
	 */
	async takeServerText(path: string, pageIds: readonly string[]): Promise<number> {
		const id = this.store.frontmatter(path)[FM.fileId];
		if (typeof id !== "string" && typeof id !== "number") throw new Error("This note isn't synced from a notebook.");
		const transcript = await this.client.transcript(String(id));
		if (!transcript?.length) throw new Error("The server has no text for this notebook yet.");
		const pages = this.pagesFrom(transcript);
		let changedPages = 0;
		await this.store.process(path, (content) => {
			const merged = mergeBlocks(content, pages, new Set(pageIds));
			changedPages = merged.outcomes.filter((o) => o.kind === "updated" && pageIds.includes(o.pageId)).length;
			return merged.content;
		});
		return changedPages;
	}

	private pagesFrom(transcript: readonly TranscriptPage[]): ServerPage[] {
		const reflow = this.settings().reflowProse;
		return [...transcript]
			.sort((a, b) => a.pageIndex - b.pageIndex)
			.map((p) => ({ pageId: p.pageId, text: reflow && p.text !== null ? reflowText(p.text) : p.text }));
	}

	private async create(notebook: Notebook, content: string): Promise<string> {
		const { folderRules, vaultRoot } = this.settings();
		const folder = vaultFolderFor(notebook.path, folderRules, vaultRoot);
		await this.store.ensureFolder(folder);
		const base = notebookName(notebook.path);
		const inFolder = (name: string) => (folder ? `${folder}/${name}.md` : `${name}.md`);
		let path = inFolder(base);
		/* A note of the same name that isn't this notebook's stays untouched. */
		if (this.store.exists(path)) path = inFolder(`${base} (${notebook.file.id})`);
		await this.store.create(path, content);
		return path;
	}

	/** Notes already written for a notebook, by server file id. */
	private indexNotes(): Map<string, string> {
		const index = new Map<string, string>();
		for (const { path, frontmatter } of this.store.notes()) {
			const id = frontmatter[FM.fileId];
			if (typeof id === "string" || typeof id === "number") index.set(String(id), path);
		}
		return index;
	}

	private async listNotebooks(): Promise<Notebook[]> {
		const selection = this.selection();
		const notebooks: Notebook[] = [];
		const walk = async (directoryId: string, prefix: string) => {
			for (const file of await this.client.listFolder(directoryId)) {
				const path = cleanPath(`${prefix}/${file.fileName}`);
				if (file.isFolder) {
					if (shouldWalkInto(path, selection)) await walk(file.id, path);
				} else if (/\.note$/i.test(file.fileName) && isSelected(path, selection)) {
					notebooks.push({ file, path });
				}
			}
		};
		await walk("0", "");
		return notebooks;
	}
}
