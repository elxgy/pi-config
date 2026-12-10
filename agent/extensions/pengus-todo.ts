import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  applyTaskMutation,
  changesState,
} from "./pengus-todo/state/state-reducer.ts";
import { selectTasksByStatus, selectTodoCounts, selectTodoSidebar, selectVisibleTasks } from "./pengus-todo/state/selectors.ts";
import { replayFromBranch, replaySoLPlan } from "./pengus-todo/state/replay.ts";
import type { TaskState } from "./pengus-todo/state/state.ts";
import {
  clearActiveRenderSession,
  commitState,
  evictSession,
  getActiveRenderSession,
  getRenderState,
  getState,
  replaceState,
  setActiveRenderSession,
  sid,
} from "./pengus-todo/state/store.ts";
import { prepareTodoArguments } from "./pengus-todo/tool/normalize-params.ts";
import { buildToolResult } from "./pengus-todo/tool/response-envelope.ts";
import {
  COMMAND_NAME,
  ERR_REQUIRES_INTERACTIVE,
  MSG_NO_TODOS,
  STATE_ENTRY_TYPE,
  TOOL_LABEL,
  TOOL_NAME,
  TodoParamsSchema,
  type TaskAction,
  type TaskMutationParams,
} from "./pengus-todo/tool/types.ts";
import { formatCommandTaskLine, renderTodoCall, renderTodoResult } from "./pengus-todo/view/format.ts";
import { formatStatusLabel } from "./pengus-todo/state/i18n-bridge.ts";

const TASK_STATE_CHANNEL = "pengus-todo/state/v1";


function publishSidebarState(pi: ExtensionAPI, sessionId: string, state: TaskState): void {
	const selection = selectTodoSidebar(state);
  pi.events.emit(TASK_STATE_CHANNEL, {
    version: 1,
    sessionId,
		pending: selection.pending,
		inProgress: selection.inProgress,
		completed: selection.completed,
		total: selection.total,
		more: selection.more,
		tasks: selection.tasks,
  });
}

const DEFAULT_PROMPT_GUIDELINES = [
  "Use todo for complex work with 3+ steps, when the user gives you a task list, or immediately after receiving new instructions to capture requirements. Skip it for single trivial tasks and purely conversational requests.",
  "When starting a task from the todo list, mark it in_progress BEFORE beginning work. Mark it completed IMMEDIATELY when done. Exactly one task in_progress at a time.",
  "Never mark a task completed if tests are failing, the implementation is partial, or you hit unresolved errors. Keep it in_progress and create a task for the blocker instead.",
  "Task status is a four-state machine: pending, in_progress, completed, plus deleted as a tombstone. Pass activeForm when marking in_progress.",
  "To change status, call update with the task id and target status. An update without a mutable field is rejected.",
  "Use blockedBy for dependencies. On create, pass the initial dependency list. On update, use addBlockedBy or removeBlockedBy. Cycles are rejected.",
  "Use tasks[] to create several independent tasks in one call. Do not also pass subject. Create prerequisites first when tasks depend on each other.",
  "list hides deleted tasks by default. Pass includeDeleted:true to see them. Pass status to filter by one status.",
  "Subject should be short and imperative. Use description for detail and activeForm for the present-continuous label shown while in_progress.",
];

export default function pengusTodo(pi: ExtensionAPI): void {
  const planTool = "update_plan";
  let managesPlanningTools = false;

  const selectPlanningTool = (ctx: ExtensionContext, legacy: TaskState): void => {
    if (!managesPlanningTools) return;
    const unfinished = legacy.tasks.some((task) => task.status === "pending" || task.status === "in_progress");
    const activePlan = unfinished && !replaySoLPlan(ctx) ? TOOL_NAME : planTool;
    const inactivePlan = activePlan === TOOL_NAME ? planTool : TOOL_NAME;
    const tools = pi.getActiveTools();
    if (!tools.includes(activePlan) || tools.includes(inactivePlan)) {
      pi.setActiveTools([...tools.filter((tool) => tool !== inactivePlan && tool !== activePlan), activePlan]);
    }
  };

  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_LABEL,
    description: "Manage a task list for multi-step work. Actions: create (one task or several independent tasks), update, list, get, delete, clear. Status: pending, in_progress, completed, deleted.",
    promptSnippet: "Manage a task list to track multi-step progress",
    promptGuidelines: DEFAULT_PROMPT_GUIDELINES,
    parameters: TodoParamsSchema,
    prepareArguments: prepareTodoArguments,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionId = sid(ctx);
      const result = applyTaskMutation(getState(sessionId), params.action, params as TaskMutationParams);
      commitState(sessionId, result.state);
      const toolResult = buildToolResult(params.action, params as TaskMutationParams,
        result.state, result.op);
      if (changesState(result.op)) {
        pi.appendEntry(STATE_ENTRY_TYPE, toolResult.details);
        publishSidebarState(pi, sessionId, result.state);
      }
      return toolResult;
    },

    renderCall(args, theme) {
      return renderTodoCall(args as TaskMutationParams & { action?: TaskAction }, theme, getRenderState());
    },

    renderResult(result, _opts, theme, context) {
      return renderTodoResult(result, theme, context?.isError);
    },
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Show the working plan on the current branch, grouped by status",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify(ERR_REQUIRES_INTERACTIVE, "error");
        return;
      }

      const state = replaySoLPlan(ctx) ?? getState(sid(ctx));
      const visible = selectVisibleTasks(state);
      if (visible.length === 0) {
        ctx.ui.notify(MSG_NO_TODOS, "info");
        return;
      }

      const groups = selectTasksByStatus(state);
      const counts = selectTodoCounts(state);
      const header = [
        ...(counts.completed > 0 ? [`${counts.completed}/${counts.total} ${formatStatusLabel("completed")}`] : []),
        ...(counts.inProgress > 0 ? [`${counts.inProgress} ${formatStatusLabel("in_progress")}`] : []),
        ...(counts.pending > 0 ? [`${counts.pending} ${formatStatusLabel("pending")}`] : []),
      ];
      const lines = [header.join(" · ")];

      for (const [status, glyph] of [
        ["pending", "○"],
        ["in_progress", "◐"],
        ["completed", "✓"],
      ] as const) {
        const tasks = groups[status === "in_progress" ? "inProgress" : status];
        if (tasks.length === 0) continue;
        lines.push(`── ${formatStatusLabel(status)} ──`);
        lines.push(...tasks.map((task) => formatCommandTaskLine(task, glyph)));
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });


  pi.on("session_start", (_event, ctx) => {
    const sessionId = sid(ctx);
    const tools = pi.getActiveTools();
    managesPlanningTools = tools.includes(TOOL_NAME) && tools.includes(planTool);
    const state = replayFromBranch(ctx);
    replaceState(sessionId, state);
    selectPlanningTool(ctx, state);
    if (ctx.hasUI && getActiveRenderSession() === "") setActiveRenderSession(sessionId);
    publishSidebarState(pi, sessionId, getState(sessionId));
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const tools = pi.getActiveTools();
    if (tools.includes(TOOL_NAME) && tools.includes(planTool)) {
      managesPlanningTools = true;
      selectPlanningTool(ctx, getState(sid(ctx)));
    }
  });

  const replay = (ctx: ExtensionContext) => {
    const sessionId = sid(ctx);
    const state = replayFromBranch(ctx);
    replaceState(sessionId, state);
    selectPlanningTool(ctx, state);
    if (ctx.hasUI && sessionId === getActiveRenderSession()) {
      publishSidebarState(pi, sessionId, getState(sessionId));
    }
  };
  pi.on("session_compact", (_event, ctx) => replay(ctx));
  pi.on("session_tree", (_event, ctx) => replay(ctx));

  pi.on("session_shutdown", (_event, ctx) => {
    const sessionId = sid(ctx);
    managesPlanningTools = false;
    evictSession(sessionId);
    if (sessionId === getActiveRenderSession()) clearActiveRenderSession();
  });
}
