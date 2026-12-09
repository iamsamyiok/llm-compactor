// ============================================================
// llm-compactor types — 全部类型定义
// ============================================================

export type Trigger = "soft" | "hard" | "overflow" | "manual";

/** OpenAI 兼容消息(宽容形: 未知字段透传, 未知 role 归入 user 段) */
export interface ChatMessage {
  role: string;
  content?: string | null;
  tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  [k: string]: unknown;
}

/** 分段: 压缩的最小决策单元 */
export interface Segment {
  id: string;
  /** 覆盖的原始数组下标 */
  msgIndices: number[];
  kind: SegmentKind;
  tokens: number;
  /** 所属轮次序号(0 起, 末轮最大; 重算于距末尾) */
  turnIndex: number;
  score?: number;
}

export type SegmentKind = "system" | "user" | "assistant_text" | "tool_pair" | "tool_result";

/** 一轮 = user 起, 到下一个 user 前 */
export interface Turn {
  index: number;
  segs: Segment[];
  tokens: number;
}

export interface StateSnapshot {
  v: 1;
  facts: Array<{ id: string; text: string }>;
  decisions: Array<{ id: string; text: string }>;
  files: Array<{ id: string; path: string; op: "created" | "modified" | "read"; note?: string }>;
  todo: Array<{ id: string; text: string; done: boolean }>;
}

export type Strategy = "truncate" | "extract_truncate" | "summarize" | "evict" | "snapshot_only";

export interface StrategyLog {
  segId: string;
  type: SegmentKind;
  strategy: Strategy;
  tokensBefore: number;
  tokensAfter: number;
}

export interface ProbeResult {
  retained: number;
  total: number;
  passed: boolean;
}

export interface CompactResult {
  messages: ChatMessage[];
  compacted: boolean;
  trigger: Trigger;
  tokensBefore: number;
  tokensAfter: number;
  ratio: number;
  latencyMs: number;
  strategies: StrategyLog[];
  snapshot?: StateSnapshot;
  probe?: ProbeResult;
}

export type CompactorEvent =
  | { type: "compact_skipped"; reason: "below_threshold" | "debounce" | "low_saving" | "all_protected" | "empty"; detail?: string }
  | { type: "compact_started"; trigger: Trigger; tokensBefore: number }
  | { type: "segment_strategy"; segId: string; strategy: Strategy; tokensBefore: number; tokensAfter: number }
  | { type: "summary_called"; latencyMs: number; tokensIn: number }
  | { type: "evicted"; id: string; tokens: number }
  | { type: "snapshot_updated"; counts: { facts: number; decisions: number; files: number; todo: number } }
  | { type: "probe_result"; retained: number; total: number; passed: boolean }
  | { type: "compact_done"; ratio: number; tokensBefore: number; tokensAfter: number; latencyMs: number }
  | { type: "compact_rolled_back"; reason: string }
  | { type: "store_degraded"; reason: string };

export interface CompactorStatus {
  sessions: Array<{
    sessionKey: string;
    lastTokens: number;
    lastCompactAt: number;
    lastRatio: number;
    storeEntries: number;
    storeTokens: number;
  }>;
}

// ---- 配置 ----

export interface CompactorConfig {
  model?: string;
  windowTokens?: number;
  softThreshold?: number;
  hardThreshold?: number;
  protectedRecentTurns?: number;
  halfLifeTurns?: number;
  weights?: { recency?: number; type?: number; signal?: number; size?: number };
  minSavingPct?: number;
  minCompactIntervalMs?: number;
  maxResponseReserve?: number;
  storeDir?: string;
  sessionKey?: string;
  /** 用户自带摘要通道(与 shield 二选一; 返回的文本应为严格 JSON) */
  summarizer?: (prompt: string) => Promise<string>;
  /** llm-resilience 的 LLMShield 或任何 { chat({messages}) => {text} } 形状 */
  shield?: { chat: (req: { messages: Array<{ role: string; content: string }> }) => Promise<{ text: string }> };
  probe?: { enabled?: boolean; minRetained?: number };
  onEvent?: (e: CompactorEvent) => void;
}

// ---- 内部运行时 ----

export interface StoredEntry {
  id: string;
  ts: number;
  kind: "evict" | "summary_source";
  tokens: number;
  msgs: ChatMessage[];
}
