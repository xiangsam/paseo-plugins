export interface QuestionFormOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface QuestionFormItem {
  question: string;
  header: string;
  options: QuestionFormOption[];
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
  placeholder?: string;
  dismissLabel?: string;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  return typeof val === "string" ? val : undefined;
}

export interface PermissionMetaLike {
  id?: string;
  name?: string;
  kind?: string;
  input?: unknown;
}

/**
 * Returns true when a Paseo pending permission represents a structured
 * interactive user questionnaire (pi `ask_user_question`, Claude `AskUserQuestion`,
 * Codex `request_user_input`, or any `kind === "question"` / `{ questions: [...] }` payload).
 */
export function isStructuredQuestionPermission(
  perm: PermissionMetaLike | null | undefined,
): boolean {
  if (!perm) return false;
  if (perm.kind === "question") return true;
  const lowerName = (perm.name ?? "").trim().toLowerCase();
  if (
    lowerName === "ask_user_question" ||
    lowerName === "askuserquestion" ||
    lowerName === "request_user_input" ||
    lowerName.endsWith("__ask_user_question") ||
    lowerName.endsWith("_ask_user_question") ||
    lowerName.endsWith("__askuserquestion") ||
    lowerName.endsWith("__request_user_input")
  ) {
    return true;
  }
  return parseQuestionFormQuestions(perm.input) !== null;
}

/**
 * Checks whether an `agent.permission.before` hook event represents a structured
 * interactive question (checking both the hook's `request` payload and, as a
 * fallback, the matching entry in `pendingPermissions` on the refreshed snapshot).
 */
export function isStructuredQuestionPermissionEvent(
  request: PermissionMetaLike | null | undefined,
  pendingPermissions?: readonly PermissionMetaLike[] | null,
): boolean {
  if (isStructuredQuestionPermission(request)) return true;
  if (!request?.id || !pendingPermissions?.length) return false;
  const match = pendingPermissions.find((p) => p?.id === request.id);
  return isStructuredQuestionPermission(match);
}

/**
 * Parses Paseo's structured question permission input (kind === "question",
 * e.g. pi ask_user_question / Claude AskUserQuestion).
 */
export function parseQuestionFormQuestions(input: unknown): QuestionFormItem[] | null {
  if (!input || typeof input !== "object" || !("questions" in input)) return null;
  const rawList = (input as { questions?: unknown }).questions;
  if (!Array.isArray(rawList)) return null;

  const parsed: QuestionFormItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.question !== "string" || typeof rec.header !== "string") return null;
    if (!Array.isArray(rec.options)) return null;

    const options: QuestionFormOption[] = [];
    for (const rawOpt of rec.options) {
      if (!rawOpt || typeof rawOpt !== "object") return null;
      const opt = rawOpt as Record<string, unknown>;
      if (typeof opt.label !== "string") return null;
      options.push({
        label: opt.label,
        description: readOptionalString(opt, "description"),
        preview: readOptionalString(opt, "preview"),
      });
    }

    parsed.push({
      question: rec.question,
      header: rec.header,
      options,
      multiSelect: rec.multiSelect === true,
      allowOther: rec.allowOther === true || rec.isOther === true,
      allowEmpty: rec.allowEmpty === true,
      placeholder: readOptionalString(rec, "placeholder"),
      dismissLabel: readOptionalString(rec, "dismissLabel"),
    });
  }

  return parsed.length > 0 ? parsed : null;
}

export function isQuestionAnswered(
  q: QuestionFormItem,
  index: number,
  selectedByIndex: Record<number, Set<number>>,
  otherTextByIndex: Record<number, string>,
): boolean {
  const sel = selectedByIndex[index];
  if (sel && sel.size > 0) return true;
  const custom = otherTextByIndex[index]?.trim();
  if (custom && custom.length > 0) return true;
  return q.allowEmpty && q.options.length === 0;
}

export function areQuestionsAnswered(
  questions: readonly QuestionFormItem[] | null,
  selectedByIndex: Record<number, Set<number>>,
  otherTextByIndex: Record<number, string>,
): boolean {
  if (!questions || questions.length === 0) return false;
  return questions.every((q, i) => isQuestionAnswered(q, i, selectedByIndex, otherTextByIndex));
}

/**
 * Builds Paseo's expected answers map (Record<header, answerString>) matching
 * Paseo native QuestionFormCard's buildQuestionFormAnswers protocol.
 */
export function buildQuestionFormAnswers(
  questions: readonly QuestionFormItem[],
  selectedByIndex: Record<number, Set<number>>,
  otherTextByIndex: Record<number, string>,
): Record<string, string> {
  const answers: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const sel = selectedByIndex[i];
    const custom = otherTextByIndex[i]?.trim();
    const pickedLabels = sel
      ? Array.from(sel)
          .filter((idx) => idx >= 0 && idx < q.options.length)
          .sort((a, b) => a - b)
          .map((idx) => q.options[idx]!.label)
      : [];

    if (custom && custom.length > 0) {
      answers[q.header] = q.multiSelect ? [...pickedLabels, custom].join(", ") : custom;
      continue;
    }

    if (q.allowEmpty && q.options.length === 0) {
      answers[q.header] = "";
      continue;
    }

    if (pickedLabels.length > 0) {
      answers[q.header] = pickedLabels.join(", ");
    }
  }
  return answers;
}

export function shouldSubmitEmptyOnDismiss(questions: readonly QuestionFormItem[]): boolean {
  return questions.length > 0 && questions.every((q) => q.allowEmpty && q.options.length === 0);
}

export function resolveDismissLabel(
  questions: readonly QuestionFormItem[],
  fallback: string,
): string {
  return questions.find((q) => q.dismissLabel)?.dismissLabel ?? fallback;
}

export function buildQuestionSubmitResponse(
  rawInput: Record<string, unknown> | undefined,
  questions: readonly QuestionFormItem[],
  selectedByIndex: Record<number, Set<number>>,
  otherTextByIndex: Record<number, string>,
): { behavior: "allow"; updatedInput: Record<string, unknown> } {
  return {
    behavior: "allow",
    updatedInput: {
      ...(rawInput ?? {}),
      answers: buildQuestionFormAnswers(questions, selectedByIndex, otherTextByIndex),
    },
  };
}

export const ANSWERED_RECEIPT_TTL_MS = 8_000;

export interface TimedAnsweredReceipt {
  answeredAt: number;
}

/**
 * Drops answered permission / ask_user_question receipts older than `ttlMs` so
 * confirmation banners behave as short-lived toast receipts instead of sticking
 * permanently at the bottom of the chat timeline.
 */
export function pruneExpiredReceipts<T extends TimedAnsweredReceipt>(
  receipts: readonly T[],
  now = Date.now(),
  ttlMs = ANSWERED_RECEIPT_TTL_MS,
): T[] {
  if (receipts.length === 0) return [];
  return receipts.filter(
    (r) => Number.isFinite(r.answeredAt) && now - r.answeredAt < ttlMs,
  );
}

/**
 * Returns milliseconds until the earliest receipt expires, or `null` when empty.
 */
export function getNextReceiptExpiryDelayMs<T extends TimedAnsweredReceipt>(
  receipts: readonly T[],
  now = Date.now(),
  ttlMs = ANSWERED_RECEIPT_TTL_MS,
): number | null {
  if (receipts.length === 0) return null;
  let earliestRemaining = Infinity;
  for (const r of receipts) {
    if (!Number.isFinite(r.answeredAt)) return 0;
    const remaining = r.answeredAt + ttlMs - now;
    if (remaining < earliestRemaining) earliestRemaining = remaining;
  }
  if (!Number.isFinite(earliestRemaining)) return null;
  return Math.max(0, earliestRemaining);
}
