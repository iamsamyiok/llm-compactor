// ============================================================
// llm-compactor snapshot — 结构化状态快照(抽取/合并/渲染/摘要解析)
// ============================================================

import type { ChatMessage, Segment, StateSnapshot } from "./types.js";
import { signalHits } from "./score.js";

const PATH_RE = /[A-Za-z]:\\[\w\\.-]+|\/(home|Users|tmp|var|etc|root|srv|mnt)\/[\w.\/-]+|\b[\w-]+\.(ts|js|mjs|cjs|py|rs|json|md|toml|yaml|txt|log)\b/g;
const DECISION_RE = /(?:必须|务必|记住|决定|采用方案|定稿|important|remember|decision)[:：,，\s]+([^\n。]{4,120})/g;

let idSeq = 0;
function nid(prefix: string): string {
  return `${prefix}${(++idSeq).toString(36)}${Date.now().toString(36).slice(-4)}`;
}

/** 从全部段正则抽取零 LLM 快照(路径+决定), 永远执行 */
export function extractSnapshot(segs: Segment[], msgs: ChatMessage[]): StateSnapshot {
  const snap: StateSnapshot = { v: 1, facts: [], decisions: [], files: [], todo: [] };
  const seenPaths = new Set<string>();
  for (const seg of segs) {
    if (seg.tokens < 200) continue; // 小段跳过(性能: 免逐行正则)
    const text = seg.msgIndices.map((i) => String(msgs[i]?.content ?? "")).join("\n");
    // 路径抽取(含 op 推断: 用户消息里的"创建/新建"→created, 其余→read)
    const paths = text.match(PATH_RE) || [];
    for (const p of paths.slice(0, 6)) {
      const key = p.toLowerCase();
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      const op = /创建|新建|create|write/i.test(text) ? "created" : /修改|更新|edit|modify/i.test(text) ? "modified" : "read";
      snap.files.push({ id: nid("p"), path: p, op });
    }
    // 决定抽取
    let m: RegExpExecArray | null;
    DECISION_RE.lastIndex = 0;
    while ((m = DECISION_RE.exec(text)) !== null) {
      snap.decisions.push({ id: nid("d"), text: m[1].trim() });
      if (snap.decisions.length >= 10) break;
    }
    // 错误信号 + 4 位以上数字 → facts(数字是需要记住的关键量: 端口/行数/阈值)
    const sig = signalHits(text);
    for (const e of sig.filter((h) => h.name === "error").slice(0, 5)) snap.facts.push({ id: nid("f"), text: e.line });
    const nums = [...new Set((text.match(/\b\d{4,}\b/g) || []))].slice(0, 4);
    for (const n of nums) snap.facts.push({ id: nid("f"), text: `关键数值: ${n}` });
  }
  return snap;
}

/** 合并(按内容去重, id 保持稳定)——幂等 */
export function mergeSnapshot(base: StateSnapshot, incoming: StateSnapshot): StateSnapshot {
  const out: StateSnapshot = { v: 1, facts: [...base.facts], decisions: [...base.decisions], files: [...base.files], todo: [...base.todo] };
  const key = (x: { text?: string; path?: string }) => (x.text ?? x.path ?? "").toLowerCase();
  const has = (arr: Array<any>, k: string) => arr.some((x) => key(x) === k);
  for (const f of incoming.facts) if (!has(out.facts, key(f))) out.facts.push(f);
  for (const d of incoming.decisions) if (!has(out.decisions, key(d))) out.decisions.push(d);
  for (const p of incoming.files) if (!has(out.files, key(p))) out.files.push(p);
  for (const t of incoming.todo) if (!has(out.todo, key(t))) out.todo.push(t);
  // 上限保护
  out.facts = out.facts.slice(-30);
  out.decisions = out.decisions.slice(-20);
  out.files = out.files.slice(-30);
  out.todo = out.todo.slice(-20);
  return out;
}

export function renderSnapshot(s: StateSnapshot): string {
  const parts: string[] = ["[compactor-snapshot v1]"];
  if (s.facts.length) parts.push(`事实:\n${s.facts.map((f) => `- ${f.text}`).join("\n")}`);
  if (s.decisions.length) parts.push(`决定:\n${s.decisions.map((d) => `- ${d.text}`).join("\n")}`);
  if (s.files.length) parts.push(`文件:\n${s.files.map((f) => `- [${f.op}] ${f.path}${f.note ? ` (${f.note})` : ""}`).join("\n")}`);
  if (s.todo.length) parts.push(`待办:\n${s.todo.map((t) => `- [${t.done ? "x" : " "}] ${t.text}`).join("\n")}`);
  if (parts.length === 1) parts.push("(空)");
  return parts.join("\n");
}

export function snapshotMessage(s: StateSnapshot): ChatMessage {
  return { role: "user", content: renderSnapshot(s) };
}

/** 解析摘要 LLM 的严格 JSON 输出(容忍 ```json 围栏) */
export function parseSummaryJSON(text: string): Partial<StateSnapshot> & { summary?: string } | null {
  if (!text) return null;
  let raw = text.trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) raw = fence[1].trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(raw.slice(start, end + 1));
    const out: Partial<StateSnapshot> & { summary?: string } = { summary: typeof j.summary === "string" ? j.summary : undefined };
    const arr = (x: unknown) => (Array.isArray(x) ? x.filter((v) => typeof v === "string" || (v && typeof v === "object")) : []);
    out.facts = arr(j.facts).map((v: any) => (typeof v === "string" ? { id: nid("f"), text: v } : { id: nid("f"), text: String(v.text ?? "") }));
    out.decisions = arr(j.decisions).map((v: any) => (typeof v === "string" ? { id: nid("d"), text: v } : { id: nid("d"), text: String(v.text ?? "") }));
    out.files = arr(j.files).map((v: any) => ({ id: nid("p"), path: String(v.path ?? v ?? ""), op: (["created", "modified", "read"].includes(v.op) ? v.op : "read") as any, note: v.note }));
    out.todo = arr(j.todo).map((v: any) => ({ id: nid("t"), text: typeof v === "string" ? v : String(v.text ?? ""), done: Boolean(v.done) }));
    return out;
  } catch {
    return null;
  }
}
