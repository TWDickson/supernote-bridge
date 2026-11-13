import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SupernoteClient } from "../api/client";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { DEFAULT_SELECTION } from "../sync/selection";
import { SyncRunner } from "../vault/SyncRunner";
import { FsNoteStore } from "./FsNoteStore";

const ID = "770747265093468819";

function fakeClient(pages: string[]): SupernoteClient {
	return {
		listFolder: async (id: string) =>
			id === "0"
				? [{ id: "10", directoryId: "0", fileName: "Note", isFolder: true, md5: null, updateTime: null }]
				: [{ id: ID, directoryId: "10", fileName: "Ideas.note", isFolder: false, md5: "m", updateTime: 1 }],
		transcript: async () => pages.map((text, i) => ({ pageIndex: i, pageId: `P${i}`, text })),
	} as unknown as SupernoteClient;
}

describe("FsNoteStore with the sync engine", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "snb-fs-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const run = (pages: string[], dryRun = false) =>
		new SyncRunner(new FsNoteStore(dir, dryRun), fakeClient(pages), () => DEFAULT_SETTINGS, () => DEFAULT_SELECTION).run();

	it("creates a note, then finds it again by file id after a rename", async () => {
		expect(await run(["one"])).toMatchObject({ created: 1, errors: [] });
		const created = path.join(dir, "Supernote", "Ideas.md");
		expect(readFileSync(created, "utf8")).toContain(`sn_file_id: "${ID}"`);

		mkdirSync(path.join(dir, "Elsewhere"));
		writeFileSync(path.join(dir, "Elsewhere", "Renamed.md"), readFileSync(created, "utf8"));
		rmSync(created);
		expect(await run(["one", "two"])).toMatchObject({ created: 0, updated: 1 });
		expect(readFileSync(path.join(dir, "Elsewhere", "Renamed.md"), "utf8")).toContain("two");
	});

	it("leaves no temp files and skips hidden folders", async () => {
		mkdirSync(path.join(dir, ".obsidian"));
		writeFileSync(path.join(dir, ".obsidian", "Ghost.md"), `---\nsn_file_id: "${ID}"\n---\n`);
		await run(["one"]);
		expect(readdirSync(path.join(dir, "Supernote"))).toEqual(["Ideas.md"]);
	});

	it("writes nothing on a dry run", async () => {
		expect(await run(["one"], true)).toMatchObject({ created: 1 });
		expect(readdirSync(dir)).toEqual([]);
	});

	it("refuses paths outside the vault", async () => {
		expect(() => new FsNoteStore(dir).exists("../escape.md")).toThrow(/outside the vault/);
		await expect(new FsNoteStore(dir).create("a/../../escape.md", "x")).rejects.toThrow(/outside the vault/);
	});
});
