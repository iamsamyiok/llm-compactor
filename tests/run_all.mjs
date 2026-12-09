// ============================================================
// llm-compactor 测试总入口: node tests/run_all.mjs
// M1(41) + M2(32) + M3(15) = 88 断言
// ============================================================
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const suites = ["m1.test.mjs", "m2.test.mjs", "m3.test.mjs"];
let failed = 0;
for (const s of suites) {
  console.log(`\n===== ${s} =====`);
  const r = spawnSync(process.execPath, [join(here, s)], { stdio: "inherit", timeout: 300_000 });
  if (r.status !== 0) failed++;
}
console.log(failed === 0 ? "\n全部套件通过 ✓" : `\n${failed} 个套件失败 ✗`);
process.exit(failed === 0 ? 0 : 1);
