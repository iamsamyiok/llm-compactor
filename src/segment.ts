// ============================================================
// llm-compactor segment — messages 解析分段 + tool_call 配对保护
// 全系统正确性地基: 压缩后的数组必须通过 validatePairing
// ============================================================

import type { ChatMessage, Segment, Turn } from "./types.js";
import { messageTokens } from "./tokens.js";

/** 顺序校验: 每条 tool 结果必须能对上"前面未应答的 assistant tool_calls" */
export function validatePairing(msgs: ChatMessage[]): { ok: boolean; problem?: string } {
  const pending = new Set<string>();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc && typeof tc.id === "string") pending.add(tc.id);
      }
    } else if (m.role === "tool") {
      const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
      if (!id || !pending.has(id)) {
        return { ok: false, problem: `orphan tool result at [${i}] (tool_call_id=${id || "缺失"})` };
      }
      pending.delete(id);
    } else if (m.role === "user" || (m.role === "assistant" && !Array.isArray(m.tool_calls))) {
      if (pending.size > 0) {
        return { ok: false, problem: `user/assistant 出现在 ${pending.size} 个未应答 tool_call 之后 [${i}]` };
      }
    }
  }
  if (pending.size > 0) {
    return { ok: false, problem: `结尾悬空 ${pending.size} 个未应答 tool_call` };
  }
  return { ok: true };
}

/**
 * 解析分段:
 * - role==="system" → 独立保护段(永不压缩)
 * - assistant 含 tool_calls → 吞并其后紧邻的全部匹配 role:"tool" → tool_pair(不可拆)
 * - 其余按 role 归类; 未知 role 归 user 段
 * - 轮次: 每个 role==="user"(非 tool)开启新轮; 开头的非 user 消息归第 0 轮
 */
export function parseSegments(msgs: ChatMessage[]): { turns: Turn[]; segs: Segment[] } {
  const segs: Segment[] = [];
  let turnIdx = -1;
  let i = 0;
  let no = 0;
  const total = msgs.length;

  const pushSeg = (kind: Segment["kind"], indices: number[], tIdx: number): Segment => {
    let tokens = 0;
    for (const ix of indices) tokens += messageTokens(msgs[ix]);
    const seg: Segment = { id: `s${no++}`, msgIndices: indices, kind, tokens, turnIndex: tIdx };
    segs.push(seg);
    return seg;
  };

  while (i < total) {
    const m = msgs[i];
    if (m.role === "system") {
      pushSeg("system", [i], 0); // system 恒归 0 轮保护区, 不推进轮计数
      i++;
      continue;
    }
    if (m.role === "user") {
      turnIdx++;
      pushSeg("user", [i], turnIdx);
      i++;
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      // 吞并紧邻的匹配 tool 结果 → 不可拆的 tool_pair
      const indices = [i];
      const ids = new Set(m.tool_calls.map((tc) => tc.id));
      let j = i + 1;
      while (j < total && msgs[j].role === "tool") {
        const tid = typeof msgs[j].tool_call_id === "string" ? (msgs[j].tool_call_id as string) : "";
        if (ids.has(tid)) {
          indices.push(j);
          ids.delete(tid);
        } else {
          break; // 不匹配的 tool 留给后面当 orphan 处理
        }
        j++;
      }
      if (turnIdx < 0) turnIdx = 0;
      pushSeg("tool_pair", indices, Math.max(0, turnIdx));
      i = j;
      continue;
    }
    if (m.role === "tool") {
      // 孤儿 tool 结果(历史脏数据): 独立段, 按 tool_result 处理
      if (turnIdx < 0) turnIdx = 0;
      pushSeg("tool_result", [i], Math.max(0, turnIdx));
      i++;
      continue;
    }
    // assistant_text 及未知 role
    if (turnIdx < 0) turnIdx = 0;
    const kind = m.role === "assistant" ? "assistant_text" : "user";
    pushSeg(kind, [i], turnIdx);
    i++;
  }

  // 聚合轮次
  const turns: Turn[] = [];
  for (const s of segs) {
    if (!turns[s.turnIndex]) turns[s.turnIndex] = { index: s.turnIndex, segs: [], tokens: 0 };
    turns[s.turnIndex].segs.push(s);
    turns[s.turnIndex].tokens += s.tokens;
  }
  for (let k = 0; k < turns.length; k++) {
    if (!turns[k]) turns[k] = { index: k, segs: [], tokens: 0 }; // 补空洞
  }
  return { turns, segs };
}
