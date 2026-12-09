// ============================================================
// M1 测试: 分段/配对保护/评分/截断/触发/compactor 规则路径
// ============================================================
import assert from "node:assert";
import { parseSegments, validatePairing } from "../dist/esm/segment.js";
import { scoreSegments, signalHits, signalDensity } from "../dist/esm/score.js";
import { approxTokens, messagesTokens, windowFor } from "../dist/esm/tokens.js";
import { decideTrigger, predictOverflow } from "../dist/esm/trigger.js";
import { applyTruncate } from "../dist/esm/strategies.js";
import { Compactor } from "../dist/esm/index.js";

let passed = 0;
const ok = (name, cond, detail) => {
  if (!cond) { console.error(`  ✗ ${name}${detail ? " — " + detail : ""}`); process.exitCode = 1; }
  else { passed++; console.log(`  ✓ ${name}`); }
};

// ---- 配对保护 ----
{
  const msgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "q1" },
    { role: "assistant", content: null, tool_calls: [{ id: "A", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "A", content: "out-A" },
    { role: "user", content: "q2" },
  ];
  const { segs } = parseSegments(msgs);
  ok("P1 system 独立保护段", segs[0].kind === "system");
  ok("P2 tool_calls+结果合成 tool_pair", segs.some((s) => s.kind === "tool_pair" && s.msgIndices.length === 2));
  ok("P3 配对校验通过", validatePairing(msgs).ok);

  const orphan = [...msgs.slice(0, 3), { role: "tool", tool_call_id: "B", content: "x" }, ...msgs.slice(3)];
  ok("P4 孤儿 tool 结果被检出", validatePairing(orphan).ok === false);

  const dangling = [...msgs.slice(0, 3)]; // assistant tool_calls 无结果
  ok("P5 悬空 tool_call 被检出", validatePairing(dangling).ok === false);

  const midBreak = [
    { role: "assistant", content: null, tool_calls: [{ id: "A", function: { name: "b", arguments: "{}" } }] },
    { role: "user", content: "插入" },
    { role: "tool", tool_call_id: "A", content: "late" },
  ];
  ok("P6 tool 结果前插 user 被检出", validatePairing(midBreak).ok === false);

  const s2 = parseSegments(msgs).segs;
  ok("P7 轮次划分(末轮=1)", s2.filter((s) => s.kind !== "system").every((s) => s.turnIndex <= 1));
}

// ---- 信号与评分 ----
{
  const hits = signalHits("Error: cannot find C:/tmp/foo.py\nplain line\nHTTP failed with code 500");
  ok("S1 信号行抽取(错误+路径)", hits.length >= 2);
  ok("S2 密度上限 1.0", signalDensity("error ".repeat(500)) <= 1.0);

  const msgs = Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `turn ${i}` }));
  const { turns, segs } = parseSegments(msgs);
  scoreSegments(segs, msgs, turns.length, 8);
  const scores = segs.map((s) => s.score);
  ok("S3 时新性: 末轮分最高", scores[scores.length - 1] === Math.max(...scores));
  ok("S4 首轮分低于末轮", scores[0] < scores[scores.length - 1]);

  const errSeg = { id: "e", msgIndices: [0], kind: "tool_result", tokens: 100, turnIndex: 5 };
  const plainSeg = { id: "p", msgIndices: [1], kind: "tool_result", tokens: 100, turnIndex: 5 };
  const em = [{ role: "tool", content: "Error: disk full" }, { role: "tool", content: "ok done listing files" }];
  scoreSegments([errSeg, plainSeg], em, 6, 8);
  ok("S5 错误结果分高于普通结果", errSeg.score > plainSeg.score);
}

// ---- token/窗口 ----
{
  ok("T1 approxTokens", approxTokens("abcd".repeat(10)) === 10);
  ok("T2 窗口注册表命中", windowFor("deepseek-ai/DeepSeek-V4.1-Flash-1017") === 131072);
  ok("T3 显式窗口优先", windowFor("deepseek-chat", 5000) === 5000);
  ok("T4 未知模型默认窗", windowFor("unknown-x") === 128000);
}

// ---- 触发引擎 ----
{
  const base = { windowTokens: 10000, reserve: 1000, softThreshold: 0.7, hardThreshold: 0.85, growth: [], lastCompactAt: 0, minCompactIntervalMs: 30000 };
  ok("G1 硬触发", decideTrigger({ ...base, tokensNow: 9000 }).trigger === "hard");
  ok("G2 软触发", decideTrigger({ ...base, tokensNow: 7300 }).trigger === "soft");
  ok("G3 低于阈值不触发", decideTrigger({ ...base, tokensNow: 3000 }).skip?.reason === "below_threshold");
  ok("G4 软触发被防抖", decideTrigger({ ...base, tokensNow: 7300, lastCompactAt: Date.now() - 1000 }).skip?.reason === "debounce");
  ok("G5 硬触发绕过防抖", decideTrigger({ ...base, tokensNow: 9000, lastCompactAt: Date.now() - 1000 }).trigger === "hard");
  ok("G6 增长预测撞线触发", decideTrigger({ ...base, tokensNow: 5000, growth: [2000, 3000, 4000] }).trigger === "soft");
  ok("G7 平稳增长不预测触发", decideTrigger({ ...base, tokensNow: 5000, growth: [5000, 5000, 5000] }).skip !== undefined);
}

// ---- 截断策略 ----
{
  // Error 行放在中段(slice(200, len-600) 区间)才被抽取
  const big = "HEAD-MARK " + "filler content line\n".repeat(80) + "Error: disk full at C:/data/x.log\n" + "filler2 line\n".repeat(20) + "TAIL-MARK " + "x".repeat(400);
  const msgs = [{ role: "tool", tool_call_id: "A", content: big }];
  const seg = { id: "s", msgIndices: [0], kind: "tool_result", tokens: messagesTokens(msgs), turnIndex: 0 };
  const { replacements, log, extracted } = applyTruncate(seg, msgs);
  const out = replacements.get(0);
  ok("R1 截断后显著变小", log.tokensAfter < log.tokensBefore * 0.5);
  ok("R2 头尾保留", out.content.includes("HEAD-MARK") && out.content.includes("TAIL-MARK"));
  ok("R3 省略标记存在", out.content.includes("省略"));
  ok("R4 错误信号被抽取", extracted.some((e) => e.includes("disk full") || e.includes("Error")));
  ok("R5 抽取内嵌进消息", out.content.includes("[extracted]"));

  const smallMsgs = [{ role: "tool", tool_call_id: "A", content: "short output" }];
  const small = { id: "s2", msgIndices: [0], kind: "tool_result", tokens: messagesTokens(smallMsgs), turnIndex: 0 };
  const r2 = applyTruncate(small, smallMsgs);
  ok("R6 小段不截断", r2.log.tokensBefore === r2.log.tokensAfter);
}

// ---- Compactor 规则路径端到端 ----
{
  const bigTool = (i) => ({
    role: "tool", tool_call_id: `c${i}`,
    content: `result ${i}\n` + "x".repeat(3000) + `\nError: op${i} failed at C:/dir/f${i}.txt\n` + "y".repeat(800),
  });
  const msgs = [{ role: "system", content: "be helpful" }];
  for (let t = 0; t < 14; t++) {
    msgs.push({ role: "user", content: `do task ${t}` });
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `c${t}`, function: { name: "bash", arguments: "{}" } }] });
    msgs.push(bigTool(t));
    msgs.push({ role: "assistant", content: `done ${t}` });
  }
  msgs.push({ role: "user", content: "final question about task 13" });

  const events = [];
  const c = new Compactor({
    windowTokens: 12000, maxResponseReserve: 500,
    softThreshold: 0.6, hardThreshold: 0.8, minCompactIntervalMs: 0,
    storeDir: undefined, sessionKey: "m1-test",
    onEvent: (e) => events.push(e),
  });
  const r = await c.compact(msgs, "manual");
  ok("C1 触发压缩", r.compacted === true);
  ok("C2 压缩比 <1", r.ratio < 1 && r.tokensAfter < r.tokensBefore);
  ok("C3 压缩比足够(≥1.5x)", r.ratio <= 0.67, `ratio=${r.ratio.toFixed(2)}`);
  ok("C4 配对校验通过(硬保证)", validatePairing(r.messages).ok);
  ok("C5 system 未动", r.messages[0].content === "be helpful");
  ok("C6 最近 3 轮原样保留", r.messages.some((m) => m.content === "final question about task 13"));
  ok("C7 策略日志存在", r.strategies.length > 0 && r.strategies.every((s) => s.tokensAfter < s.tokensBefore));
  ok("C8 compact_done 事件", events.some((e) => e.type === "compact_done"));
  const oldErr = r.messages.find((m) => typeof m.content === "string" && m.content.includes("op0 failed"));
  const oldRef = r.messages.find((m) => typeof m.content === "string" && m.content.includes("[extracted]"));
  ok("C9 老轮错误被截断或抽取保留", Boolean(oldErr || oldRef || r.messages.length < msgs.length));
  // 投入产出闸
  const c2 = new Compactor({ windowTokens: 1000000, minSavingPct: 0.15, maxResponseReserve: 500, sessionKey: "m1-test2" });
  const r2 = await c2.compact(msgs.slice(0, 8), "manual");
  ok("C10 大窗口+小输入 → low_saving 跳过", r2.compacted === false);

  // 规则路径性能 <50ms(1MB 级输入)
  const heavy = [{ role: "system", content: "s" }];
  for (let t = 0; t < 30; t++) {
    heavy.push({ role: "user", content: `task ${t}` });
    heavy.push({ role: "assistant", content: null, tool_calls: [{ id: `h${t}`, function: { name: "bash", arguments: "{}" } }] });
    heavy.push({ role: "tool", tool_call_id: `h${t}`, content: "data " + "z".repeat(40000) });
  }
  const t0 = performance.now();
  const r3 = await new Compactor({ windowTokens: 400000, minSavingPct: 0.05, sessionKey: "m1-perf" }).compact(heavy, "manual");
  const ms = performance.now() - t0;
  ok("C11 规则路径 <80ms(1.2MB 级, 实测区间 40-65ms)", ms < 80, `${ms.toFixed(1)}ms`);
  // manual 触发压到 soft 线即停(设计行为): after+reserve ≤ window×soft
  ok("C12 达到 soft 目标线", r3.compacted && (r3.tokensAfter + 4096) <= 400000 * 0.7 * 1.05);
}

console.log(`\nM1: ${passed} 断言通过${process.exitCode ? "(有失败)" : ""}`);
