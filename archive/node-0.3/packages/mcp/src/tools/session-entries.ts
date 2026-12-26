import { isoTime, type SessionItem } from "@agent-whisker/core";

/** child is the subagent session a task notification reports, for session_read. */
export function noticeOf(entry: { origin?: string; child?: string }): { origin?: string; child?: string } {
  if (entry.origin === undefined) return {};
  return { origin: entry.origin, ...(entry.child === undefined ? {} : { child: entry.child }) };
}

export type ShownItem = ReturnType<typeof shapeItem>;

/**
 * cut: true with bytes, the UTF-8 size of the whole text, when the budget shortened it; "retained" when the text was
 * already cut when the session was kept and its source did not give the rest.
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
