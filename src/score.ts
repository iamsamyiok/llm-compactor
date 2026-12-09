// ============================================================
// llm-compactor score — 重要性评分(时新性 × 类型 × 信号密度 × 大小)
// ============================================================

import type { Segment, ChatMessage } from "./types.js";

export interface Weights {
  recency: number;
  type: number;
  signal: number;
  size: number;
}

export const DEFAULT_WEIGHTS: Weights = { recency: 0.3, type: 0.3, signal: 0.25, size: 0.15 };

// ---- 信号正则族(大小写不敏感) ----
export const SIGNAL_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "error", re: /error|panic|exception|traceback|failed|失败|错误|异常|segmentation/i },
  { name: "path", re: /[A-Za-z]:\\[\w\\.-]+|\/(home|Users|tmp|var|etc|root|srv)\/[\w.\/-]+|\b[\w-]+\.(ts|js|mjs|cjs|py|rs|json|md|toml|yaml|txt|log)\b/ },
  { name: "number", re: /\b\d{3,}\b/ },
  { name: "decision", re: /必须|务必|记住|决定|采用方案|定稿|important|remember|decision|we will use/i },
];

const CORRECTION_RE = /不对|错了|重新|不是这样|别再|wrong|instead|actually/i;

/** 信号密度: 命中数/KB, 上限 1.0 */
export function signalHits(text: string): Array<{ name: string; line: string }> {
  const out: Array<{ name: string; line: string }> = [];
  if (!text) return out;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (out.length >= 64) return out; // 密度早已饱和, 提前退出(1MB 级输入省 60%+ 扫描)
    for (const p of SIGNAL_PATTERNS) {
      if (p.re.test(line)) {
        out.push({ name: p.name, line: line.trim().slice(0, 300) });
        break; // 每行只记一次
      }
    }
  }
  return out;
}

export function signalDensity(text: string): number {
  if (!text) return 0;
  const kb = Math.max(1, text.length / 1024);
  return Math.min(1, signalHits(text).length / kb / 8); // 8 命中/KB = 满分
}

/** 类型权重 */
export function typeWeight(seg: Segment, msgs: ChatMessage[]): number {
  const text = seg.msgIndices.map((i) => String(msgs[i]?.content ?? "")).join("\n");
  switch (seg.kind) {
    case "system":
      return 1.0;
    case "user":
      return CORRECTION_RE.test(text) ? 1.0 : 0.6;
    case "tool_result":
    case "tool_pair":
      return /error|exception|traceback|失败|错误|panic/i.test(text) ? 0.9 : 0.5;
    case "assistant_text":
      return /必须|务必|记住|决定|important|remember|decision|we will use/i.test(text) ? 0.95 : 0.3;
    default:
      return 0.5;
  }
}

export interface ScoreContext {
  msgs: ChatMessage[];
  totalTurns: number;
  maxSegTokens: number;
  halfLifeTurns: number;
  weights?: Partial<Weights>;
}

/** score = w_recency·exp(-age/halfLife) + w_type·typeW + w_signal·density + w_size·sizeRatio */
export function computeScore(seg: Segment, ctx: ScoreContext): number {
  const w: Weights = { ...DEFAULT_WEIGHTS, ...(ctx.weights || {}) };
  const age = Math.max(0, ctx.totalTurns - 1 - seg.turnIndex);
  const recency = Math.exp(-age / Math.max(1, ctx.halfLifeTurns));
  const text = seg.msgIndices.map((i) => String(ctx.msgs[i]?.content ?? "")).join("\n");
  const tw = typeWeight(seg, ctx.msgs);
  const sig = signalDensity(text);
  const size = ctx.maxSegTokens > 0 ? seg.tokens / ctx.maxSegTokens : 0;
  return w.recency * recency + w.type * tw + w.signal * sig + w.size * size;
}

/** 批量评分并写回 seg.score */
export function scoreSegments(segs: Segment[], msgs: ChatMessage[], totalTurns: number, halfLifeTurns: number, weights?: Partial<Weights>): void {
  const maxSegTokens = Math.max(1, ...segs.map((s) => s.tokens));
  const ctx: ScoreContext = { msgs, totalTurns, maxSegTokens, halfLifeTurns, weights };
  for (const s of segs) s.score = computeScore(s, ctx);
}
