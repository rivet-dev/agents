import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One directory for the engine data of every test file in this run, removed when the run ends. */
export default function setup(): () => void {
	const root = mkdtempSync(join(tmpdir(), "rivet-pi-test-"));
	// Test files run in child processes, which inherit this.
	process.env.RIVET_PI_TEST_ROOT = root;
	// An engine that is still exiting can write into its data directory during the removal (ENOTEMPTY), so it retries.
	return () =>
		rmSync(root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
}
