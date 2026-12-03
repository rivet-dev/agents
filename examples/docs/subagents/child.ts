import type { AssistantMessage } from "@earendil-works/pi-ai";
import { configure, SubmissionSettled } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { pi } from "@rivet-dev/pi";
import { setup } from "rivetkit";

const support = pi({
	model: "anthropic/claude-opus-5-5",
	tools: {
		subagent: {
			description: "Hand one self-contained task to a subagent and get its answer.",
			parameters: obj({ task: str({ description: "Everything the subagent needs. It can't see this conversation." }) }),
			// A rerun before the call parks or after it wakes finds the same child and submission.
			replay: "safe",
			execute: async (_c, { task }, api, context) => {
				// Once the child answers, the call runs again and reads the answer.
				const settled = await api.readSignal(SubmissionSettled, "answered", context);
				if (settled?.kind === "value") {
					const record = settled.value;
					if (record.type !== "input" || record.status !== "done") {
						return { output: [{ type: "text", text: `The subagent did not answer: ${record.status}` }], isError: true };
					}
					const entry = await api.commit((tx) => tx.entry(record.answer), context);
					const answer = entry?.model?.[0] as AssistantMessage | undefined;
					return { output: answer?.content.filter((part) => part.type === "text") ?? [] };
				}

				// Read before the commit, so the child can drop this tool.
				const subagentTool = (await api.agent(context)).tools.filter((tool) => tool.name === "subagent");
				const childId = await api.commit(async (tx) => {
					// The call owns the child, so a rerun finds the same one.
					const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
					if (existing) return existing.id;
					// The child starts as a copy of this conversation's agent. Give it a cheaper model and no subagents of its own.
					const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
					await configure(tx, child.id, {
						model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
						tools: { remove: subagentTool },
					});
					return child.id;
				}, context);

				// The request id makes a rerun find the same submission. `notify` signals this call when it settles.
				const child = await api.conversation(childId, context);
				if (!child) throw new Error(`subagent conversation ${childId} not found`);
				await child.submit(
					{ type: "input", content: task, requestId: `subagent:${api.taskId}`, notify: { taskId: api.taskId, key: "answered" } },
					context,
				);
				// The call parks and holds no process while the child works.
				return { kind: "sleep", signals: [SubmissionSettled.key("answered")] };
			},
		},
	},
});

export const registry = setup({ use: { support } });

registry.start();
