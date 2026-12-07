import { posix } from "node:path";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { e2bProvider } from "@rivet-dev/sandbox-adapter/e2b";
import { setup } from "rivetkit";

const s3 = new S3Client({});
const BUCKET = process.env.FILES_BUCKET;

const extensions = createRegistry();
extensions.install(CodingTools);

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	sandbox: e2bProvider(),
	tools: {
		// Each URL is for one file under this agent's key and expires in 10 minutes.
		// The sandbox gets the URL, never your S3 keys.
		uploadUrl: {
			description: "Get a URL to upload a file from the sandbox. Upload it with: curl -fT <file> '<url>'",
			parameters: obj({ name: str() }),
			execute: async (c, args) => {
				const command = new PutObjectCommand({ Bucket: BUCKET, Key: fileKey(c.key, args.name) });
				return { output: [{ type: "text", text: await getSignedUrl(s3, command, { expiresIn: 600 }) }] };
			},
		},
		downloadUrl: {
			description: "Get a URL to download a file into the sandbox. Download it with: curl -fo <file> '<url>'",
			parameters: obj({ name: str() }),
			execute: async (c, args) => {
				const command = new GetObjectCommand({ Bucket: BUCKET, Key: fileKey(c.key, args.name) });
				return { output: [{ type: "text", text: await getSignedUrl(s3, command, { expiresIn: 600 }) }] };
			},
		},
	},
});

function fileKey(key: readonly string[], name: string) {
	return `${key.join("/")}/${posix.basename(name)}`;
}

export const registry = setup({ use: { agent } });

registry.start();
