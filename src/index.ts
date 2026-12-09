// ============================================================
// llm-compactor — 公共 API
// ============================================================

export { Compactor } from "./compactor.js";
export { withCompaction } from "./integration.js";

export { approxTokens, messagesTokens, windowFor } from "./tokens.js";
export { parseSegments, validatePairing } from "./segment.js";
export { scoreSegments, signalHits, signalDensity, typeWeight, DEFAULT_WEIGHTS } from "./score.js";
export { decideTrigger, predictOverflow } from "./trigger.js";
export { applyTruncate, rankCandidates } from "./strategies.js";
export { extractSnapshot, mergeSnapshot, renderSnapshot, snapshotMessage, parseSummaryJSON } from "./snapshot.js";
export { EntryStore } from "./store.js";
export { collectProbes, runProbe } from "./probe.js";

export type {
  ChatMessage,
  Segment,
  Turn,
  SegmentKind,
  StateSnapshot,
  Strategy,
  StrategyLog,
  ProbeResult,
  CompactResult,
  CompactorEvent,
  CompactorStatus,
  CompactorConfig,
  Trigger,
  StoredEntry,
} from "./types.js";
