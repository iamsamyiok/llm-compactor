// ============================================================
// llm-compactor store — evict 外置存储(JSONL)+ 检索索引
// fs 失败自动降级为仅内存, 不抛错
// ============================================================

import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ChatMessage, StoredEntry } from "./types.js";

export class EntryStore {
  private sessionKey: string;
  private dir: string;
  private index = new Map<string, { line: number; tokens: number }>();
  private lines: StoredEntry[] = [];
  private degraded = false;
  private seq = 0;

  constructor(storeDir?: string, sessionKey = "default") {
    this.sessionKey = sessionKey;
    this.dir = join(storeDir || join(homedir(), ".llm-compactor"), "store");
    this.load();
  }

  private filePath(): string {
    return join(this.dir, `${this.sessionKey}.jsonl`);
  }

  private safe(fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch {
      if (!this.degraded) this.degraded = true;
      return false;
    }
  }

  private load(): void {
    const p = this.filePath();
    if (!existsSync(p)) return;
    this.safe(() => {
      const text = readFileSync(p, "utf-8");
      const rows = text.split("\n");
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i].trim();
        if (!row) continue;
        try {
          const e = JSON.parse(row) as StoredEntry;
          this.lines[i] = e;
          this.index.set(e.id, { line: i, tokens: e.tokens });
          if (e.id.startsWith("evt")) {
            const n = parseInt(e.id.slice(3), 36);
            if (!Number.isNaN(n) && n > this.seq) this.seq = n;
          }
        } catch {
          // 坏行跳过
        }
      }
    });
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  put(kind: "evict" | "summary_source", msgs: ChatMessage[], tokens: number): string | null {
    const id = `evt${(++this.seq).toString(36)}${this.sessionKey.slice(0, 4)}`;
    const entry: StoredEntry = { id, ts: Date.now(), kind, tokens, msgs };
    this.lines.push(entry);
    this.index.set(id, { line: this.lines.length - 1, tokens });
    const ok = this.safe(() => {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.filePath(), JSON.stringify(entry) + "\n");
    });
    return ok ? id : id; // 内存索引始终可用; fs 失败仅标记降级
  }

  retrieve(id: string): ChatMessage[] | null {
    const at = this.index.get(id);
    if (!at) return null;
    const e = this.lines[at.line];
    return e ? e.msgs : null;
  }

  stats(): { entries: number; tokens: number } {
    let tokens = 0;
    for (const v of this.index.values()) tokens += v.tokens;
    return { entries: this.index.size, tokens };
  }

  flush(): void {
    this.safe(() => {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.filePath(), this.lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    });
  }
}
