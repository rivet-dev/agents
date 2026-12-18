# Alibaba ROCK provider

Import `rockProvider` from `@rivet-dev/sandbox-adapter/rock`. Use a ROCK gateway that routes the [native sandbox API](https://github.com/alibaba/ROCK/tree/master/rock/admin/entrypoints) at `/apis/envs/sandbox/v1`. The Linux image needs Python 3, a POSIX shell, and writable temporary and workspace directories.

```ts
import { rockProvider } from "@rivet-dev/sandbox-adapter/rock";

const provider = rockProvider({
  baseUrl: process.env.ROCK_BASE_URL!,
  apiKey: process.env.ROCK_API_KEY,
  cluster: "default",
  image: "python:3.12-slim",
  cwd: "/workspace",
});
```

The provider sends the API key in `X-API-Key`. Use `headers` for additional gateway authentication or namespace headers. Keep credentials on the actor host. The gateway must allow start, status, execute, stop, and delete requests. It must honor the caller-supplied `sandbox_id` on `start_async` so the provider can locate an allocation if the response is lost. Set `startupTimeoutMs` to adjust the three-minute startup deadline. After a lost response or startup timeout, the provider allows up to 30 more seconds for metadata to appear and startup to finish before attempting cleanup. If cleanup cannot be confirmed, the error includes the sandbox ID for reconciliation.

The provider reconnects to running sandboxes by ID. It leaves them running during actor sleep, subject to the cluster's idle policy. A stopped sandbox returns an error so the actor cannot silently lose its workspace. Destruction stops the sandbox before deletion. If archival is in progress, it waits up to 30 seconds for ROCK to reach a deletable state. File and shell tools use the gateway. The provider does not publish ports or create a public Sandbox Agent URL.

Commands with environment overrides also require the multipart `upload` endpoint. ROCK can log JSON request bodies, including the native `env` field. The provider sends a random mask and the masked environment in two sequential uploads to a private temporary directory. The supervisor reads and removes both files before starting the shell. If one upload arrives after cleanup, that file alone cannot reveal the environment. Configure log redaction for authentication headers and avoid putting secrets in command strings or output.

Each command runs in its own process group under a Python supervisor. The temporary directory must support file locking with `flock`. If the supervisor exits without publishing a status, the command fails even when no timeout was set. The command timeout includes launch. Once the provider observes the exit status, it drains the remaining stdout and stderr without counting that time against the deadline. Cancellation and cleanup require a reachable gateway. A cancellation during preparation waits for the in-flight directory creation or upload request to settle, with a 30-second request deadline.

## Tests

Run `pnpm --filter @rivet-dev/sandbox-adapter test tests/rock.test.ts` from the repository root. Local tests require Python 3. For the live lifecycle test set `ROCK_TEST_URL` and `ROCK_TEST_IMAGE`, plus `ROCK_TEST_API_KEY` and `ROCK_TEST_CLUSTER` if needed. The test creates one sandbox and destroys it in a finally block.
