import { $ } from "execa";
import { configureVcs } from "./git";
import type { ReleaseOpts } from "./main";

// The same files the CI "Run formatter hooks" step checks (.github/workflows/ci.yaml).
const FORMATTED = /\.(cjs|cts|js|jsx|json|jsonc|mjs|mts|rs|ts|tsx)$/;

/**
 * Formats the files the release changed with the repository's pre-commit
 * hooks, so the release commit passes CI's formatter check. The local checks
 * regenerate files such as `sandbox-agent/docs/openapi.json`, which are not
 * formatted otherwise. Fails with lefthook's output when a file still differs.
 */
export async function formatChangedFiles(opts: ReleaseOpts) {
	const files = (await changedFiles(opts.repoRoot)).filter((file) =>
		FORMATTED.test(file),
	);
	if (files.length === 0) {
		console.log("No formatter-managed files changed.");
		return;
	}
	const args = files.flatMap((file) => ["--file", file]);
	await $({
		cwd: opts.repoRoot,
		reject: false,
	})`pnpm exec lefthook run pre-commit --no-stage-fixed ${args}`;

	// Run exactly what CI runs. If it still changes files, stop before committing.
	const check = await $({
		cwd: opts.repoRoot,
		reject: false,
		all: true,
	})`pnpm exec lefthook run pre-commit --no-stage-fixed --fail-on-changes ${args}`;
	if (check.exitCode !== 0) {
		console.error(check.all);
		throw new Error(
			[
				`The formatter hooks could not format the ${files.length} files this release changed, so CI's formatter check would fail on the release commit.`,
				"Fix the errors printed above, then run the release again. Nothing was committed.",
				`To reproduce: pnpm exec lefthook run pre-commit --no-stage-fixed --fail-on-changes ${args.join(" ")}`,
			].join("\n"),
		);
	}
	console.log(`✅ Formatted ${files.length} changed files`);
}

async function changedFiles(repoRoot: string): Promise<string[]> {
	const { stdout } = (await configureVcs(repoRoot))
		? await $({ cwd: repoRoot })`jj diff --name-only -r @`
		: await $({ cwd: repoRoot })`git diff --name-only HEAD`;
	return stdout
		.split("\n")
		.map((file) => file.trim())
		.filter(Boolean);
}
