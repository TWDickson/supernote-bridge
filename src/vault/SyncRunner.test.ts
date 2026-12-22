import { beforeEach, describe, expect, it } from "vitest";
import { MemoryVault } from "../__mocks__/obsidian";
import type { SupernoteClient } from "../api/client";
import type { ServerFile, TranscriptPage } from "../api/types";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { parseBlocks } from "../sync/blocks";
import { DEFAULT_SELECTION, type FolderSelection } from "../sync/selection";
import { ObsidianNoteStore } from "./ObsidianNoteStore";
import { SyncRunner } from "./SyncRunner";

const BIG_ID = "770747265093468819";

/** A server holding a folder tree and per-notebook transcripts. */
class FakeServer {
	tree = new Map<string, ServerFile[]>();
	transcripts = new Map<string, TranscriptPage[]>();
	transcriptCalls: string[] = [];

	folder(id: string, parent: string, name: string): void {
		this.add(parent, { id, directoryId: parent, fileName: name, isFolder: true, md5: null, updateTime: null });
	}

	notebook(id: string, parent: string, name: string, md5: string, pages: string[]): void {
		this.add(parent, { id, directoryId: parent, fileName: name, isFolder: false, md5, updateTime: 1 });
		this.setPages(id, pages);
	}

	setPages(id: string, pages: Array<string | null>): void {
		this.transcripts.set(
			id,
			pages.map((text, i) => ({ pageIndex: i, pageId: `P${id}-${i}`, text })),
		);
	}

	private add(parent: string, file: ServerFile): void {
		this.tree.set(parent, [...(this.tree.get(parent) ?? []), file]);
	}

	client = {
		listFolder: async (id: string) => this.tree.get(id) ?? [],
		transcript: async (id: string) => {
			this.transcriptCalls.push(id);
			return this.transcripts.get(id) ?? null;
		},
	} as unknown as SupernoteClient;
}

describe("SyncRunner", () => {
	let server: FakeServer;
	let vault: MemoryVault;
	let settings: typeof DEFAULT_SETTINGS;
	let selection: FolderSelection;
	let runner: SyncRunner;

	beforeEach(() => {
		server = new FakeServer();
		vault = new MemoryVault();
		settings = { ...DEFAULT_SETTINGS, folderRules: [{ supernotePrefix: "Note/Work", vaultFolder: "Work/Handwritten" }] };
		selection = DEFAULT_SELECTION;
		runner = new SyncRunner(new ObsidianNoteStore(vault.app as never), server.client, () => settings, () => selection);

		server.folder("10", "0", "Note");
		server.folder("11", "10", "Work");
		server.folder("12", "0", "Document");
		server.notebook(BIG_ID, "10", "Ideas.note", "m1", ["first idea", "second idea"]);
		server.notebook("2", "11", "Plan.note", "m2", ["plan page"]);
		server.notebook("3", "12", "Manual.note", "m3", ["not synced"]);
	});

	it("creates one note per notebook in the mapped folders, only for synced device folders", async () => {
		const report = await runner.run();

		expect(report).toMatchObject({ created: 2, updated: 0, errors: [] });
		expect([...vault.files.keys()].sort()).toEqual(["Supernote/Ideas.md", "Work/Handwritten/Plan.md"]);
		const ideas = vault.files.get("Supernote/Ideas.md") ?? "";
		expect(ideas).toContain(`sn_file_id: "${BIG_ID}"`);
		expect(ideas).toContain('sn_source: "Note/Ideas.note"');
		expect(parseBlocks(ideas).map((b) => b.text)).toEqual(["first idea", "second idea"]);
	});

	it("writes nothing when nothing changed", async () => {
		await runner.run();
		const before = new Map(vault.files);

		const report = await runner.run();

		expect(report).toMatchObject({ created: 0, updated: 0, unchanged: 2 });
		expect(vault.files).toEqual(before);
	});

	it("picks up text re-read on the server even though the notebook file is unchanged", async () => {
		await runner.run();
		server.setPages("2", ["plan page, re-read by a better model"]);

		const report = await runner.run();

		expect(report).toMatchObject({ updated: 1 });
		expect(parseBlocks(vault.files.get("Work/Handwritten/Plan.md") ?? "").map((b) => b.text)).toEqual([
			"plan page, re-read by a better model",
		]);
	});

	it("writes the same note on every device: no sync time, and old keys are dropped", async () => {
		await runner.run();
		const path = "Work/Handwritten/Plan.md";
		const fresh = vault.files.get(path) ?? "";
		expect(fresh).not.toContain("sn_synced");

		vault.files.set(path, fresh.replace("---\n", '---\nsn_synced: "2026-10-30T19:00:00Z"\nsn_md5: "m2"\n'));
		const otherDevice = new SyncRunner(new ObsidianNoteStore(vault.app as never), server.client, () => settings, () => selection);
		await otherDevice.run();

		expect(vault.files.get(path)).toBe(fresh);
	});

	it("reports, note by note, which edited pages it kept and which also changed on the server", async () => {
		server.setPages(BIG_ID, ["first idea", "second idea", "third idea"]);
		await runner.run();
		const path = "Supernote/Ideas.md";
		vault.files.set(path, (vault.files.get(path) ?? "").replace("first idea", "first idea, fixed").replace("third idea", "third idea, fixed"));
		server.setPages(BIG_ID, ["first idea", "second idea", "third idea, re-read"]);

		const report = await runner.run();

		expect(report.at).toBeGreaterThan(0);
		expect(report.notes).toEqual([
			{
				path,
				created: false,
				updatedPages: 0,
				edited: [{ pageId: `P${BIG_ID}-0`, page: 1 }],
				conflicts: [{ pageId: `P${BIG_ID}-2`, page: 3 }],
				lostMarkup: [],
			},
		]);
	});

	it("takes the server's text for chosen pages", async () => {
		await runner.run();
		const path = "Supernote/Ideas.md";
		vault.files.set(path, (vault.files.get(path) ?? "").replace("second idea", "second idea, fixed"));
		server.setPages(BIG_ID, ["first idea", "second idea, re-read"]);

		const changed = await runner.takeServerText(path, [`P${BIG_ID}-1`]);

		expect(changed).toBe(1);
		expect(parseBlocks(vault.files.get(path) ?? "").map((b) => b.text)).toEqual(["first idea", "second idea, re-read"]);
	});

	it("joins wrapped lines, and rewrites notes written before the setting changed", async () => {
		const wrapped = ["We walked along the river until the", "light started to fade over the hills."];
		server.setPages("2", [wrapped.join("\n")]);
		settings.reflowProse = false;
		await runner.run();
		expect(parseBlocks(vault.files.get("Work/Handwritten/Plan.md") ?? "")[0]?.text).toBe(wrapped.join("\n"));

		settings.reflowProse = true;
		const report = await runner.run();

		expect(report).toMatchObject({ updated: 1, localEdits: 0, conflicts: [] });
		expect(parseBlocks(vault.files.get("Work/Handwritten/Plan.md") ?? "")[0]?.text).toBe(wrapped.join(" "));
		expect(await runner.run()).toMatchObject({ updated: 0 });
	});

	it("updates text from the server, keeps local corrections, and finds moved notes", async () => {
		await runner.run();
		vault.move("Supernote/Ideas.md", "Elsewhere/Renamed.md");
		vault.files.set(
			"Elsewhere/Renamed.md",
			(vault.files.get("Elsewhere/Renamed.md") ?? "").replace("second idea", "second idea, corrected") + "\nmy own notes\n",
		);
		server.setPages(BIG_ID, ["first idea, re-read", "second idea"]);
		server.tree.get("10")!.find((f) => f.id === BIG_ID)!.md5 = "m1b";

		const report = await runner.run();

		expect(report).toMatchObject({ created: 0, updated: 1, localEdits: 1, conflicts: [] });
		const note = vault.files.get("Elsewhere/Renamed.md") ?? "";
		expect(parseBlocks(note).map((b) => b.text)).toEqual(["first idea, re-read", "second idea, corrected"]);
		expect(note).toContain("my own notes");
		expect(vault.files.has("Supernote/Ideas.md")).toBe(false);
	});

	it("skips excluded folders and never deletes notes already written for them", async () => {
		await runner.run();
		selection = { include: ["Note"], exclude: ["Note/Work"] };
		server.setPages("2", ["changed on the server"]);

		const report = await runner.run();

		expect(report).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
		expect(parseBlocks(vault.files.get("Work/Handwritten/Plan.md") ?? "").map((b) => b.text)).toEqual(["plan page"]);
	});

	it("keeps a note's text while every page waits to be read again", async () => {
		await runner.run();
		const before = new Map(vault.files);
		/* What the server sends when no page has text but the notebook has titles. */
		server.setPages(BIG_ID, []);

		const report = await runner.run();

		expect(report).toMatchObject({ updated: 0, waitingForOcr: 1 });
		expect(vault.files).toEqual(before);
		await expect(runner.takeServerText("Supernote/Ideas.md", [`P${BIG_ID}-0`])).rejects.toThrow("no text");
	});

	it("keeps a page's text while that page waits to be read again, then takes the new text", async () => {
		await runner.run();
		const path = "Supernote/Ideas.md";
		const texts = () => parseBlocks(vault.files.get(path) ?? "").map((b) => b.text);
		server.setPages(BIG_ID, [null, "second idea, re-read", null]);

		expect(await runner.run()).toMatchObject({ updated: 1, waitingForOcr: 1 });
		expect(texts()).toEqual(["first idea", "second idea, re-read", ""]);
		expect(await runner.run()).toMatchObject({ updated: 0, waitingForOcr: 1 });

		server.setPages(BIG_ID, ["first idea, re-read", "second idea, re-read", "third idea"]);
		expect(await runner.run()).toMatchObject({ updated: 1, waitingForOcr: 0 });
		expect(texts()).toEqual(["first idea, re-read", "second idea, re-read", "third idea"]);
	});

	it("clears a page the server read and found blank", async () => {
		await runner.run();
		server.setPages(BIG_ID, ["first idea", ""]);

		expect(await runner.run()).toMatchObject({ updated: 1, waitingForOcr: 0 });
		expect(parseBlocks(vault.files.get("Supernote/Ideas.md") ?? "").map((b) => b.text)).toEqual(["first idea", ""]);
	});

	it("waits for OCR, and doesn't overwrite an unrelated note of the same name", async () => {
		server.transcripts.delete("2");
		vault.files.set("Supernote/Ideas.md", "my own note called Ideas\n");

		const report = await runner.run();

		expect(report.waitingForOcr).toBe(1);
		expect(vault.files.get("Supernote/Ideas.md")).toBe("my own note called Ideas\n");
		expect(vault.files.has(`Supernote/Ideas (${BIG_ID}).md`)).toBe(true);
	});
});
