import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
	globalIgnores(["main.js", "dist", "node_modules", "coverage"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["*.mjs", "*.mts"],
				},
			},
		},
		plugins: { "@typescript-eslint": tseslint.plugin },
		rules: {
			"obsidianmd/ui/sentence-case": ["warn", { brands: ["Supernote", "Obsidian", "Obsidian Sync"] }],
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
			],
		},
	},
	{
		// Build tooling and tests run in Node, never inside Obsidian.
		files: ["*.mjs", "*.mts", "**/*.test.ts"],
		languageOptions: { globals: globals.node },
		rules: {
			"obsidianmd/no-nodejs-modules": "off",
			"obsidianmd/rule-custom-message": "off",
		},
	},
	{
		// The headless runner is a Node CLI: it prints, uses fetch, and reads a
		// vault's config folder from disk by name.
		files: ["src/cli/**/*.ts"],
		languageOptions: { globals: globals.node },
		rules: {
			"obsidianmd/no-nodejs-modules": "off",
			"obsidianmd/rule-custom-message": "off",
			"obsidianmd/hardcoded-config-path": "off",
			"no-restricted-globals": "off",
		},
	},
]);
