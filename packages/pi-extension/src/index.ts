// Sole public entry point for the pi extension factory and its dependency-injection interface.
// pi loads extension.ts from the manifest; repository callers get the same default factory and createExtension here,
// plus the structural types PiContext, PiLike, PiEvents and PiHandler, which tests use to type their fake pi.
// Re-exports only: nothing is started or read. See extension.ts for behavior and side effects.
export type { PiContext, PiEvents, PiHandler, PiLike } from "./extension.ts";
export { createExtension, default } from "./extension.ts";
