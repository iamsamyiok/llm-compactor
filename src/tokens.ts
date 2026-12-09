// ============================================================
// llm-compactor tokens — 近似计数 + 模型窗口注册表
// ============================================================

/** 近似 token 计数(chars/4, ±10%; 零依赖, 免 tokenizer) */
export function approxTokens(text: string): number {
  return Math.ceil((text || "").length / 4);
}

/** 单条消息的 token 估算(JSON 序列化覆盖 tool_calls 参数等全部字段) */
export function messageTokens(m: unknown): number {
  let s: string;
  try {
    s = JSON.stringify(m) ?? "";
  } catch {
    s = String((m as any)?.content ?? "");
  }
  return approxTokens(s) + 4; // 封装开销
}

export function messagesTokens(msgs: Array<unknown>): number {
  let t = 0;
  for (const m of msgs) t += messageTokens(m);
  return t;
}

// ---- 窗口注册表(2026-12 实测/官方口径, 可被显式配置覆盖) ----

const WINDOW_REGISTRY: Record<string, number> = {
  "deepseek-ai/DeepSeek-V4.1-Flash-1017": 131072,
  "deepseek-ai/DeepSeek-V4.1-Flash": 131072,
  "deepseek-chat": 65536,
  "deepseek-reasoner": 65536,
  "nvidia/nemotron-3-ultra-550b-a55b:free": 1_000_000,
  "gpt-4o": 128000,
  "gpt-4o-mini": 128000,
  "gpt-4.1": 1000000,
  "gpt-4.1-mini": 1000000,
  "claude-sonnet-4-5": 200000,
  "claude-opus-4-1": 200000,
  "qwen3:8b": 32768,
  "qwen3:4b": 32768,
  "qwen-turbo": 1000000,
  "Qwen/Qwen3.8-Flash-Next": 128000,
  "MiniMax/MiniMax-M1-80k": 200000, // 实测 ≥137K(名字虚标), 留余量
  "gemini-2.5-flash": 1048576,
  "gemini-2.5-pro": 1048576,
};

const DEFAULT_WINDOW = 128000;
const DEFAULT_RESERVE = 4096;

export function windowFor(model?: string, explicit?: number): number {
  if (explicit && explicit > 0) return explicit;
  if (model && WINDOW_REGISTRY[model]) return WINDOW_REGISTRY[model];
  return DEFAULT_WINDOW;
}

export function defaultReserve(): number {
  return DEFAULT_RESERVE;
}
