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

The provider sends the API key in `X-API-Key`. Use `headers` for additional gateway authentication or namespace headers. Keep credentials on the actor host. The gateway must allow start, status, execute, stop, and delete requests. Set `startupTimeoutMs` to adjust the three-minute startup deadline.

The provider reconnects to running sandboxes by ID. It leaves them running during actor sleep, subject to the cluster's idle policy. A stopped sandbox returns an error so the actor cannot silently lose its workspace. Destruction stops the sandbox before deletion. File and shell tools use the gateway. The provider does not publish ports or create a public Sandbox Agent URL.

## Tests

Run `pnpm --filter @rivet-dev/sandbox-adapter test tests/rock.test.ts` from the repository root. Local tests require Python 3. For the live lifecycle test set `ROCK_TEST_URL` and `ROCK_TEST_IMAGE`, plus `ROCK_TEST_API_KEY` and `ROCK_TEST_CLUSTER` if needed. The test creates one sandbox and destroys it in a finally block.
