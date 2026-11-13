import { describe, expect, it } from "vitest";
import { editFrontmatter, readFrontmatter } from "./frontmatter";

const NOTE = `---
sn_file_id: "770747265093468819"
tags:
  - work
sn_source: Note/Old.note
sn_md5: 'abc'
---
# Plan

body
`;

describe("readFrontmatter", () => {
	it("reads quoted, single-quoted and bare scalars, and keeps big ids exact", () => {
		expect(readFrontmatter(NOTE)).toMatchObject({ sn_file_id: "770747265093468819", sn_source: "Note/Old.note", sn_md5: "abc" });
		expect(readFrontmatter("---\nsn_file_id: 770747265093468819\n---\n").sn_file_id).toBe("770747265093468819");
	});

	it("is empty without frontmatter", () => {
		expect(readFrontmatter("# Just a note\n")).toEqual({});
	});
});

describe("editFrontmatter", () => {
	it("rewrites only changed keys and keeps everything else byte for byte", () => {
		const next = editFrontmatter(NOTE, (fm) => {
			fm.sn_source = "Note/Work/Plan.note";
			delete fm.sn_md5;
		});
		expect(next).toBe(`---
sn_file_id: "770747265093468819"
tags:
  - work
sn_source: "Note/Work/Plan.note"
---
# Plan

body
`);
	});

	it("drops a removed key's indented lines with it", () => {
		const next = editFrontmatter(NOTE, (fm) => {
			delete fm.tags;
		});
		expect(next).not.toContain("tags");
		expect(next).not.toContain("- work");
		expect(next).toContain("sn_source: Note/Old.note");
	});

	it("leaves the note alone when nothing changes", () => {
		expect(editFrontmatter(NOTE, () => {})).toBe(NOTE);
		expect(editFrontmatter("# none\n", () => {})).toBe("# none\n");
	});
});
