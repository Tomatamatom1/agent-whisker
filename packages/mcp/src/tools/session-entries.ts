// How a session's entry is shown in an answer: a session_read item (shapeItem, and its type ShownItem, which the
// library_read line of a session_read answer also reads) and the origin and child of a notice (noticeOf), which
// session_search's hits and the session line on library_search answers carry too. Pure.
import { isoTime, type SessionItem } from "@agent-whisker/core";

/**
 * `{ origin, child? }` when core gave origin (on a user entry no person typed task-notification, agent-message or
 * interrupt; or a program's summary) and child (the id of the
 * subagent session a notification reports, for session_read), else nothing. Pure.
 */
export function noticeOf(entry: { origin?: string; child?: string }): { origin?: string; child?: string } {
  if (entry.origin === undefined) return {};
  return { origin: entry.origin, ...(entry.child === undefined ? {} : { child: entry.child }) };
}

/** A session_read item as MCP shows it. */
export type ShownItem = ReturnType<typeof shapeItem>;

/**
 * Shape one item as { at?, who, origin?, child?, error?, time, text, cut?, bytes?, reduced? }; tool results omit at
 * unless kept as entries; origin, child, error and reduced appear only when core gave them (error on a result the
 * source marks as failed, origin on a notice, an agent's message, an interrupt marker or a program's summary, reduced
 * on a tool entry whose step its
 * program has since reduced). cut appears only on shortened text: true with bytes, the UTF-8 size of the whole text,
 * when the budget shortened it; "retained" when the text is whole as kept but was cut when the session was kept, and
 * its source did not give the rest.
 */
export function shapeItem(item: SessionItem): {
  at?: number;
  who: string;
  origin?: string;
  child?: string;
  error?: true;
  time: string;
  text: string;
  cut?: true | "retained";
  bytes?: number;
  reduced?: true;
} {
  return {
    ...(item.at === null ? {} : { at: item.at }),
    who: item.role,
    ...noticeOf(item),
    ...(item.error ? { error: true as const } : {}),
    time: isoTime(item.timeMs),
    text: item.text,
    ...(item.cut === false ? {} : { cut: item.cut }),
    ...(item.bytes === undefined ? {} : { bytes: item.bytes }),
    ...(item.reduced ? { reduced: true as const } : {}),
  };
}
