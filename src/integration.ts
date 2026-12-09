// ============================================================
// llm-compactor integration — withCompaction(shield, compactor) 闭环包装器
// 溢出联动: ContextOverflow → compact → 同模型重试(至多一次)
// ============================================================

import type { ChatMessage, CompactResult } from "./types.js";
import type { Compactor } from "./compactor.js";

interface OverflowLike {
  errors?: Array<{ class?: string }>;
}

function isContextOverflow(err: unknown): boolean {
  const e = err as OverflowLike;
  return Array.isArray(e?.errors) && e.errors.some((x) => x?.class === "context_overflow");
}

export interface CompactedChatResponse {
  text: string;
  [k: string]: unknown;
  compacted?: CompactResult; // 发生了预压缩时附带
  overflowCompacted?: boolean; // 溢出后压缩重试成功
}

/**
 * 包装 llm-resilience 的 shield.chat:
 * 1. 请求前 maybeCompact(软/硬触发) → 替换 messages
 * 2. ContextOverflow → compactForOverflow → 同请求重试【至多一次】
 * 3. 仍溢出 → 原错误抛出(交还 llm-resilience 切大窗模型)
 */
export function withCompaction<S extends { chat: (req: { messages: ChatMessage[] }) => Promise<any> }>(
  shield: S,
  compactor: Compactor
): S & { chat: (req: { messages: ChatMessage[] }) => Promise<CompactedChatResponse> } {
  // 关键: 先绑定原始 chat, 再覆盖实例属性——否则 wrapped 内部 shield.chat 递归调用自身
  const origChat = shield.chat.bind(shield);

  const wrapped = async (req: { messages: ChatMessage[] }) => {
    // 1. 请求前触发检查
    let effective = req.messages;
    let pre: CompactResult | undefined;
    try {
      const c = await compactor.maybeCompact(req.messages);
      if (c.compacted) {
        effective = c.messages;
        pre = c;
      }
    } catch {
      // 压缩器自身故障不阻塞请求
    }

    // 2. 首次请求
    let resp: any;
    try {
      resp = await origChat({ ...req, messages: effective });
    } catch (err) {
      if (!isContextOverflow(err)) throw err;
      // 3. 溢出 → 压缩 → 重试一次
      const c = await compactor.compactForOverflow(req.messages);
      if (!c.compacted) throw err;
      resp = await origChat({ ...req, messages: c.messages });
      return { ...resp, compacted: pre, overflowCompacted: true };
    }

    return pre ? { ...resp, compacted: pre } : resp;
  };

  (shield as any).chat = wrapped;
  return shield as S & { chat: (req: { messages: ChatMessage[] }) => Promise<CompactedChatResponse> };
}
