import { z } from "zod";
import type { Conversation } from "../../conversation-read.ts";
import { taskSecretName } from '../../task-secrets.ts';
import type { TaskSecrets } from '../../task-secrets.ts';
import { defineTool } from "../../tool.ts";

export function requestSecretTool(owner: Pick<TaskSecrets, "open">, conversation: Conversation, context: {
	runId: string;
	sourceInputSeq(): number | null;
}) {
	return defineTool({
		description: "Ask the operator for an API key or access token using a private form in this chat. Give only the service or key name, not a key, password, link, or instructions. Never ask for the value in chat. After opening the form, wait for the operator to submit it. A successful save resumes the task with a pass:// reference only. Use it through masked pass-cli run (see the pass-cli skill); never read or print the value.",
		input: z.strictObject({ name: taskSecretName }),
		execute({ name }, { toolCallId }) {
			return owner.open(conversation, context.sourceInputSeq(), `${context.runId}:${toolCallId}`, name);
		},
	});
}
