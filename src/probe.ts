// ============================================================
// llm-compactor probe — 压缩后关键信息保留率校验(M3)
// ============================================================

import type { ChatMessage, ProbeResult } from "./types.js";

interface ProbeItem {
  kind: "path" | "number" | "decision";
  needle: string; // 必须保留在压缩后数组全文中的字符串
}

/** 压缩前收集探针(最高信号的路径/数字/决定); keepFilter(idx)=false 的消息豁免(evict 主动有损区, 锚点可回注, 不计入承诺) */
export function collectProbes(msgs: ChatMessage[], max = 6, keepFilter?: (idx: number) => boolean): ProbeItem[] {
  const out: ProbeItem[] = [];
  const seen = new Set<string>();
  const pathRe = /[A-Za-z]:\\[\w\\.-]+|\/(home|Users|tmp|var|etc|root|srv)\/[\w.\/-]+/g;
  const numRe = /\b\d{4,}\b/g;                       // 4 位以上数字(更有辨识度)
  const decRe = /(?:决定|采用方案|定稿)[:：,，\s]+([^\n。]{4,60})/g;
  const push = (kind: ProbeItem["kind"], needle: string) => {
    const k = needle.trim().toLowerCase();
    if (k.length < 5 || seen.has(k)) return;
    seen.add(k);
    out.push({ kind, needle: needle.trim() });
  };
  const text = msgs
    .map((m, i) => (keepFilter && !keepFilter(i) ? "" : String(m.content ?? "")))
    .join("\n")
    .slice(0, 200_000); // 大输入限扫
  let m: RegExpExecArray | null;
  while ((m = pathRe.exec(text)) !== null && out.length < max) push("path", m[0]);
  while ((m = numRe.exec(text)) !== null && out.length < max) push("number", m[0]);
  while ((m = decRe.exec(text)) !== null && out.length < max) push("decision", m[1]);
  return out;
}

/** 压缩后校验: 探针 needle 是否出现在新数组全文/快照中 */
export function runProbe(probes: ProbeItem[], after: ChatMessage[], snapshotText?: string): ProbeResult {
  const corpus = (after.map((m) => String(m.content ?? "")).join("\n") + "\n" + (snapshotText ?? "")).toLowerCase();
  let retained = 0;
  for (const p of probes) {
    if (corpus.includes(p.needle.toLowerCase())) retained++;
  }
  return { retained, total: probes.length, passed: probes.length === 0 || retained >= Math.min(probes.length, Math.max(1, Math.ceil(probes.length * 0.6))) };
}
