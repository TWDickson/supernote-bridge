import esbuild from "esbuild";
import process from "node:process";
import { builtinModules } from "node:module";

const prod = process.argv[2] === "production";

const context = await esbuild.context({
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: [
		"obsidian",
		"electron",
		"@codemirror/autocomplete",
		"@codemirror/collab",
		"@codemirror/commands",
		"@codemirror/language",
		"@codemirror/lint",
		"@codemirror/search",
		"@codemirror/state",
		"@codemirror/view",
		"@lezer/common",
		"@lezer/highlight",
		"@lezer/lr",
		...builtinModules,
		...builtinModules.map((name) => `node:${name}`),
	],
	format: "cjs",
	target: "es2022",
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	minify: prod,
	outfile: "main.js",
});

/* The headless runner. `obsidian` is deliberately not external: if anything
   it bundles reaches for the Obsidian API, the build fails here. */
const cli = await esbuild.context({
	entryPoints: ["src/cli/headless.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	banner: { js: "#!/usr/bin/env node" },
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "dist/supernote-bridge-sync.mjs",
});

if (prod) {
	await Promise.all([context.rebuild(), cli.rebuild()]);
	await Promise.all([context.dispose(), cli.dispose()]);
} else {
	await Promise.all([context.watch(), cli.watch()]);
}
