import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { CustomEditor, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  backgroundAnsi,
  CURSOR_MARKER,
  Markdown,
  mixColors,
  SelectList,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { modalHeight, MODAL_OPTIONS, SHELL_MODAL } from "./pengus-ui/modal.ts";

const TOOL_NAME = "ask_user_question";
const PROMPT_EVENT = "rpiv:ask-user:prompt";
const BLOCKED_EVENT = "rpiv:ask-user:blocked";
const ANSWER_EVENT = "rpiv:ask-user:answer";
const ANSWER_RESULT_EVENT = "rpiv:ask-user:answer-result";
const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MAX_LABEL_LENGTH = 60;
const MAX_HEADER_LENGTH = 16;
const RESERVED_LABELS = ["Other", "Type something.", "Next question"] as const;
const CUSTOM_VALUE = "__pengus_custom_answer__";
const NO_INPUT = "(no input)";
const DECLINE_MESSAGE = "User declined to answer questions";
const ENVELOPE_PREFIX = "User has answered your questions:";
const ENVELOPE_SUFFIX = "You can now continue with the user's answers in mind.";

const OptionSchema = Type.Object({
  label: Type.String({
    maxLength: MAX_LABEL_LENGTH,
    description: "MAX 60 CHARACTERS — hard limit. The display text for this option that the user will see and select. Keep it concise and clear.",
  }),
  description: Type.String({
    description: "Explanation of what this option means or what will happen if chosen. Include relevant trade-offs.",
  }),
  preview: Type.Optional(Type.String({
    description: "Optional Markdown preview for mockups, code, diagrams, or configuration examples. Shown when this option is selected.",
  })),
});

const QuestionSchema = Type.Object({
  question: Type.String({
    description: "The complete, specific question to ask the user. End with a question mark where appropriate.",
  }),
  header: Type.String({
    maxLength: MAX_HEADER_LENGTH,
    description: "MAX 16 CHARACTERS. A short chip shown next to the question.",
  }),
  options: Type.Array(OptionSchema, {
    minItems: 2,
    maxItems: MAX_OPTIONS,
    description: "Two to four distinct options. A Type something. answer is appended automatically.",
  }),
  multiSelect: Type.Optional(Type.Boolean({
    default: false,
    description: "Allow selecting multiple options when several answers may be valid.",
  })),
});

const QuestionParamsSchema = Type.Object({
  questions: Type.Array(QuestionSchema, {
    minItems: 1,
    maxItems: MAX_QUESTIONS,
    description: "One to four structured questions for the user.",
  }),
});

type Option = { label: string; description: string; preview?: string };
type Question = { question: string; header: string; options: Option[]; multiSelect?: boolean };
type Params = { questions: Question[] };
type Answer = {
  questionIndex: number;
  question: string;
  kind: "option" | "custom" | "multi";
  answer: string | null;
  selected?: string[];
  notes?: string;
  preview?: string;
};
type Result = {
  answers: Answer[];
  cancelled: boolean;
  globalNote?: string;
  unanswered?: number[];
  error?: string;
};

type InboundAnswer = {
  toolCallId?: unknown;
  requestId?: unknown;
  answers?: unknown;
  globalNote?: unknown;
  cancel?: unknown;
};

type OpenQuestion = {
  toolCallId: string;
  questions: Question[];
  mode: "tui" | "rpc";
  signal?: AbortSignal;
  result?: Result;
  finish?: (result: Result) => void;
};

const openQuestions = new Map<string, OpenQuestion>();

const TOOL_DESCRIPTION = `Ask the user one or more structured questions during execution. Use this tool to clarify requirements, gather preferences, or get a decision before continuing.

Each question needs 2–4 choices, each with a short label and a description. Users may choose “Type something.” to write a custom answer, and may press Esc to cancel the questionnaire. Use multiSelect when several answers can be combined. Add options[].preview when a visual, code, diagram, or configuration comparison would help. Previews support Markdown and appear beside the choices in the terminal.

Group related questions into one call, up to four questions. Put a recommended choice first and include “(Recommended)” in its label. Do not author a reserved “Other”, “Type something.”, or “Next question” option.`;

const PROMPT_GUIDELINES = [
  "Use ask_user_question when the task is underspecified and needs a concrete user decision.",
  "Ask two to four choices per question and include a concise explanation of each choice.",
  "Use multiSelect only when more than one option can be chosen.",
  "Add Markdown previews only when concrete artifacts help compare choices.",
];

export function normalizeQuestionParams(params: Params): Params {
  return {
    questions: params.questions.map((question) => ({
      question: normalizeText(question.question),
      header: normalizeText(question.header),
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({
        label: normalizeText(option.label),
        description: normalizeText(option.description),
        ...(option.preview === undefined ? {} : { preview: normalizeText(option.preview) }),
      })),
    })),
  };
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function prepareQuestionArguments(value: unknown): Params {
  let parsed = value;
  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth += 1) {
    parsed = JSON.parse(parsed);
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Expected a questionnaire object");
  const record = parsed as Record<string, unknown>;
  let questions = record.questions;
  if (typeof questions === "string") questions = JSON.parse(questions);
  if (!Array.isArray(questions)) throw new Error("Expected questions to be an array");
  return { questions } as Params;
}

export function validateQuestionnaire(params: Params): { message: string; error: string } | undefined {
  if (params.questions.length < 1) return { message: "Error: At least one question is required", error: "no_questions" };
  if (params.questions.length > MAX_QUESTIONS) return { message: `Error: At most ${MAX_QUESTIONS} questions are allowed per invocation`, error: "too_many_questions" };

  const questions = new Set<string>();
  for (const question of params.questions) {
    if (questions.has(question.question)) {
      return { message: "Error: Question text must be unique within an invocation", error: "duplicate_question" };
    }
    questions.add(question.question);
  }

  for (const question of params.questions) {
    const labels = new Set<string>();
    for (const option of question.options) {
      if ((RESERVED_LABELS as readonly string[]).includes(option.label)) {
        return { message: `Error: Option label is reserved (${RESERVED_LABELS.join(", ")})`, error: "reserved_label" };
      }
      if (labels.has(option.label)) {
        return { message: "Error: Option labels must be unique within a question", error: "duplicate_option_label" };
      }
      labels.add(option.label);
    }
  }
  return undefined;
}

export function buildQuestionnaireResponse(result: Result | undefined, params: Params): {
  content: Array<{ type: "text"; text: string }>;
  details: Result;
} {
  if (!result || result.cancelled) {
    return buildToolResult(DECLINE_MESSAGE, {
      answers: result?.answers ?? [],
      cancelled: true,
      ...(result?.globalNote ? { globalNote: result.globalNote } : {}),
    });
  }

  const segments: string[] = [];
  const unanswered: number[] = [];
  for (let index = 0; index < params.questions.length; index += 1) {
    const answer = result.answers.find((item) => item.questionIndex === index);
    if (answer) segments.push(buildAnswerSegment(answer));
    else unanswered.push(index);
  }
  const hasGlobalNote = Boolean(result.globalNote);
  if (segments.length === 0 && !hasGlobalNote) {
    return buildToolResult(DECLINE_MESSAGE, { answers: result.answers, cancelled: true });
  }
  if (unanswered.length > 0) {
    segments.push(`unanswered: ${unanswered.map((index) => `"${params.questions[index]?.question}"`).join(", ")}.`);
  }
  if (hasGlobalNote) segments.push(`global note: ${result.globalNote}.`);
  const details = unanswered.length > 0 ? { ...result, unanswered } : result;
  return buildToolResult(`${ENVELOPE_PREFIX} ${segments.join(" ")} ${ENVELOPE_SUFFIX}`, details);
}

function buildAnswerSegment(answer: Answer): string {
  const scalar = formatAnswer(answer);
  const parts = [`"${answer.question}"="${scalar}"`];
  if (answer.preview) parts.push(`selected preview: ${answer.preview}`);
  if (answer.notes) parts.push(`user notes: ${answer.notes}`);
  return `${parts.join(". ")}.`;
}

function formatAnswer(answer: Answer): string {
  if (answer.kind === "multi") {
    const values = [...(answer.selected ?? [])];
    if (answer.answer) values.push(answer.answer);
    return values.length > 0 ? values.join(", ") : NO_INPUT;
  }
  return answer.answer ?? NO_INPUT;
}

function buildToolResult(text: string, details: Result) {
  return { content: [{ type: "text" as const, text }], details };
}

function normalizeSingleAnswer(question: Question, questionIndex: number, optionIndex: number): Answer {
  if (optionIndex === question.options.length) {
    return {
      questionIndex,
      question: question.question,
      kind: "custom",
      answer: null,
    };
  }
  const option = question.options[optionIndex];
  return {
    questionIndex,
    question: question.question,
    kind: "option",
    answer: option?.label ?? null,
    ...(option?.preview ? { preview: option.preview } : {}),
  };
}

function validateInboundAnswer(open: OpenQuestion, payload: InboundAnswer): Result | undefined {
  if (payload.cancel === true) return { answers: [], cancelled: true };
  if (!Array.isArray(payload.answers) || payload.answers.length !== open.questions.length) return undefined;

  const answers: Answer[] = [];
  const indexes = new Set<number>();
  for (const raw of payload.answers) {
    if (!raw || typeof raw !== "object") return undefined;
    const entry = raw as Record<string, unknown>;
    if (!Number.isInteger(entry.questionIndex)) return undefined;
    const questionIndex = entry.questionIndex as number;
    const question = open.questions[questionIndex];
    if (!question || indexes.has(questionIndex)) return undefined;
    indexes.add(questionIndex);
    const optionIndexes = entry.optionIndexes;
    const text = entry.text;
    if (optionIndexes !== undefined && (!Array.isArray(optionIndexes)
      || optionIndexes.some((item) => !Number.isInteger(item) || item < 0 || item >= question.options.length))) return undefined;
    if (text !== undefined && (typeof text !== "string" || text.trim().length === 0)) return undefined;
    if (!question.multiSelect && ((Array.isArray(optionIndexes) && optionIndexes.length !== 1) || (text !== undefined && optionIndexes !== undefined))) return undefined;
    const selectedIndexes = Array.isArray(optionIndexes) ? optionIndexes as number[] : [];
    if (new Set(selectedIndexes).size !== selectedIndexes.length) return undefined;

    let answer: Answer;
    if (question.multiSelect) {
      answer = {
        questionIndex,
        question: question.question,
        kind: "multi",
        selected: selectedIndexes.map((item) => question.options[item]?.label ?? "").filter(Boolean),
        answer: typeof text === "string" ? text : null,
      };
    } else if (typeof text === "string") {
      answer = { questionIndex, question: question.question, kind: "custom", answer: text };
    } else {
      answer = normalizeSingleAnswer(question, questionIndex, selectedIndexes[0] ?? -1);
      if (selectedIndexes[0] === undefined) return undefined;
    }
    if (typeof entry.notes === "string" && entry.notes.trim()) answer.notes = entry.notes;
    answers.push(answer);
  }
  if (indexes.size !== open.questions.length) return undefined;
  return {
    answers,
    cancelled: false,
    ...(typeof payload.globalNote === "string" && payload.globalNote.trim() ? { globalNote: payload.globalNote } : {}),
  };
}

export default function pengusQuestions(pi: ExtensionAPI): void {
  pi.events.on(ANSWER_EVENT, (raw) => handleInboundAnswer(pi, raw));
  pi.on("before_agent_start", (_event, ctx) => {
    if (ctx.hasUI) return;
    const active = pi.getActiveTools();
    if (active.includes(TOOL_NAME)) pi.setActiveTools(active.filter((tool) => tool !== TOOL_NAME));
  });
  pi.registerTool({
    name: TOOL_NAME,
    label: "Ask User Question",
    exposure: "model-only",
    description: TOOL_DESCRIPTION,
    promptSnippet: "Ask the user structured questions when requirements need clarification.",
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: QuestionParamsSchema,
    prepareArguments: prepareQuestionArguments,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const typed = normalizeQuestionParams(params as Params);
      const validation = validateQuestionnaire(typed);
      if (validation) {
        return buildToolResult(validation.message, {
          answers: [],
          cancelled: true,
          error: validation.error,
        });
      }
      if (!ctx.hasUI) {
        return buildToolResult("Error: The current Pi host does not provide an interactive question dialog", {
          answers: [],
          cancelled: true,
          error: "no_ui",
        });
      }

      const mode = (ctx as ExtensionContext & { mode?: string }).mode === "rpc" ? "rpc" : "tui";
      const open: OpenQuestion = { toolCallId, questions: typed.questions, mode, signal };
      openQuestions.set(toolCallId, open);
      pi.events.emit(PROMPT_EVENT, {
        toolCallId,
        questions: typed.questions.map((question) => ({
          question: question.question,
          header: question.header,
          multiSelect: question.multiSelect === true,
          options: question.options.map((option) => ({
            label: option.label,
            description: option.description,
            hasPreview: Boolean(option.preview),
          })),
        })),
      });
      pi.events.emit(BLOCKED_EVENT, { active: true, toolCallId });
      ctx.ui.setStatus("pengus-question", "Waiting for your answer");

      try {
        let result: Result;
        if (mode === "rpc") {
          open.mode = "rpc";
          result = await runRpcQuestionnaire(ctx, typed, open);
        } else {
          open.finish = undefined;
          result = await runTuiQuestionnaire(ctx, typed, open);
        }
        return buildQuestionnaireResponse(result, typed);
      } finally {
        openQuestions.delete(toolCallId);
        open.finish = undefined;
        ctx.ui.setStatus("pengus-question", undefined);
        pi.events.emit(BLOCKED_EVENT, { active: false, toolCallId });
      }
    },
  });
}

function handleInboundAnswer(pi: ExtensionAPI, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const payload = raw as InboundAnswer;
  const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined;
  const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
  const open = toolCallId ? openQuestions.get(toolCallId) : undefined;
  if (!open) {
    pi.events.emit(ANSWER_RESULT_EVENT, {
      ok: false,
      code: "not_found",
      reason: "No open questionnaire matches this toolCallId",
      ...(requestId ? { requestId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
    });
    return;
  }
  if (open.mode === "rpc") {
    pi.events.emit(ANSWER_RESULT_EVENT, {
      ok: false,
      code: "unsupported_host",
      reason: "This host is presenting the questionnaire through RPC dialogs",
      ...(requestId ? { requestId } : {}),
      toolCallId,
    });
    return;
  }
  const result = validateInboundAnswer(open, payload);
  if (!result) {
    pi.events.emit(ANSWER_RESULT_EVENT, {
      ok: false,
      code: "invalid_answer",
      reason: "Answers must cover every question using valid option indexes or text",
      ...(requestId ? { requestId } : {}),
      toolCallId,
    });
    return;
  }
  if (open.result) {
    pi.events.emit(ANSWER_RESULT_EVENT, {
      ok: false,
      code: "invalid_answer",
      reason: "A response has already settled this questionnaire",
      ...(requestId ? { requestId } : {}),
      toolCallId,
    });
    return;
  }
  open.result = result;
  open.finish?.(result);
  pi.events.emit(ANSWER_RESULT_EVENT, {
    ok: true,
    ...(requestId ? { requestId } : {}),
    toolCallId,
  });
}

async function runRpcQuestionnaire(ctx: ExtensionContext, params: Params, open: OpenQuestion): Promise<Result> {
  const answers: Answer[] = [];
  const dialogOptions = { signal: open.signal };
  for (const [questionIndex, question] of params.questions.entries()) {
    const title = `[${question.header}] ${question.question}`;
    const options = question.options.map((option) => {
      const description = option.preview
        ? `${option.description} · Preview: ${option.preview.replace(/\s+/g, " ").slice(0, 160)}`
        : option.description;
      return `${option.label} — ${description}`;
    });
    const selected = new Set<number>();
    const doneIndex = options.length + 1;
    let custom: string | null = null;
    while (!open.signal?.aborted) {
      let choices: string[];
      if (question.multiSelect) {
        choices = options.map((option, index) => `${selected.has(index) ? "[x]" : "[ ]"} ${option}`);
        choices.push("Type something.", "Done");
      } else {
        choices = [...options, "Type something."];
      }
      const choice = await ctx.ui.select(title, choices, dialogOptions);
      const index = choice === undefined ? -1 : choices.indexOf(choice);
      if (index < 0) return { answers, cancelled: true };
      if (index === doneIndex) break;
      if (index === options.length) {
        const text = await ctx.ui.input(`[${question.header}] ${question.question}\n\nYour answer`, undefined, dialogOptions);
        if (text === undefined) return { answers, cancelled: true };
        custom = text;
        if (question.multiSelect) continue;
        answers.push({ questionIndex, question: question.question, kind: "custom", answer: text });
        break;
      }
      if (!question.multiSelect) {
        answers.push(normalizeSingleAnswer(question, questionIndex, index));
        break;
      }
      if (selected.has(index)) selected.delete(index);
      else selected.add(index);
    }
    if (open.signal?.aborted) return { answers, cancelled: true };
    if (question.multiSelect && (selected.size > 0 || custom !== null)) {
      answers.push({
        questionIndex,
        question: question.question,
        kind: "multi",
        selected: question.options.flatMap((option, index) => selected.has(index) ? [option.label] : []),
        answer: custom,
      });
    }
  }
  return { answers, cancelled: false };
}

function runTuiQuestionnaire(ctx: ExtensionContext, params: Params, open: OpenQuestion): Promise<Result> {
  return ctx.ui.custom<Result>((tui, theme, keybindings, done) => {
    let settled = false;
    let abortListener: (() => void) | undefined;
    const finishOnce = (result: Result) => {
      if (settled) return;
      settled = true;
      open.result ??= result;
      if (abortListener) open.signal?.removeEventListener("abort", abortListener);
      done(open.result);
    };
    const view = new QuestionView(tui, theme, keybindings, params, finishOnce);
    open.finish = finishOnce;
    if (open.result) finishOnce(open.result);
    if (open.signal?.aborted) {
      finishOnce({ answers: [], cancelled: true });
    } else if (open.signal) {
      abortListener = () => finishOnce({ answers: [], cancelled: true });
      open.signal.addEventListener("abort", abortListener, { once: true });
    }
    return view;
  }, {
    // Centered modal above the viewport: the questionnaire gets the screen
    // instead of the compositor dock, and the transcript stays visible.
    overlay: true,
    overlayOptions: MODAL_OPTIONS,
    blocked: { kind: "question", message: "Waiting for an answer to a question" },
  }).then((result) => result ?? { answers: [], cancelled: true });
}

class QuestionView implements Component {
  readonly [SHELL_MODAL] = true;
  private readonly lists: SelectList[];
  private readonly answers = new Map<number, Answer>();
  private readonly multiSelections = new Map<number, Set<number>>();
  private readonly notes = new Map<number, string>();
  private readonly editor: CustomEditor;
  private activeQuestion = 0;
  private review = false;
  private editorMode: "custom" | "note" | "global" | undefined;
  private activeListOffset = 0;
  private readonly itemsByQuestion: Array<Array<{ value: string; label: string; description?: string }>> = [];
  private rowHits: Array<{ start: number; end: number; value: string }> = [];
  private bodyOffset = 0;
  private bodyHeight = 0;
  private bodyOverflow = 0;
  private manualScroll = false;
  private viewKey = "";
  private readonly markdownTheme = getMarkdownTheme();
  private readonly previews = new Map<string, Markdown>();
  private result?: Result;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: ConstructorParameters<typeof CustomEditor>[2],
    private readonly params: Params,
    private readonly done: (result: Result) => void,
  ) {
    const editorTheme: EditorTheme = {
      borderColor: (line) => this.theme.fg("borderMuted", line),
      selectList: {
        selectedPrefix: (text) => this.theme.fg("accent", text),
        selectedText: (text) => this.theme.fg("accent", text),
        description: (text) => this.theme.fg("dim", text),
        scrollInfo: (text) => this.theme.fg("dim", text),
        noMatch: (text) => this.theme.fg("dim", text),
      },
    };
    this.editor = new CustomEditor(tui, editorTheme, keybindings, { paddingX: 1, embedWorkingStatus: false });
    this.editor.onSubmit = (text) => this.commitEditor(text);
    this.editor.onEscape = () => this.closeEditor();
    this.lists = params.questions.map((question, index) => this.createList(question, new Set(), index));
  }

  get focused(): boolean { return this.editor.focused; }
  set focused(value: boolean) { this.editor.focused = value; }

  private createList(question: Question, selected: Set<number>, questionIndex: number): SelectList {
    const items = [
      ...question.options.map((option, index) => {
        let marker = "";
        if (question.multiSelect) marker = selected.has(index) ? "✓" : "○";
        return {
          value: `option:${index}`,
          label: `${marker} ${option.label}`.trim(),
          description: option.description,
        };
      }),
      {
        value: CUSTOM_VALUE,
        label: "Type a custom answer",
      },
    ];
    this.itemsByQuestion[questionIndex] = items;
    const list = new SelectList(items, 6, {
      selectedPrefix: (text) => this.theme.fg("accent", text),
      selectedText: (text) => this.theme.fg("accent", text),
      description: (text) => this.theme.fg("dim", text),
      scrollInfo: (text) => this.theme.fg("dim", text),
      noMatch: (text) => this.theme.fg("dim", text),
    });
    list.onSelectionChange = (item) => {
      this.activeListOffset = items.findIndex((candidate) => candidate.value === item.value);
      this.tui.requestRender();
    };
    return list;
  }

  finish(result: Result): void {
    if (this.result) return;
    this.result = result;
    this.done(result);
  }

  render(width: number): readonly string[] {
    const lineLimit = modalHeight(this.tui.terminal.rows);
    this.rowHits = [];
    const lines: string[] = [];
    lines.push(this.paint("", width));
    if (this.editorMode) {
      lines.push(...this.renderEditor(width));
    } else if (this.review) {
      lines.push(...this.renderReview(width));
    } else {
      lines.push(...this.renderQuestion(width));
    }
    let footer: string;
    if (this.editorMode) footer = "enter save  ·  esc back";
    else if (this.review) footer = "enter submit  ·  n global note  ·  tab questions  ·  esc cancel";
    else footer = `${this.params.questions[this.activeQuestion]?.multiSelect ? "space toggle  ·  " : ""}enter choose  ·  tab next  ·  n notes  ·  esc cancel`;
    const title = `ASK  ${this.review ? "Review" : `${this.activeQuestion + 1}/${this.params.questions.length}  ${this.params.questions[this.activeQuestion]?.header ?? ""}`}`;
    const viewKey = this.editorMode ?? (this.review ? "review" : String(this.activeQuestion));
    if (this.viewKey !== viewKey) {
      this.viewKey = viewKey;
      this.bodyOffset = 0;
      this.manualScroll = false;
    }
    this.bodyHeight = Math.max(0, lineLimit - 3);
    this.bodyOverflow = Math.max(0, lines.length - this.bodyHeight);
    const selected = this.lists[this.activeQuestion]?.getSelectedItem()?.value;
    const selectedRow = this.rowHits.find((hit) => hit.value === selected);
    const anchor = this.editorMode ? lines.findIndex((line) => line.includes(CURSOR_MARKER))
      : selectedRow ? selectedRow.start + 1 : -1;
    if (!this.manualScroll && anchor >= 0 && this.bodyHeight > 0) {
      this.bodyOffset = Math.max(anchor - this.bodyHeight + 1, Math.min(this.bodyOffset, anchor));
    }
    this.bodyOffset = Math.max(0, Math.min(this.bodyOffset, this.bodyOverflow));
    const body = lines.slice(this.bodyOffset, this.bodyOffset + this.bodyHeight);
    this.bodyHeight = body.length;
    if (lineLimit > 2) body.push(this.paint(footer, width, "footer"));
    return this.box(title, body, width).slice(0, lineLimit);
  }

  /** The modal chrome: title in the top border, tinted fill between the sides. */
  private box(title: string, rows: string[], width: number): string[] {
    const theme = this.theme;
    const edge = (text: string) => theme.fg("borderAccent", text);
    if (width < 2) return [truncateToWidth(title, width, "")];
    const titleText = truncateToWidth(` ${title} `, width - 2, "…");
    const out: string[] = [
      edge("┌") + theme.fg("text", theme.bold(titleText))
        + edge("─".repeat(width - 2 - visibleWidth(titleText))) + edge("┐"),
    ];
    for (const row of rows) out.push(edge("│") + row + edge("│"));
    out.push(edge("└") + edge("─".repeat(Math.max(0, width - 2))) + edge("┘"));
    return out;
  }

  private renderQuestion(width: number): string[] {
    const question = this.params.questions[this.activeQuestion];
    if (!question) return [];
    const innerWidth = Math.max(1, width - 4);
    const questionLines = wrapTextWithAnsi(this.theme.fg("text", question.question), Math.max(1, innerWidth - 2));
    const rows = [...questionLines.map((line) => this.paint(`  ${line}`, width))];
    rows.push(this.paint("", width));

    const list = this.lists[this.activeQuestion];
    const selected = list?.getSelectedItem();
    const preview = selected?.value.startsWith("option:")
      ? question.options[Number(selected.value.slice("option:".length))]?.preview
      : undefined;
    // Own thing instead of SelectList's same-line descriptions: every option
    // gets a label row and its description wrapped beneath, so nothing can
    // be cut at the right edge however long the text is.
    for (const item of this.itemsByQuestion[this.activeQuestion] ?? []) {
      const isSelected = selected?.value === item.value;
      const start = rows.length;
      for (const [index, line] of wrapTextWithAnsi(item.label, Math.max(1, innerWidth - 3)).entries()) {
        const prefix = isSelected && index === 0 ? "→  " : "   ";
        rows.push(this.paint(prefix + line, width, isSelected ? "selected" : "normal"));
      }
      if (item.description) {
        rows.push(...wrapTextWithAnsi(this.theme.fg("dim", item.description), Math.max(1, innerWidth - 5))
          .map((line) => this.paint(`     ${line}`, width, "caption")));
      }
      this.rowHits.push({ start, end: rows.length, value: item.value });
    }
    if (preview) {
      rows.push(this.paint("", width));
      rows.push(this.paint("Preview", width, "caption"));
      let markdown = this.previews.get(preview);
      if (markdown === undefined) {
        markdown = new Markdown(preview, 0, 0, this.markdownTheme, { color: (text) => this.theme.fg("text", text) });
        this.previews.set(preview, markdown);
      }
      rows.push(...markdown.render(Math.max(1, innerWidth - 2)).map((line) => this.paint(`  ${line}`, width)));
    }
    const note = this.notes.get(this.activeQuestion);
    if (note) rows.push(this.paint(`  Note saved  ·  ${truncateToWidth(note.replace(/\s+/g, " "), Math.max(0, innerWidth - 18), "…")}`, width, "caption"));
    return rows;
  }

  private renderReview(width: number): string[] {
    const rows: string[] = [this.paint("Review your answers", width, "section")];
    for (const [index, question] of this.params.questions.entries()) {
      const answer = this.answers.get(index);
      const value = answer ? formatAnswer(answer) : "Not answered";
      rows.push(this.paint(`  ${question.header}  ·  ${truncateToWidth(value, Math.max(0, width - 20), "…")}`, width));
    }
    const missing = this.params.questions.filter((_, index) => !this.answers.has(index)).length;
    rows.push(this.paint("", width));
    let status: string;
    let statusStyle: "warning" | "caption";
    if (missing > 0) {
      status = `Submitting leaves ${missing} question${missing === 1 ? "" : "s"} unanswered.`;
      statusStyle = "warning";
    } else {
      status = "All questions answered.";
      statusStyle = "caption";
    }
    rows.push(this.paint(status, width, statusStyle));
    if (this.globalNote) rows.push(this.paint(`Global note saved  ·  ${truncateToWidth(this.globalNote.replace(/\s+/g, " "), Math.max(0, width - 22), "…")}`, width, "caption"));
    rows.push(this.paint("", width));
    rows.push(this.paint("Submit answers", width, "selected"));
    return rows;
  }

  private globalNote = "";

  private renderEditor(width: number): string[] {
    let label = "Note for this answer";
    if (this.editorMode === "custom") label = "Your answer";
    else if (this.editorMode === "global") label = "Note for the whole questionnaire";
    const rows = [this.paint(label, width, "section")];
    rows.push(...this.editor.render(Math.max(1, width - 6)).map((line) => this.paint(`  ${line}`, width)));
    return rows;
  }

  private commitEditor(text: string): void {
    const mode = this.editorMode;
    this.editorMode = undefined;
    if (mode === "custom") {
      const question = this.params.questions[this.activeQuestion];
      if (question) {
        const previous = this.multiSelections.get(this.activeQuestion) ?? new Set<number>();
        if (question.multiSelect) {
          this.answers.set(this.activeQuestion, {
            questionIndex: this.activeQuestion,
            question: question.question,
            kind: "multi",
            selected: [...previous].sort((a, b) => a - b).map((index) => question.options[index]?.label ?? "").filter(Boolean),
            answer: text.trim() ? text : null,
            ...(this.notes.get(this.activeQuestion) ? { notes: this.notes.get(this.activeQuestion) } : {}),
          });
        } else {
          this.answers.set(this.activeQuestion, {
            questionIndex: this.activeQuestion,
            question: question.question,
            kind: "custom",
            answer: text.trim() ? text : null,
            ...(this.notes.get(this.activeQuestion) ? { notes: this.notes.get(this.activeQuestion) } : {}),
          });
        }
        this.advance();
      }
    } else if (mode === "note") {
      this.notes.set(this.activeQuestion, text);
      const existing = this.answers.get(this.activeQuestion);
      if (existing) existing.notes = text.trim() ? text : undefined;
    } else if (mode === "global") {
      this.globalNote = text;
    }
    this.tui.requestRender();
  }

  private openEditor(mode: "custom" | "note" | "global"): void {
    this.editorMode = mode;
    let text = "";
    if (mode === "note") text = this.notes.get(this.activeQuestion) ?? "";
    else if (mode === "global") text = this.globalNote;
    this.editor.setText(text);
    this.tui.requestRender();
  }

  private closeEditor(): void {
    this.editorMode = undefined;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.result) return;
    this.manualScroll = false;
    if (this.editorMode) {
      this.editor.handleInput(data);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.finish({
        answers: [...this.answers.values()].sort((a, b) => a.questionIndex - b.questionIndex),
        cancelled: true,
        ...(this.globalNote.trim() ? { globalNote: this.globalNote } : {}),
      });
      return;
    }
    if (this.review) {
      if (this.keybindings.matches(data, "tui.select.confirm")) {
        this.finish({
          answers: [...this.answers.values()].sort((a, b) => a.questionIndex - b.questionIndex),
          cancelled: false,
          ...(this.globalNote.trim() ? { globalNote: this.globalNote } : {}),
        });
        return;
      }
      if (data === "n") {
        this.openEditor("global");
        return;
      }
      if (data === "q" || this.keybindings.matches(data, "tui.input.tab")) {
        this.review = false;
        this.activeQuestion = 0;
        this.tui.requestRender();
      }
      return;
    }

    if (data === "n") {
      this.openEditor("note");
      return;
    }
    if (data === "q" && this.activeQuestion === this.params.questions.length - 1) {
      this.review = true;
      this.tui.requestRender();
      return;
    }
    const question = this.params.questions[this.activeQuestion];
    const list = this.lists[this.activeQuestion];
    if (!question || !list) return;

    if (this.keybindings.matches(data, "tui.input.tab") || data === "\t") {
      this.advance();
      return;
    }
    if (data === "\u001b[Z") {
      this.activeQuestion = Math.max(0, this.activeQuestion - 1);
      this.tui.requestRender();
      return;
    }
    if (question.multiSelect && data === " ") {
      const selectedItem = list.getSelectedItem();
      if (selectedItem?.value.startsWith("option:")) {
        const index = Number(selectedItem.value.slice("option:".length));
        const selected = this.multiSelections.get(this.activeQuestion) ?? new Set<number>();
        if (selected.has(index)) selected.delete(index);
        else selected.add(index);
        this.multiSelections.set(this.activeQuestion, selected);
        const newList = this.createList(question, selected, this.activeQuestion);
        newList.setSelectedIndex(this.activeListOffset);
        this.lists[this.activeQuestion] = newList;
        this.tui.requestRender();
      }
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm")) {
      const selected = list.getSelectedItem();
      if (selected?.value === CUSTOM_VALUE) {
        this.openEditor("custom");
        return;
      }
      if (!selected?.value.startsWith("option:")) return;
      const index = Number(selected.value.slice("option:".length));
      if (question.multiSelect) {
        this.commitMultiAnswer();
      } else {
        this.storeAnswer(normalizeSingleAnswer(question, this.activeQuestion, index));
        this.advance();
      }
      return;
    }
    list.handleInput(data);
  }

  private commitMultiAnswer(): void {
    const question = this.params.questions[this.activeQuestion];
    if (!question) return;
    const selected = this.multiSelections.get(this.activeQuestion) ?? new Set<number>();
    this.answers.set(this.activeQuestion, {
      questionIndex: this.activeQuestion,
      question: question.question,
      kind: "multi",
      selected: [...selected].sort((a, b) => a - b).map((index) => question.options[index]?.label ?? "").filter(Boolean),
      answer: null,
      ...(this.notes.get(this.activeQuestion)?.trim() ? { notes: this.notes.get(this.activeQuestion) } : {}),
    });
    this.advance();
  }

  private storeAnswer(answer: Answer): void {
    const note = this.notes.get(answer.questionIndex);
    if (note?.trim()) answer.notes = note;
    this.answers.set(answer.questionIndex, answer);
  }

  private advance(): void {
    if (this.activeQuestion + 1 < this.params.questions.length) {
      this.activeQuestion += 1;
    } else {
      this.review = true;
    }
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel" && event.wheelDelta && this.bodyOverflow > 0 && !this.editorMode) {
      this.manualScroll = true;
      this.bodyOffset = Math.max(0, Math.min(this.bodyOverflow, this.bodyOffset + event.wheelDelta));
      return { handled: true, render: true };
    }
    if (event.y < 1 || event.y > this.bodyHeight) return undefined;
    const bodyRow = event.y - 1 + this.bodyOffset;
    if (this.editorMode) {
      if (bodyRow < 2) return undefined;
      return this.editor.handleMouse({
        ...event, x: Math.max(0, event.x - 4), y: bodyRow - 2, width: Math.max(1, event.width - 6),
      });
    }
    if (this.review) return undefined;
    const list = this.lists[this.activeQuestion];
    if (!list) return undefined;
    const question = this.params.questions[this.activeQuestion];
    if (!question) return undefined;
    // The body begins with a padding row before the question.
    const hit = this.rowHits.find((row) => bodyRow >= row.start + 1 && bodyRow < row.end + 1);
    if (!hit) return undefined;
    if (event.type !== "click") return { handled: true, render: false };
    const index = this.itemsByQuestion[this.activeQuestion]?.findIndex((item) => item.value === hit.value) ?? -1;
    if (index >= 0) list.setSelectedIndex(index);
    if (question.multiSelect && hit.value.startsWith("option:")) {
      const selections = this.multiSelections.get(this.activeQuestion) ?? new Set<number>();
      if (selections.has(index)) selections.delete(index);
      else selections.add(index);
      this.multiSelections.set(this.activeQuestion, selections);
      const next = this.createList(question, selections, this.activeQuestion);
      next.setSelectedIndex(index);
      this.lists[this.activeQuestion] = next;
      this.tui.requestRender();
    } else if (hit.value === CUSTOM_VALUE) {
      this.openEditor("custom");
    } else if (hit.value.startsWith("option:")) {
      this.storeAnswer(normalizeSingleAnswer(question, this.activeQuestion, index));
      this.advance();
    }
    return { handled: true, render: true };
  }

  invalidate(): void {
    this.editor.invalidate();
    for (const preview of this.previews.values()) preview.invalidate();
  }

  private paint(text: string, width: number, style: "title" | "section" | "footer" | "warning" | "selected" | "caption" | "normal" = "normal"): string {
    let value = text;
    if (style === "title") value = this.theme.fg("text", this.theme.bold(text));
    else if (style === "section") value = this.theme.fg("accent", this.theme.bold(text));
    else if (style === "footer") value = this.theme.fg("dim", text);
    else if (style === "warning") value = this.theme.fg("warning", text);
    else if (style === "selected") value = this.theme.fg("accent", this.theme.bold(text));
    else if (style === "caption") value = this.theme.fg("muted", text);
    else value = this.theme.fg("text", text);
    // The box owns the border and one padding column per side; paint fills
    // what is left between them.
    const fillWidth = Math.max(0, width - 2);
    const pad = fillWidth >= 2 ? " " : "";
    const { userMessageBg, accent } = this.theme.colors;
    const bg = backgroundAnsi(mixColors(userMessageBg, accent, style === "selected" ? 0.16 : 0.04), this.theme.getColorMode());
    const clipped = truncateToWidth(value, fillWidth - 2 * pad.length, "…", true);
    return bg + pad + fillAnsiResets(clipped, bg) + pad + "\x1b[49m";
  }
}

function fillAnsiResets(text: string, background: string): string {
  return text.replace(/\x1b\[(?:0?|49)m/g, (reset) => reset + background);
}
