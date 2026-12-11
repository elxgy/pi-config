// Links pi's thinking-block visibility to the tool expansion flag: a
// collapsed group folds thinking into the summary count (a hidden run with
// an empty label renders nothing), and expanding the group reveals the
// thought text inline, like opencode. Message components register themselves
// from the shell's updateContent patch; only the tool renderer sees the
// expansion flag, so it drives the flips. The owner of a tool call is found
// by content match because the live streaming component never carries a
// message id until the session is rebuilt from entries.

interface ThinkingBlock {
  type: string;
  id?: string;
}

export interface ThinkingLinkComponent {
  hideThinkingBlock: boolean;
  lastMessage?: { content?: ThinkingBlock[] };
  setHideThinkingBlock(hide: boolean): void;
  updateContent(message: unknown, isStreaming?: boolean): void;
}

const components = new Set<ThinkingLinkComponent>();
const applied = new Map<string, boolean>();

export function registerThinkingLink(component: ThinkingLinkComponent): void {
  components.add(component);
}

export function setThinkingVisibilityFor(toolCallId: string, hidden: boolean): void {
  if (applied.get(toolCallId) === hidden) return;
  for (const component of components) {
    const content = component.lastMessage?.content;
    const matched = content?.some((block) => block.type === "toolCall" && block.id === toolCallId);
    if (!matched) continue;
    applied.set(toolCallId, hidden);
    if (component.hideThinkingBlock !== hidden) {
      component.setHideThinkingBlock(hidden);
      component.updateContent(component.lastMessage);
    }
    return;
  }
}