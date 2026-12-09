// ============================================================
// llm-compactor compactor — 主编排器
// M1: 规则路径(truncate/extract) · M2: summarize/evict/snapshot · M3: probe/overflow
// ============================================================

import type {
  ChatMessage,
  CompactResult,
  CompactorConfig,
  CompactorEvent,
  CompactorStatus,
  ProbeResult,
  Segment,
  StateSnapshot,
  StrategyLog,
  Trigger,
} from "./types.js";
import { messagesTokens, messageTokens, windowFor, defaultReserve } from "./tokens.js";
import { decideTrigger } from "./trigger.js";
import { parseSegments, validatePairing } from "./segment.js";
import { scoreSegments } from "./score.js";
import { applyTruncate, rankCandidates } from "./strategies.js";
import { extractSnapshot, mergeSnapshot, snapshotMessage, parseSummaryJSON, renderSnapshot } from "./snapshot.js";
import { EntryStore } from "./store.js";
import { collectProbes, runProbe } from "./probe.js";

const SUMMARY_PROMPT = `You are compacting an AI agent's conversation history. Summarize the turns below for an agent that will continue working with ONLY your output. Return STRICT JSON only, no prose, no markdown fences:
{"summary": "<=200 words narrative", "facts": ["critical facts"], "decisions": ["decisions made"], "files": [{"path": "...", "op": "read|created|modified"}], "todo": ["unfinished items"]}
TURNS TO SUMMARIZE:
`;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class Compactor {
  private cfg: Required<Pick<CompactorConfig, "softThreshold" | "hardThreshold" | "protectedRecentTurns" | "halfLifeTurns" | "minSavingPct" | "minCompactIntervalMs" | "maxResponseReserve" | "sessionKey">> & CompactorConfig;
  private windowTokens: number;
  private store: EntryStore;
  private growth: number[] = [];
  private lastCompactAt = 0;
  private lastRatio = 0;
  private lastTokens = 0;
  private lastSnapshot: StateSnapshot | null = null;

  constructor(config: CompactorConfig = {}) {
    this.cfg = {
      softThreshold: config.softThreshold ?? 0.7,
      hardThreshold: config.hardThreshold ?? 0.85,
      protectedRecentTurns: config.protectedRecentTurns ?? 3,
      halfLifeTurns: config.halfLifeTurns ?? 8,
      minSavingPct: config.minSavingPct ?? 0.15,
      minCompactIntervalMs: config.minCompactIntervalMs ?? 30_000,
      maxResponseReserve: config.maxResponseReserve ?? defaultReserve(),
      sessionKey: config.sessionKey ?? "default",
      ...config,
    };
    this.windowTokens = windowFor(this.cfg.model, this.cfg.windowTokens);
    this.store = new EntryStore(this.cfg.storeDir, this.cfg.sessionKey);
  }

  private emit(e: CompactorEvent): void {
    this.cfg.onEvent?.(e);
  }

  private summarizer(): ((prompt: string) => Promise<string>) | null {
    if (this.cfg.summarizer) return this.cfg.summarizer;
    if (this.cfg.shield) {
      return async (prompt: string) => {
        const r = await this.cfg.shield!.chat({ messages: [{ role: "user", content: prompt }] });
        return r.text;
      };
    }
    return null;
  }

  /** 主入口: 内部判断触发, 需要则压缩 */
  async maybeCompact(messages: ChatMessage[]): Promise<CompactResult> {
    const tokensNow = messagesTokens(messages);
    this.growth.push(tokensNow);
    if (this.growth.length > 20) this.growth.shift();
    this.lastTokens = tokensNow;

    const decision = decideTrigger({
      tokensNow,
      windowTokens: this.windowTokens,
      reserve: this.cfg.maxResponseReserve,
      softThreshold: this.cfg.softThreshold,
      hardThreshold: this.cfg.hardThreshold,
      growth: this.growth,
      lastCompactAt: this.lastCompactAt,
      minCompactIntervalMs: this.cfg.minCompactIntervalMs,
    });

    if (!decision.trigger) {
      this.emit({ type: "compact_skipped", reason: decision.skip?.reason ?? "below_threshold" });
      return this.notCompacted(messages, tokensNow, "manual");
    }
    return this.compact(messages, decision.trigger);
  }

  /** 强制压缩 */
  compact(messages: ChatMessage[], trigger: Trigger = "manual"): Promise<CompactResult> {
    return this.run(messages, trigger, { gentler: false });
  }

  /** 溢出联动: llm-resilience 捕获 ContextOverflow 后调用(压得更狠, 保护轮减一) */
  compactForOverflow(messages: ChatMessage[]): Promise<CompactResult> {
    return this.run(messages, "overflow", { gentler: false, overflow: true });
  }

  async retrieve(refId: string): Promise<ChatMessage[] | null> {
    return this.store.retrieve(refId);
  }

  getStatus(): CompactorStatus {
    const s = this.store.stats();
    return {
      sessions: [{
        sessionKey: this.cfg.sessionKey,
        lastTokens: this.lastTokens,
        lastCompactAt: this.lastCompactAt,
        lastRatio: this.lastRatio,
        storeEntries: s.entries,
        storeTokens: s.tokens,
      }],
    };
  }

  flush(): void {
    this.store.flush();
  }

  // ---- 内部管线 ----

  private notCompacted(messages: ChatMessage[], tokens: number, trigger: Trigger): CompactResult {
    return { messages, compacted: false, trigger, tokensBefore: tokens, tokensAfter: tokens, ratio: 1, latencyMs: 0, strategies: [] };
  }

  private async run(messages: ChatMessage[], trigger: Trigger, opts: { gentler: boolean; overflow?: boolean }): Promise<CompactResult> {
    const t0 = Date.now();

    if (messages.length === 0) {
      this.emit({ type: "compact_skipped", reason: "empty" });
      return this.notCompacted(messages, 0, trigger);
    }

    // 解析与评分
    const { turns, segs } = parseSegments(messages);
    const K = Math.max(1, this.cfg.protectedRecentTurns - (opts.overflow ? 1 : 0) - (opts.gentler ? -2 : 0));
    scoreSegments(segs, messages, turns.length, this.cfg.halfLifeTurns, this.cfg.weights);
    const tokensBefore = segs.reduce((a, s) => a + s.tokens, 0); // 复用分段时的 stringify, 免二次全量
    this.emit({ type: "compact_started", trigger, tokensBefore });

    const lastTurn = turns.length - 1;
    const isProtected = (s: Segment): boolean => s.kind === "system" || (lastTurn - s.turnIndex) < K;

    const candidates = rankCandidates(segs.filter((s) => !isProtected(s)));
    if (candidates.length === 0) {
      this.emit({ type: "compact_skipped", reason: "all_protected", detail: "建议: 换更大窗口模型(可通过 llm-resilience 分流)" });
      return this.notCompacted(messages, tokensBefore, trigger);
    }

    // 目标释放量: 取「降到 targetUsage 线」与「minSaving 最低产出」的较大者——两闸合一, 避免白压
    const targetUsage = opts.overflow ? 0.55 : this.cfg.softThreshold;
    const minSaving = opts.overflow ? 0.10 : this.cfg.minSavingPct;
    const freeNeeded = Math.max(
      tokensBefore + this.cfg.maxResponseReserve - this.windowTokens * targetUsage,
      this.windowTokens * minSaving
    );

    // 逐候选应用策略
    const newMsgs: ChatMessage[] = [...messages];
    const strategies: StrategyLog[] = [];
    let freed = 0;
    let evictDisabled = opts.gentler === true;
    let summarizeDisabled = opts.gentler === true;
    const summarizedTurns = new Set<number>();
    const evictedIdx = new Set<number>(); // probe 豁免区: evict 是主动有损(锚点可回注)
    let snapshot: StateSnapshot | null = this.lastSnapshot ? { ...this.lastSnapshot } : null;
    const summarizer = this.summarizer();

    for (const seg of candidates) {
      if (freed >= freeNeeded) break;

      const isWholeLowTurn = seg.kind === "assistant_text" || seg.kind === "user";

      // 整轮批摘要(设计: 连续低分轮, 合计 >1500 token 才值得一次 LLM 调用)
      if (isWholeLowTurn && !summarizeDisabled && summarizer && !summarizedTurns.has(seg.turnIndex)) {
        const turnSegs = segs.filter((s) => s.turnIndex === seg.turnIndex && !isProtected(s));
        const batchIdx = turnSegs.flatMap((s) => s.msgIndices);
        if (batchIdx.length > 0) {
          const batchMsgs = batchIdx.map((i) => messages[i]);
          const batchTokens = messagesTokens(batchMsgs);
          if (batchTokens >= 1500) {
            summarizedTurns.add(seg.turnIndex);
            try {
              const tS = Date.now();
              const raw = await summarizer(SUMMARY_PROMPT + batchMsgs.map((m) => JSON.stringify(m)).join("\n"));
              this.emit({ type: "summary_called", latencyMs: Date.now() - tS, tokensIn: Math.ceil(SUMMARY_PROMPT.length / 4) });
              const parsed = parseSummaryJSON(raw);
              const summaryText = parsed?.summary ?? raw.slice(0, 600);
              const shortMsg: ChatMessage = {
                role: "user",
                content: `[compactor] 历史摘要(轮次 ${turnSegs[0]?.turnIndex ?? "?"}-${seg.turnIndex}): ${summaryText}`,
              };
              const fromSummary: StateSnapshot = {
                v: 1,
                facts: parsed?.facts ?? [],
                decisions: parsed?.decisions ?? [],
                files: parsed?.files ?? [],
                todo: parsed?.todo ?? [],
              };
              snapshot = mergeSnapshot(snapshot ?? extractSnapshot([], []), fromSummary);
              for (const i of batchIdx) (newMsgs[i] as any) = { role: "user", content: "", _drop: true };
              newMsgs[batchIdx[0]] = shortMsg;
              const after = messagesTokens([shortMsg]);
              freed += batchTokens - after;
              strategies.push({ segId: seg.id, type: seg.kind, strategy: "summarize", tokensBefore: batchTokens, tokensAfter: after });
              this.emit({ type: "segment_strategy", segId: seg.id, strategy: "summarize", tokensBefore: batchTokens, tokensAfter: after });
              continue;
            } catch {
              // 摘要失败 → 降级(后续 evict/truncate 分支处理)
            }
          }
        }
      }

      if ((seg.kind === "tool_result" || seg.kind === "tool_pair") && seg.tokens > 400) {
        const { replacements, log, extracted } = applyTruncate(seg, newMsgs.length === messages.length ? messages : messages);
        let after = 0;
        for (const [ix, m] of replacements) {
          newMsgs[ix] = m;
          after += 0;
        }
        after = seg.msgIndices.reduce((a, ix) => a + messageTokens(newMsgs[ix]), 0);
        freed += log.tokensBefore - after;
        strategies.push(log);
        this.emit({ type: "segment_strategy", segId: seg.id, strategy: log.strategy, tokensBefore: log.tokensBefore, tokensAfter: after });
        if (extracted.length > 0) void extracted; // 已内嵌到消息里
        continue;
      }

      if (!evictDisabled && seg.tokens > 200) {
        // evict: 存 store, 原位留锚点(小段得不偿失, 200 token 门槛)
        const batchMsgs = seg.msgIndices.map((i) => messages[i]);
        const id = this.store.put("evict", batchMsgs, seg.tokens);
        if (id) {
          this.emit({ type: "evicted", id, tokens: seg.tokens });
          const anchor: ChatMessage = {
            role: "user",
            content: `[ref:${id} | ${seg.tokens} tok evicted | compactor.retrieve("${id}") 可回注]`,
          };
          for (const i of seg.msgIndices) {
            (newMsgs[i] as any) = { role: "user", content: "", _drop: true };
            evictedIdx.add(i);
          }
          newMsgs[seg.msgIndices[0]] = anchor;
          const after = messagesTokens([anchor]);
          freed += seg.tokens - after;
          strategies.push({ segId: seg.id, type: seg.kind, strategy: "evict", tokensBefore: seg.tokens, tokensAfter: after });
          this.emit({ type: "segment_strategy", segId: seg.id, strategy: "evict", tokensBefore: seg.tokens, tokensAfter: after });
        }
      }
    }

    // 折叠被标记 _drop 的消息
    let built = newMsgs.filter((m) => !(m as any)?._drop);

    // 快照(零成本正则抽取 + 摘要合并)
    const extractedSnap = extractSnapshot(segs, messages);
    snapshot = mergeSnapshot(snapshot ?? extractSnapshot([], []), extractedSnap);
    if (snapshot.facts.length + snapshot.decisions.length + snapshot.files.length + snapshot.todo.length > 0) {
      const snapMsg = snapshotMessage(snapshot);
      // 插入位置: 最后一个 system 之后(无 system 则头部)
      let pos = 0;
      for (let i = 0; i < built.length; i++) {
        if (built[i].role === "system") pos = i + 1; else break;
      }
      built = [...built.slice(0, pos), snapMsg, ...built.slice(pos)];
      this.emit({ type: "snapshot_updated", counts: { facts: snapshot.facts.length, decisions: snapshot.decisions.length, files: snapshot.files.length, todo: snapshot.todo.length } });
    }

    // 投入产出闸
    const tokensAfter = messagesTokens(built);
    const saving = tokensBefore - tokensAfter;
    if (saving < this.windowTokens * minSaving) {
      this.emit({ type: "compact_skipped", reason: "low_saving", detail: `省 ${saving} < 阈值 ${Math.floor(this.windowTokens * minSaving)}` });
      return this.notCompacted(messages, tokensBefore, trigger);
    }

    // probe 校验(M3)
    let probe: ProbeResult | undefined;
    const probeCfg = this.cfg.probe ?? {};
    if (probeCfg.enabled !== false) {
      const probes = collectProbes(messages, 6, (i) => !evictedIdx.has(i));
      const snapText = snapshot ? renderSnapshot(snapshot) : undefined;
      let pr = runProbe(probes, built, snapText);
      if (!pr.passed && !opts.gentler && !opts.overflow) {
        // 放宽重压一次: 禁 evict/摘要, 多保护 2 轮
        const gentler = await this.run(messages, trigger, { gentler: true, overflow: opts.overflow });
        if (gentler.compacted) {
          gentler.probe = pr = runProbe(probes, gentler.messages, renderSnapshot((gentler.snapshot ?? snapshot)!));
          gentler.latencyMs = Date.now() - t0;
          this.emit({ type: "probe_result", retained: pr.retained, total: pr.total, passed: pr.passed });
          this.afterCompact(gentler, tokensBefore, t0);
          return gentler;
        }
      }
      probe = pr;
      this.emit({ type: "probe_result", retained: pr.retained, total: pr.total, passed: pr.passed });
    }

    // 配对硬校验 → 回滚保底
    const v = validatePairing(built);
    if (!v.ok) {
      this.emit({ type: "compact_rolled_back", reason: v.problem ?? "pairing" });
      return this.notCompacted(messages, tokensBefore, trigger);
    }

    const result: CompactResult = {
      messages: built,
      compacted: true,
      trigger,
      tokensBefore,
      tokensAfter,
      ratio: tokensAfter / Math.max(1, tokensBefore),
      latencyMs: Date.now() - t0,
      strategies,
      snapshot: snapshot ?? undefined,
      probe,
    };
    this.afterCompact(result, tokensBefore, t0);
    return result;
  }

  private afterCompact(result: CompactResult, tokensBefore: number, t0: number): void {
    result.latencyMs = Date.now() - t0;
    this.lastCompactAt = Date.now();
    this.lastRatio = result.ratio;
    if (result.snapshot) this.lastSnapshot = result.snapshot;
    this.emit({ type: "compact_done", ratio: result.ratio, tokensBefore, tokensAfter: result.tokensAfter, latencyMs: result.latencyMs });
  }
}
