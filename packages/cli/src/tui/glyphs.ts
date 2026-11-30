// The interface's symbol language, the same as the desktop interface's: shapes carry the meaning, colour only
// repeats it. ◆ ok/met, ◇ needs review or a missing red baseline, ⊘ void (or kept out), ✕ not met; ◯ open tier
// (may reach a cloud model), ◎ personal (stays on this machine), ● hidden. Without UTF-8 (or with
// AGENT_WHISKER_TUI_ASCII=1) each has an ASCII stand-in, and no private-use (Nerd Font) character is ever used.

export type Glyphs = {
  met: string;
  review: string;
  void: string;
  notMet: string;
  none: string;
  open: string;
  personal: string;
  hidden: string;
  cursor: string;
  hline: string;
  vline: string;
  cross: string;
  arrow: string;
  quote: string;
  more: string;
  ok: string;
  fail: string;
  busy: string;
  paused: string;
  link: string;
  prompt: string;
  bar: string;
  barEmpty: string;
  branch: string;
};

const UNICODE: Glyphs = {
  met: "◆",
  review: "◇",
  void: "⊘",
  notMet: "✕",
  none: "·",
  open: "◯",
  personal: "◎",
  hidden: "●",
  cursor: "▸",
  hline: "─",
  vline: "│",
  cross: "┬",
  arrow: "──▶",
  quote: "│",
  more: "…",
  ok: "✓",
  fail: "✗",
  busy: "⟳",
  paused: "⏸",
  link: "↔",
  prompt: "❯",
  bar: "▓",
  barEmpty: "░",
  branch: "└",
};

const ASCII: Glyphs = {
  met: "#",
  review: "-",
  void: "/",
  notMet: "x",
  none: ".",
  open: "o",
  personal: "@",
  hidden: "*",
  cursor: ">",
  hline: "-",
  vline: "|",
  cross: "+",
  arrow: "-->",
  quote: "|",
  more: "...",
  ok: "+",
  fail: "!",
  busy: "~",
  paused: "=",
  link: "<>",
  prompt: ">",
  bar: "#",
  barEmpty: ".",
  branch: "`",
};

/** ASCII when AGENT_WHISKER_TUI_ASCII is 1 or the locale (LC_ALL, LC_CTYPE, LANG, first set) is not UTF-8. */
export function glyphsFor(env: Readonly<Record<string, string | undefined>>): Glyphs {
  if (env.AGENT_WHISKER_TUI_ASCII === "1") return ASCII;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (locale !== "" && !/utf-?8/iu.test(locale)) return ASCII;
  return UNICODE;
}
