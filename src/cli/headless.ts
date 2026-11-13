import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { SupernoteClient } from "../api/client";
import type { HttpClient } from "../api/http";
import { normalizeSettings } from "../settings/settings";
import { DEFAULT_SELECTION, describeSelection, type FolderSelection } from "../sync/selection";
import { SyncRunner, type SyncReport } from "../vault/SyncRunner";
import { FsNoteStore } from "./FsNoteStore";

/*
 * supernote-bridge-sync: the plugin's sync, without Obsidian.
 *
 * Point it at a vault folder kept current by Obsidian Sync (e.g. an
 * obsidian-headless copy). It reads the plugin's synced settings from the
 * vault (server, folder rules, reflow), pulls with the same engine the plugin
 * uses, and writes the notes to disk; Obsidian Sync carries them to every
 * device. Both write the same bytes for a notebook, so this can run alongside
 * devices that sync with the plugin.
 */

const USAGE = `Usage: supernote-bridge-sync --vault <folder> [options]

  --vault <folder>       The vault folder to write into (required)
  --include <folder>     Device folder to sync, e.g. Note or Note/Work (repeatable; default: Note)
  --exclude <folder>     Device folder to leave out, e.g. Note/Personal (repeatable)
  --token-file <file>    File holding a server app token (default: ~/.config/supernote-bridge/token)
                         SUPERNOTE_BRIDGE_TOKEN in the environment takes precedence
  --server <url>         Server URL (default: the plugin's setting in the vault)
  --config-dir <name>    The vault's config folder (default: .obsidian)
  --report <file>        Also write the full report as JSON
  --dry-run              Show what would change; write nothing
  --quiet                Print only when something changed or failed
  -h, --help             Show this help

Exit status: 0 synced, 1 some notebooks failed, 2 couldn't run.`;

class UsageError extends Error {}

const nodeHttp: HttpClient = async (request) => {
	const headers: Record<string, string> = { ...request.headers };
	if (request.contentType) headers["Content-Type"] = request.contentType;
	const response = await fetch(request.url, {
		method: request.method ?? "GET",
		headers,
		body: request.body,
		signal: AbortSignal.timeout(60_000),
	});
	const text = await response.text();
	let json: unknown;
	try {
		json = JSON.parse(text) as unknown;
	} catch (_err) {
		/* Not JSON; callers only look at the status then. */
	}
	return { status: response.status, json };
};

function readToken(tokenFile: string): string {
	const fromEnv = process.env.SUPERNOTE_BRIDGE_TOKEN?.trim();
	if (fromEnv) return fromEnv;
	if (!existsSync(tokenFile)) {
		throw new UsageError(`No app token: set SUPERNOTE_BRIDGE_TOKEN or put one in ${tokenFile}. Make one on the server under Settings → App tokens.`);
	}
	if ((statSync(tokenFile).mode & 0o077) !== 0) {
		throw new UsageError(`${tokenFile} is readable by other users; run: chmod 600 ${tokenFile}`);
	}
	const token = readFileSync(tokenFile, "utf8").trim();
	if (!token) throw new UsageError(`${tokenFile} is empty.`);
	return token;
}

/** One run at a time per vault; a lock left by a dead run is taken over. */
function lock(vault: string): () => void {
	const id = createHash("sha1").update(vault).digest("hex").slice(0, 12);
	const file = path.join(os.tmpdir(), `supernote-bridge-sync-${id}.lock`);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(file, "wx");
			writeFileSync(fd, String(process.pid));
			closeSync(fd);
			return () => {
				try {
					unlinkSync(file);
				} catch (_err) {
					/* Already gone. */
				}
			};
		} catch (err) {
			if ((err as { code?: string }).code !== "EEXIST") throw err;
			const pid = Number(readFileSync(file, "utf8"));
			try {
				if (pid > 0) {
					process.kill(pid, 0);
					throw new UsageError(`Another sync of this vault is running (pid ${pid}).`);
				}
			} catch (probe) {
				if (probe instanceof UsageError) throw probe;
			}
			unlinkSync(file);
		}
	}
	throw new UsageError("Couldn't take the sync lock.");
}

function summarize(report: SyncReport, dryRun: boolean): string[] {
	const lines = [
		`${dryRun ? "[dry run] " : ""}${report.created} new, ${report.updated} updated, ${report.unchanged} unchanged` +
			(report.waitingForOcr ? `, ${report.waitingForOcr} waiting for OCR` : "") +
			(report.localEdits ? `, ${report.localEdits} corrected pages kept` : "") +
			".",
	];
	for (const note of report.notes) {
		if (note.created) lines.push(`  + ${note.path}`);
		else if (note.updatedPages) lines.push(`  ~ ${note.path} (${note.updatedPages} ${note.updatedPages === 1 ? "page" : "pages"})`);
	}
	for (const conflict of report.conflicts) lines.push(`  ! kept edits where the server also changed: ${conflict}`);
	for (const lost of report.lostMarkup) lines.push(`  ! link or tag no longer fits: ${lost}`);
	for (const error of report.errors) lines.push(`  ✗ ${error}`);
	return lines;
}

async function main(argv: string[]): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			vault: { type: "string" },
			include: { type: "string", multiple: true },
			exclude: { type: "string", multiple: true },
			"token-file": { type: "string", default: path.join(os.homedir(), ".config", "supernote-bridge", "token") },
			server: { type: "string" },
			"config-dir": { type: "string", default: ".obsidian" },
			report: { type: "string" },
			"dry-run": { type: "boolean", default: false },
			quiet: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
		strict: true,
	});
	if (values.help) {
		console.log(USAGE);
		return 0;
	}
	if (!values.vault) throw new UsageError("--vault is required.");
	const vault = path.resolve(values.vault);
	if (!existsSync(vault) || !statSync(vault).isDirectory()) throw new UsageError(`${vault} isn't a folder.`);

	const dataFile = path.join(vault, values["config-dir"], "plugins", "supernote-bridge", "data.json");
	if (!existsSync(dataFile)) {
		throw new UsageError(`No plugin settings at ${dataFile}. Is the plugin set up in this vault, and are plugin settings synced to it?`);
	}
	const settings = normalizeSettings(JSON.parse(readFileSync(dataFile, "utf8")));
	if (values.server) settings.serverUrl = values.server.trim().replace(/\/+$/, "");
	const selection: FolderSelection = values.include?.length
		? { include: values.include, exclude: values.exclude ?? [] }
		: { include: DEFAULT_SELECTION.include, exclude: values.exclude ?? [] };
	const token = readToken(values["token-file"]);

	const release = lock(vault);
	try {
		const store = new FsNoteStore(vault, values["dry-run"]);
		const client = new SupernoteClient(nodeHttp, () => settings.serverUrl, async () => token);
		const runner = new SyncRunner(store, client, () => settings, () => selection);
		const report = await runner.run();

		if (values.report && !values["dry-run"]) {
			mkdirSync(path.dirname(path.resolve(values.report)), { recursive: true });
			writeFileSync(values.report, JSON.stringify(report, null, "\t"));
		}
		const eventful = report.created || report.updated || report.errors.length || report.conflicts.length || report.lostMarkup.length;
		if (!values.quiet || eventful) {
			const stamp = new Date(report.at).toISOString();
			if (!values.quiet) console.log(`${stamp} ${settings.serverUrl} → ${vault}. ${describeSelection(selection)}`);
			for (const line of summarize(report, values["dry-run"])) console.log(values.quiet ? `${stamp} ${line}` : line);
		}
		return report.errors.length ? 1 : 0;
	} finally {
		release();
	}
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err: unknown) => {
		const message = err instanceof Error ? err.message : String(err);
		console.error(err instanceof UsageError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ? `${message}\n\n${USAGE}` : `Sync failed: ${message}`);
		process.exit(2);
	},
);
