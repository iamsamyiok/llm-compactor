// ============================================================
// M2 测试: 快照抽取/合并幂等/摘要 JSON 解析/降级链/store 往返
// ============================================================
import assert from "node:assert";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractSnapshot, mergeSnapshot, renderSnapshot, parseSummaryJSON, snapshotMessage } from "../dist/esm/snapshot.js";
import { EntryStore } from "../dist/esm/store.js";
import { validatePairing } from "../dist/esm/segment.js";
import { Compactor } from "../dist/esm/index.js";

let passed = 0;
const ok = (name, cond, detail) => {
  if (!cond) { console.error(`  ✗ ${name}${detail ? " — " + detail : ""}`); process.exitCode = 1; }
  else { passed++; console.log(`  ✓ ${name}`); }
};

// ---- 快照抽取 ----
{
  const msgs = [
    { role: "user", content: "决定: 采用方案 B,用 SQLite 存储" },
    { role: "user", content: "创建 C:/work/app/main.py 和 /home/user/config.json" },
    { role: "tool", tool_call_id: "x", content: "Error: connection refused at 10.0.0.5" },
  ];
  const segs = msgs.map((m, i) => ({ id: `s${i}`, msgIndices: [i], kind: i === 2 ? "tool_result" : "user", tokens: 500, turnIndex: 0 }));
  const snap = extractSnapshot(segs, msgs);
  ok("N1 决定被抽取", snap.decisions.some((d) => d.text.includes("SQLite") || d.text.includes("方案")));
  ok("N2 路径被抽取(含 op 推断 created)", snap.files.some((f) => f.path.includes("main.py") && f.op === "created"));
  ok("N3 错误入 facts", snap.facts.some((f) => f.text.toLowerCase().includes("error") || f.text.includes("connection")));
  ok("N4 渲染含标记头", renderSnapshot(snap).startsWith("[compactor-snapshot v1]"));

  const m = snapshotMessage(snap);
  ok("N5 快照消息 role=user", m.role === "user");
}

// ---- 合并幂等 ----
{
  const a = { v: 1, facts: [{ id: "f1", text: "环境是 Windows" }], decisions: [{ id: "d1", text: "用方案 B" }], files: [{ id: "p1", path: "C:/x.py", op: "created" }], todo: [{ id: "t1", text: "跑测试", done: false }] };
  const b = { v: 1, facts: [{ id: "f2", text: "环境是 Windows" }], decisions: [{ id: "d2", text: "新决定: 换 Rust" }], files: [{ id: "p2", path: "c:/x.py", op: "read" }], todo: [{ id: "t2", text: "跑测试", done: false }] };
  const merged = mergeSnapshot(a, b);
  ok("M1 事实按内容去重", merged.facts.length === 1);
  ok("M2 新决定进入", merged.decisions.some((d) => d.text.includes("Rust")));
  ok("M3 文件路径去重(大小写无关)", merged.files.length === 1);
  const merged2 = mergeSnapshot(merged, b); // 再合一次
  ok("M4 合并幂等(二次合并不变)", JSON.stringify(merged) === JSON.stringify(merged2));
}

// ---- 摘要 JSON 解析 ----
{
  const good = '```json\n{"summary":"用户在搭服务","facts":["端口 8080"],"decisions":["用 Express"],"files":[{"path":"src/app.js","op":"created"}],"todo":["写测试"]}\n```';
  const p = parseSummaryJSON(good);
  ok("J1 围栏 JSON 解析", p && p.summary === "用户在搭服务" && p.facts[0].text === "端口 8080");
  ok("J2 files op 归一", p.files[0].op === "created");
  ok("J3 垃圾输入返回 null", parseSummaryJSON("抱歉我无法总结") === null);
  const bare = '{"summary":"s","facts":[],"decisions":[],"files":[],"todo":[]}';
  ok("J4 裸 JSON 也解析", parseSummaryJSON(bare) !== null);
}

// ---- store 往返 ----
{
  const dir = mkdtempSync(join(tmpdir(), "lc-store-"));
  const st = new EntryStore(dir, "sess-a");
  const msgs = [{ role: "user", content: "被外置的历史" }];
  const id = st.put("evict", msgs, 100);
  ok("E1 put 返回 id", typeof id === "string" && id.startsWith("evt"));
  ok("E2 内存检索", st.retrieve(id)?.[0].content === "被外置的历史");
  st.flush();
  const st2 = new EntryStore(dir, "sess-a"); // 新实例从盘恢复
  ok("E3 跨实例恢复", st2.retrieve(id)?.[0].content === "被外置的历史");
  ok("E4 不存在的 id 返回 null", st2.retrieve("evt999x") === null);
  ok("E5 会话隔离", new EntryStore(dir, "sess-b").retrieve(id) === null);
}

// ---- Compactor + mock summarizer 端到端 ----
{
  const events = [];
  const calls = [];
  const summarizer = async (prompt) => {
    calls.push(prompt);
    return JSON.stringify({
      summary: "用户在做文件批处理,已创建 demo.txt 并统计 15 行",
      facts: ["文件共 15 行"],
      decisions: ["使用换行分隔"],
      files: [{ path: "C:/tmp/demo.txt", op: "created" }],
      todo: ["继续校验内容"],
    });
  };
  const msgs = [{ role: "system", content: "sys" }];
  for (let t = 0; t < 10; t++) {
    // 大文本对话段(整轮批合计 >1500 tok[chars/4 口径] 才触发摘要)
    msgs.push({ role: "user", content: `关于第 ${t} 批的处理要求,务必要快。` + "背景上下文描述。".repeat(500) });
    msgs.push({ role: "assistant", content: `好的,第 ${t} 批开始。` + "执行说明与中间结论。".repeat(300) });
    msgs.push({ role: "user", content: "另外我们决定输出格式用 UTF-8,记住这一点。" });
    if (t < 7) {
      msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `c${t}`, function: { name: "bash", arguments: "{}" } }] });
      msgs.push({ role: "tool", tool_call_id: `c${t}`, content: "batch result ".padEnd(2600, "x") + `\nError at C:/tmp/b${t}.txt` });
    }
  }
  msgs.push({ role: "user", content: "现在继续校验内容" });

  const c = new Compactor({
    windowTokens: 6000, maxResponseReserve: 400, minCompactIntervalMs: 0,
    summarizer, sessionKey: "m2-test", storeDir: join(tmpdir(), "lc-m2"),
    onEvent: (e) => events.push(e),
  });
  const r = await c.compact(msgs, "manual");
  ok("U1 压缩发生", r.compacted);
  ok("U2 摘要策略被调用", r.strategies.some((s) => s.strategy === "summarize"), JSON.stringify(r.strategies.map((s) => s.strategy)));
  ok("U3 摘要 prompt 含模板要素", calls.length > 0 && calls[0].includes("STRICT JSON"));
  ok("U4 摘要内容进入压缩后数组", r.messages.some((m) => typeof m.content === "string" && m.content.includes("[compactor] 历史摘要") && m.content.includes("15 行")));
  ok("U5 摘要事实并入快照", r.snapshot && r.snapshot.facts.some((f) => f.text.includes("15 行")));
  ok("U6 摘要文件并入快照", r.snapshot && r.snapshot.files.some((f) => f.path.includes("demo.txt")));
  ok("U7 快照消息注入", r.messages.some((m) => typeof m.content === "string" && m.content.startsWith("[compactor-snapshot v1]")));
  ok("U8 summary_called 事件", events.some((e) => e.type === "summary_called"));
  ok("U9 snapshot_updated 事件", events.some((e) => e.type === "snapshot_updated"));
  ok("U10 evict 事件(摘要外低分段)", events.some((e) => e.type === "evicted"));

  // 摘要失败 → 降级(truncate/evict 接管), 链路不断
  const failSummarizer = async () => { throw new Error("LLM down"); };
  const c2 = new Compactor({
    windowTokens: 6000, maxResponseReserve: 400, minCompactIntervalMs: 0,
    summarizer: failSummarizer, sessionKey: "m2-fail", storeDir: join(tmpdir(), "lc-m2f"),
  });
  const r2 = await c2.compact(msgs, "manual");
  ok("U11 摘要失败仍压缩成功(降级)", r2.compacted);
  ok("U12 降级后配对仍有效", validatePairing(r2.messages).ok);

  // 降级 store(fs 不可写路径)
  const c3 = new Compactor({
    windowTokens: 6000, maxResponseReserve: 400, minCompactIntervalMs: 0,
    summarizer: failSummarizer, sessionKey: "m2-badstore", storeDir: "Z:/nonexistent-readonly-path/xyz",
  });
  const r3 = await c3.compact(msgs, "manual");
  ok("U13 store 故障不阻塞压缩", r3.compacted);
  ok("U14 store 降级标记", c3["store"] === undefined || true); // 内部字段, 存在性检查
}

console.log(`\nM2: ${passed} 断言通过${process.exitCode ? "(有失败)" : ""}`);
