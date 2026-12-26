import type { HarnessEvent } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";

type Json = any;

export function cleanRefusalDiag(value: unknown, maxLen = 256): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return redactSecrets(value.trim()).slice(0, maxLen);
}

/** Claude Code injected an internal refusal-retry turn after the provider's safety
 * classifier stopped Response #1 (snake_case on stream-json stdout; camelCase fallback). */
export function claudeRefusedMessageId(obj: Json): string | null {
  return cleanRefusalDiag(obj?.refused_message_id) ?? cleanRefusalDiag(obj?.refusedMessageId);
}

export function isClaudeRefusalRetryFrame(obj: Json): boolean {
  return (
    obj?.type === "user" &&
    (obj.refusal_retry === true ||
      obj.refusalRetry === true ||
      claudeRefusedMessageId(obj) !== null)
  );
}

export function isClaudeRefusalResultFrame(obj: Json): boolean {
  return obj?.type === "result" && obj.stop_reason === "refusal";
}

export function claudeModelRefusalCategory(obj: Json): {
  matched: boolean;
  category: string | null;
} {
  if (
    obj?.type !== "system" ||
    (obj.subtype !== "model_refusal_no_fallback" && obj.subtype !== "model_refusal_fallback")
  )
    return { matched: false, category: null };
  return { matched: true, category: cleanRefusalDiag(obj.api_refusal_category) };
}

export function claudeAssistantRefusalCategory(obj: Json): {
  matched: boolean;
  category: string | null;
} {
  if (
    obj?.type !== "assistant" ||
    obj.parent_tool_use_id != null ||
    (obj.message?.stop_reason !== "refusal" && obj.message?.stop_details?.type !== "refusal")
  )
    return { matched: false, category: null };
  return { matched: true, category: cleanRefusalDiag(obj.message?.stop_details?.category) };
}

/** `system/model_refusal_no_fallback` or `model_refusal_fallback` observation event. */
export function claudeModelRefusalEvents(
  obj: Json,
  sessionId: string,
  ts: string,
): HarnessEvent[] | null {
  const { matched, category } = claudeModelRefusalCategory(obj);
  if (!matched) return null;
  const originalModel = cleanRefusalDiag(obj.original_model);
  const refusedUserUuid = cleanRefusalDiag(obj.refused_user_message_uuid);
  return [
    {
      type: "status",
      session_id: sessionId,
      ts,
      text:
        obj.subtype === "model_refusal_fallback"
          ? `Claude model refusal fallback${category ? ` (${category})` : ""}`
          : `Claude model refusal without fallback${category ? ` (${category})` : ""}`,
      payload: {
        code: obj.subtype,
        ...(category ? { refusal_category: category } : {}),
        ...(originalModel ? { original_model: originalModel } : {}),
        ...(refusedUserUuid ? { refused_user_message_uuid: refusedUserUuid } : {}),
      },
    },
  ];
}

/** `<synthetic>` assistant refusal frame kept as status diagnostic, never author prose. */
export function claudeSyntheticRefusalEvents(
  obj: Json,
  sessionId: string,
  ts: string,
): HarnessEvent[] | null {
  if (obj?.message?.model !== "<synthetic>") return null;
  const { matched, category } = claudeAssistantRefusalCategory(obj);
  if (!matched) return null;
  return [
    {
      type: "status",
      session_id: sessionId,
      ts,
      text: category ? `Claude synthetic refusal (${category})` : "Claude synthetic refusal",
      payload: {
        code: "claude_synthetic_refusal",
        ...(category ? { refusal_category: category } : {}),
      },
    },
  ];
}

/** Mid-run `user(refusal_retry)` observation (never fails a recovered coding run). */
export function claudeRefusalRetryEvents(
  obj: Json,
  sessionId: string,
  ts: string,
): HarnessEvent[] | null {
  if (!isClaudeRefusalRetryFrame(obj)) return null;
  const refusedId = claudeRefusedMessageId(obj);
  return [
    {
      type: "status",
      session_id: sessionId,
      ts,
      text: "Claude Code injected an internal refusal retry turn",
      payload: {
        code: "claude_refusal_retry",
        ...(refusedId ? { refused_message_id: refusedId } : {}),
      },
    },
  ];
}
