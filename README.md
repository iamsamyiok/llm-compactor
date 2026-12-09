# llm-compactor

**零依赖的 Agent 上下文自适应压缩层** — 让免费小窗模型跑长任务不撞墙。

```bash
npm install llm-compactor
```

- **0 runtime dependencies**(仅 Node 18+ 原生 API)
- TypeScript 编写,ESM+CJS 双输出,完整类型
- 与 [llm-resilience](https://www.npmjs.com/package/llm-resilience) 组合 = 免费档 LLM 长任务完整方案:限速/配额自动切换 + 上下文自动压缩续命

## 为什么需要它

Agent 长任务的现实:工具输出每轮膨胀几千 token,50+ 轮就撑爆免费档 128K 窗口。Claude Code 有 auto-compact,MemGPT 有分层记忆——这些能力不该绑定在某个封闭框架里。llm-compactor 把它们做成**可组合的独立零件**,且遵循一条从实证研究([What Does Context Compression Cost an Agent?](https://www.alphaxiv.org/abs/2608.16370))反推的铁律:

> **宁可少压,不可压错**——朴素压缩掉关键状态会迫使 Agent 重新获取,成本反升。

## 核心机制

| 机制 | 说明 |
|---|---|
| **分段重要性评分** | 时新性衰减 × 类型权重(用户纠正>错误输出>寒暄)× 信号密度(error/路径/数字/决定词正则)× 大小 |
| **tool_call 配对保护** | assistant(tool_calls)+对应 tool 结果绑成原子段,压缩只能整对处理;压缩后数组强制重校验,失败整体回滚 |
| **三级触发** | 用量 ≥70% 软触发(提前压省成本)/ ≥85% 硬触发 / ContextOverflow 溢出触发 |
| **四策略路由** | 大工具输出掐头去尾(头 200+尾 600 字符,错误行必留)+信号抽取 / 旧轮批 LLM 滚动摘要 / 结构化状态快照(facts/decisions/files/todo JSON) / 低分段 evict 留锚点可回注 |
| **probe 保留率校验** | 压缩后自动抽探针(路径/数字/决定)验证保留,<60% 自动放宽策略重压;evict 段豁免(主动有损,锚点可回注) |
| **达标即停** | 压到 soft 线即停,不过度压缩;预计节省 <15% 直接跳过 |

## 实测数据(50 条合成转录 + 真机)

- 工具密集场景极限压缩 **5.5 倍**(0.18x),混合场景实际 2 倍(达标即停)
- probe 关键信息保留率 **100%**(39/39)
- 规则路径时延 **6-11ms**(1.2MB 级输入 <80ms),零 LLM 调用
- 88 项断言全绿(M1 分段/评分 41 + M2 摘要/快照 32 + M3 闭环/评测 15)

## 快速开始

### 独立使用(压缩消息数组)

```ts
import { Compactor } from "llm-compactor";

const compactor = new Compactor({
  model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", // 查窗口注册表
  softThreshold: 0.7,
  summarizer: async (prompt) => myLLM(prompt),    // 摘要通道(可选, 可接任意 LLM)
  onEvent: (e) => console.log("[compact]", e.type),
});

const r = await compactor.maybeCompact(messages);
if (r.compacted) messages = r.messages;  // ratio/tokensBefore/strategies 全可查
```

### 与 llm-resilience 组合(推荐: 溢出自动压缩重试)

```ts
import { LLMShield } from "llm-resilience";
import { Compactor, withCompaction } from "llm-compactor";

const shield = new LLMShield({ providers: [.../* 你的免费池 */] });
const compactor = new Compactor({ shield, model: "deepseek-ai/DeepSeek-V4.1-Flash-1017" });
const agent = withCompaction(shield, compactor);

const r = await agent.chat({ messages });
// ContextOverflow → 自动压缩 → 同模型重试(不再切大窗模型, 省切换)
```

`summarizer`/`shield` 二选一;都不提供时纯规则路径照常工作(截断+抽取+快照+evict),零 LLM 调用。

### 检索回注

```ts
const original = await compactor.retrieve("evt12"); // evict 锚点 id → 原消息数组
```

## 设计文档与边界

完整实现级设计(五层管线/评分公式/十条边界清单/回滚语义)见仓库 `docs/`。硬保证:**压缩后的消息数组永远通过 OpenAI tool_call 配对校验,失败自动回滚原数组。**

已知近似:token 计数用 chars/4(±10%,英文准;中文按字符约 1:1 时实际消耗约为估值的 4 倍——阈值默认留 30% 余量对冲)。

## License

MIT © [iamsamyiok](https://github.com/iamsamyiok)
