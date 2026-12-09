// ============================================================
// llm-compactor strategies — truncate(掐头去尾+信号抽取), 零 LLM 调用
// ============================================================

import type { ChatMessage, Segment, StrategyLog } from "./types.js";
import { messageTokens, approxTokens } from "./tokens.js";
import { signalHits } from "./score.js";

const HEAD_CHARS = 200;
const TAIL_CHARS = 600;
const MAX_EXTRACTED = 10;

interface TruncateOutcome {
  msgs: ChatMessage[];          // 该段覆盖下标的新消息(与原下标一一对应)
  tokensAfter: number;
  extracted: string[];          // 抽取的信号行(供 probe 用)
}

function truncateText(text: string): { text: string; removedChars: number; extracted: string[] } {
  const chars = text.length;
  if (chars <= HEAD_CHARS + TAIL_CHARS + 40) {
    return { text, removedChars: 0, extracted: [] };
  }
  const middle = text.slice(HEAD_CHARS, chars - TAIL_CHARS);
  const removedChars = middle.length;
  // 从被删的中段抽信号行(头尾本就保留, 不重复抽)
  const hits = signalHits(middle).slice(0, MAX_EXTRACTED);
  const extracted = hits.map((h) => `[${h.name}] ${h.line}`);
  const head = text.slice(0, HEAD_CHARS);
  const tail = text.slice(chars - TAIL_CHARS);
  let out = `${head}\n[…省略 ${removedChars} 字符…]\n${tail}`;
  if (extracted.length > 0) {
    out += `\n[extracted]\n${extracted.join("\n")}`;
  }
  return { text: out, removedChars, extracted };
}

/** 对单个 tool_result 段执行 truncate(消息原地等量替换) */
export function truncateToolResult(seg: Segment, msgs: ChatMessage[]): TruncateOutcome {
  const idx = seg.msgIndices[seg.msgIndices.length - 1]; // tool_pair 时是最后一个(tool 结果)
  const original = msgs[idx];
  const text = String(original.content ?? "");
  const { text: newText, removedChars, extracted } = truncateText(text);
  const next: ChatMessage = { ...original, content: newText };
  return { msgs: [next], tokensAfter: messageTokens(next), extracted };
}

/**
 * 应用 truncate 到一个段: 返回"原下标 → 新消息"的映射与策略日志项。
 * tool_pair 段只截断其中的 tool 结果消息(assistant tool_calls 原样保留)。
 */
export function applyTruncate(
  seg: Segment,
  msgs: ChatMessage[]
): { replacements: Map<number, ChatMessage>; log: StrategyLog; extracted: string[] } {
  const replacements = new Map<number, ChatMessage>();
  const before = seg.tokens;
  let extracted: string[] = [];
  let tokensAfter = 0;

  if (seg.kind === "tool_pair") {
    // 只截断段内的 role:"tool" 消息
    let total = 0;
    for (const ix of seg.msgIndices) {
      const m = msgs[ix];
      if (m.role === "tool") {
        const out = truncateToolResult({ ...seg, msgIndices: [ix] }, msgs);
        replacements.set(ix, out.msgs[0]);
        total += out.tokensAfter;
        extracted = extracted.concat(out.extracted);
      } else {
        replacements.set(ix, m);
        total += messageTokens(m);
      }
    }
    tokensAfter = total;
  } else {
    const out = truncateToolResult(seg, msgs);
    seg.msgIndices.forEach((ix, k) => replacements.set(ix, out.msgs[k]));
    tokensAfter = out.tokensAfter;
    extracted = out.extracted;
  }

  const strategy = extracted.length > 0 ? "extract_truncate" : "truncate";
  return {
    replacements,
    log: { segId: seg.id, type: seg.kind, strategy, tokensBefore: before, tokensAfter },
    extracted,
  };
}

/** 候选段排序: score 升序, tokens 降序(先压最不重要最大的) */
export function rankCandidates(segs: Segment[]): Segment[] {
  return [...segs].sort((a, b) => (a.score ?? 1) - (b.score ?? 1) || b.tokens - a.tokens);
}

export { approxTokens };
