import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const categories = new Map([
  ["bash", "command"], ["bash_background", "command"], ["powershell", "command"],
  ["read", "read"], ["write", "write"], ["edit", "edit"], ["grep", "grep"], ["find", "find"], ["ls", "list"],
]);
const order = ["command", "thought", "read", "write", "edit", "grep", "find", "list", "tool"];

export interface ToolGroup {
  ids: string[];
  summary: string;
}

export function indexToolGroups(branch: readonly SessionEntry[]): Map<string, ToolGroup> {
  const groups = new Map<string, ToolGroup>();
  const results = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "toolResult") results.add(entry.message.toolCallId);
  }
  let calls: Array<{ id: string; name: string }> = [];
  let thoughts = 0;
  const flush = () => {
    if (calls.length) {
      const counts = new Map([["thought", thoughts]]);
      for (const { name } of calls) {
        const category = categories.get(name) ?? "tool";
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
      const parts = order.flatMap((category) => {
        const count = counts.get(category);
        return count ? [`${count} ${category}${count === 1 ? "" : "s"}`] : [];
      });
      const ids = calls.map(({ id }) => id);
      const group = { ids, summary: `+ ${parts.join(", ")}` };
      for (const id of ids) groups.set(id, group);
    }
    calls = [];
    thoughts = 0;
  };
  for (const entry of branch) {
    if (entry.type === "custom_message" && entry.customType === "pengus-meter") continue;
    if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message"
      || (entry.type === "message" && entry.message.role === "user")) {
      flush();
      continue;
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const { content } = entry.message;
    const hasText = content.some((block) => block.type === "text" && block.text.trim());
    const toolCalls = content.filter((block) => block.type === "toolCall");
    if (hasText && toolCalls.length) flush();
    thoughts += content.filter((block) => block.type === "thinking").length;
    calls.push(...toolCalls.filter(({ id }) => results.has(id)));
    if (hasText && toolCalls.length === 0) flush();
  }
  flush();
  return groups;
}
