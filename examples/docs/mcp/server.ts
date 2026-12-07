import { obj, str } from "@earendil-works/pi-schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

const MCP_URL = new URL("https://mcp.example.com/mcp");

// Calls one tool on the MCP server from your backend. The token never reaches the model.
async function callMcpTool(name: string, args: Record<string, unknown>) {
	const client = new Client({ name: "rivet-agent", version: "1.0.0" });
	const headers = { authorization: `Bearer ${process.env.MCP_TOKEN}` };
	await client.connect(new StreamableHTTPClientTransport(MCP_URL, { requestInit: { headers } }));
	try {
		const result = await client.callTool({ name, arguments: args });
		const parts = result.content as Array<{ type: string; text?: string }>;
		return parts.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
	} finally {
		await client.close();
	}
}

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	tools: {
		// Expose each MCP tool the agent needs as a Pi tool.
		searchIssues: {
			description: "Search the issue tracker.",
			parameters: obj({ query: str() }),
			execute: async (c, args) => ({
				output: [{ type: "text", text: await callMcpTool("search_issues", args) }],
			}),
		},
	},
});

export const registry = setup({ use: { agent } });

registry.start();
