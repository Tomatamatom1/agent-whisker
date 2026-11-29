// agent-whisker mod for the Herdr app
// Herdr's agent-whisker mod: a dialog showing this device's local agent-whisker status.
// Keep the marker as the first line: the installer uses it to recognize its own mod directory.
// This file only wires focus, commands, status.js rows and Refresh/Close buttons.
// Keep command selection, result classification and row/tone decisions in status.js: app-only imports
// cannot load in Node, so tests can only check this file statically.
// Open with mod.open and { "name": "agent-whisker" }. mod.json's place: none prevents docking;
// overlay permits a 560×360 dialog. No key binding is prescribed.
// Import only gpui-kit, gpui-base, herdr and ./status.js; no Node APIs, timers or top-level await.
// Run async work inside cx.spawn. Never retain cx for later; each callback uses its own context.
// Fetch on open and Refresh, never poll: each redraw repaints the entire window.
// While loading show one row and ignore Refresh. In checking() mode, skip file reads/exec and
// render status.js SAMPLE through the real rendering path instead.

import { h_flex, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import { checking, closeOverlay, exec, focused, home, props, readTextFile, spaces, theme } from "herdr";
import { callOf, linesOf, outcomeOf, SAMPLE } from "./status.js";

/** Loading result, with the same { outcome, project } shape as fetched data so rendering needs one path. */
const LOADING = Object.freeze({ outcome: Object.freeze({ kind: "loading" }), project: "none" });

/**
 * Format Unix milliseconds as local HH:MM:SS for linesOf's timeOf.
 * Use the device's local clock for the dialog; tests supply a fake formatter.
 */
function clock(ms) {
  const at = new Date(ms);
  return [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** Map tones to theme colors only: normal = foreground, warn = ansi3, error = ansi1. */
function toneColor(t, tone) {
  if (tone === "error") return t.ansi1;
  if (tone === "warn") return t.ansi3;
  return t.foreground;
}

/**
 * Fetch once and return outcomeOf's result. Never rejects: classify every rejected call.
 * Read the wrapper first; null means missing, with no exec. Otherwise use callOf's arguments
 * and timeout. Pass cwd through --cwd, not exec's cwd option. Treat readTextFile rejection as no response too.
 */
async function fetchOutcome(call) {
  let wrapperText;
  try {
    wrapperText = await readTextFile(call.wrapper);
  } catch (rejection) {
    return outcomeOf({ rejection });
  }
  if (wrapperText === null) return outcomeOf({ wrapperText });
  try {
    const result = await exec(call.command, call.args, { timeout: call.timeoutMs });
    return outcomeOf({ wrapperText, result });
  } catch (rejection) {
    return outcomeOf({ wrapperText, rejection });
  }
}

/**
 * Dialog instance, created per open. init runs once; render reruns on cx.notify, theme or live-data changes.
 * this.shown holds { outcome, project }: LOADING, fetched result or SAMPLE during checks.
 * this.busy marks an in-flight fetch and suppresses additional Refresh clicks.
 */
export default class AgentWhiskerStatus extends View {
  init(_props, cx) {
    this.busy = false;
    this.shown = LOADING;
    if (checking()) {
      // Checks render fixed data without commands/files, so installer checks never run agent-whisker as a side effect.
      this.shown = SAMPLE;
      return;
    }
    this.start(cx);
  }

  /**
   * Start a fetch unless one is active; return true if started. Snapshot focus/spaces synchronously
   * for callOf, then await only inside cx.spawn, using that task's cx to redraw. Do not notify here:
   * init cannot call cx.notify; the Refresh event callback does so itself.
   */
  start(cx) {
    if (this.busy) return false;
    this.busy = true;
    this.shown = LOADING;
    const call = callOf({ home: home(), focus: focused(), spaces: spaces() });
    cx.spawn(async (cx) => {
      let outcome;
      try {
        outcome = await fetchOutcome(call);
      } catch (rejection) {
        // fetchOutcome never rejects, but reset busy even on unexpected errors so Refresh cannot stay disabled forever.
        outcome = outcomeOf({ rejection });
      }
      this.shown = { outcome, project: call.project };
      this.busy = false;
      cx.notify();
    });
    return true;
  }

  /** Refresh: redraw immediately on starting a fetch to show loading; ignore clicks during a fetch. */
  refresh(cx) {
    if (this.start(cx)) cx.notify();
  }

  /**
   * Render title, status.js label/value rows and two bottom buttons. Use theme names: muted labels,
   * tone-based values, popover background, raised/input/hover/solid/solid_foreground buttons and dim
   * subtitle, following the built-in machine-add. The middle scrolls for long/many rows; buttons stay at the bottom.
   */
  render() {
    const t = theme();
    const lines = linesOf(this.shown.outcome, { project: this.shown.project, timeOf: clock });
    return v_flex()
      .id("agent-whisker")
      .size_full()
      .min_h(0)
      .p(18)
      .gap(14)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(
        h_flex()
          .items_center()
          .gap(10)
          .child(div().text_size(15).font_semibold().child("agent-whisker"))
          .child(div().text_size(12).text_color(t.dim).child("Status on this device")),
      )
      .child(
        v_flex()
          .id("agent-whisker-lines")
          .flex_1()
          .min_h(0)
          .gap(8)
          .overflow_y_scroll()
          .children(
            lines.map((line) =>
              h_flex()
                .items_start()
                .gap(12)
                .child(div().w(72).flex_none().text_size(12.5).text_color(t.muted).child(line.label))
                .child(div().flex_1().min_w(0).text_size(12.5).text_color(toneColor(t, line.tone)).child(line.value)),
            ),
          ),
      )
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(
            div()
              .id("agent-whisker-refresh")
              .h(30)
              .px(14)
              .flex()
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(t.input)
              .bg(t.raised)
              .text_size(12.5)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .when(this.busy, (el) => el.opacity(0.4))
              .on_click((_e, cx) => this.refresh(cx))
              .child("Refresh"),
          )
          .child(
            div()
              .id("agent-whisker-close")
              .h(30)
              .px(14)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12.5)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click(() => closeOverlay(props().overlay))
              .child("Close"),
          ),
      );
  }
}
