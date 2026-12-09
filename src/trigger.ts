// ============================================================
// llm-compactor trigger — 三级触发 + 增长斜率预测 + 防抖
// ============================================================

import type { Trigger } from "./types.js";

export interface TriggerInput {
  tokensNow: number;
  windowTokens: number;
  reserve: number;
  softThreshold: number;
  hardThreshold: number;
  growth: number[];               // 本实例内每次调用的 tokens 记录(时序)
  lastCompactAt: number;
  minCompactIntervalMs: number;
}

export interface TriggerDecision {
  trigger?: Trigger;
  skip?: { reason: "below_threshold" | "debounce"; predicted?: boolean };
}

/** 线性外推: 近 ≥3 点的斜率, 预测 horizon 轮后是否撞线 */
export function predictOverflow(growth: number[], windowTokens: number, reserve: number, horizon = 5): boolean {
  if (growth.length < 3) return false;
  const pts = growth.slice(-6);
  const n = pts.length;
  // 最小二乘斜率
  const xs = pts.map((_, i) => i);
  const meanX = (n - 1) / 2;
  const meanY = pts.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (pts[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  if (slope <= 0) return false;
  const projected = pts[n - 1] + slope * horizon;
  return projected >= windowTokens - reserve;
}

export function decideTrigger(input: TriggerInput): TriggerDecision {
  const usage = (input.tokensNow + input.reserve) / Math.max(1, input.windowTokens);

  if (usage >= input.hardThreshold) {
    // 硬触发绕过防抖(安全优先)
    return { trigger: "hard" };
  }

  const now = Date.now();
  const debounced = input.lastCompactAt > 0 && now - input.lastCompactAt < input.minCompactIntervalMs;

  if (usage >= input.softThreshold) {
    if (debounced) return { skip: { reason: "debounce" } };
    return { trigger: "soft" };
  }

  const predicted = predictOverflow(input.growth, input.windowTokens, input.reserve);
  if (predicted) {
    if (debounced) return { skip: { reason: "debounce", predicted: true } };
    return { trigger: "soft" }; // 预测性提前压缩走 soft 通道
  }

  return { skip: { reason: "below_threshold" } };
}
