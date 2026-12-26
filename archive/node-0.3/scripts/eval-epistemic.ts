import { LOCAL_MIN, RANK_MIN, VECTOR_MIN } from "../packages/core/src/evidence/graph.ts";
import { localSupport, routeQuery } from "../packages/core/src/evidence/query.ts";
import { plainScore, quantized } from "../tests/core/vector-helpers.ts";
import { FAKE_DIMS, fakeVector } from "../tests/helpers/fake-embed.ts";

type Probe = readonly [query: string, positive: string, nearMiss: string];

const fit: Probe[] = [
  ["快照恢复", "允许管理员从旧快照恢复配置。", "恢复原始状态。日志轮转后生成快照。"],
  ["分布式任务调度", "分布式的任务调度分两轮。", "单机环境的任务调度经过两轮。"],
  ["异步日志压缩", "开启异步日志压缩后每分钟刷新一次。", "收集异步日志。压缩图片要花时间。"],
  ["拼音输入法", "拼音输入法允许模糊音。", "手写输入法支持简体中文。"],
  ["虚拟内存回收", "每次虚拟内存回收都会留下报告。", "内存回收无法解决网络问题。"],
  ["机器翻译质量", "检查机器翻译的质量。", "翻译质量是人工译员的考核指标。"],
  ["文件系统缓存", "日志显示文件系统缓存已满。", "文件系统支持快照和软链接。"],
  ["内容寻址存储", "内容寻址存储避免重复保存。", "存储内容由审核员确认。"],
  ["中文断句", "用标点检查中文断句。", "中文和英文都可以打开。"],
  [
    "ocean floor mapping",
    "Mapping the ocean floor takes precise sonar.",
    "Ocean currents were measured near the coast.",
  ],
  ["binary search tree", "A binary search tree contains ordered keys.", "Binary search applies to an array."],
  [
    "thermal runaway",
    "Thermal runaway starts above a critical temperature.",
    "Thermal efficiency fell as the engine cooled.",
  ],
  ["message queue", "A bounded message queue absorbs traffic spikes.", "The message arrived late."],
  ["incremental backup", "An incremental backup saves only changed files.", "Use a backup generator."],
  ["atomic clock", "The atomic clock drives this time service.", "The clock tower was built in 1914."],
  ["variable font axis", "Each variable font has a weight axis.", "The variable name is hard to read."],
  ["coral reef", "A coral reef shelters fish from predators.", "The tiles were painted coral pink."],
  ["graph traversal", "A graph traversal visits each reachable vertex.", "The graph plots monthly revenue."],
];
const heldOut: Probe[] = [
  ["远程过程调用", "远程过程调用需要超时时间。", "调用本地过程时无需网络。"],
  ["图像压缩算法", "图像压缩算法能减少传输时间。", "音频压缩算法减少录音文件的大小。"],
  ["持续集成", "持续集成会自动检查类型。", "新版本的开发还将持续两周。"],
  ["垃圾回收暂停", "监控垃圾回收的暂停时间。", "暂停录音。垃圾回收的实现需要讨论。"],
  ["增量同步", "启用增量同步来复制新记录。", "网关时钟同步到标准时间。"],
  ["月球探测器", "月球探测器拍摄了陨石坑。", "烟雾探测器装在走廊。"],
  ["rain water collection", "Rain water collection is legal here.", "Household water collection from the river rose."],
  ["digital signature", "A digital signature binds the sender to a message.", "A digital camera records colour."],
  ["release window", "The release window is two days long.", "Open the window to let in fresh air."],
  ["gamma ray burst", "A gamma ray burst faded after several seconds.", "Gamma correction brightens the screen."],
  ["vector tiles", "Map data comes in vector tiles.", "Our bathroom tiles are blue."],
  ["solid state battery", "A solid state battery uses a solid electrolyte.", "Solid state drives store data."],
];

// A reproducible bounded ranker for testing the /rerank contract without network or saved provider scores.
function tokens(text: string) {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/gu));
  for (const [han] of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...han];
    for (let i = 1; i < chars.length; i++) words.add(chars.slice(i - 1, i + 1).join(""));
  }
  return words;
}
export function referenceRank(query: string, passage: string) {
  const a = tokens(query),
    b = tokens(passage);
  return a.intersection(b).size / (Math.sqrt(a.size * b.size) || 1);
}

type Score = (query: string, passage: string) => number;
function local(query: string, passage: string) {
  const route = routeQuery([query]);
  return route ? localSupport(route, passage) : 0;
}
const pairs = [
  ["snapshot", "快照"],
  ["glacier", "冰川"],
  ["asynchronous", "异步"],
  ["phonetic", "拼音"],
  ["memory", "内存"],
  ["translation", "翻译"],
  ["cache", "缓存"],
  ["storage", "存储"],
  ["punctuation", "标点"],
  ["mapping", "测绘"],
  ["tree", "树木"],
  ["runaway", "失控"],
  ["queue", "队列"],
  ["incremental", "增量"],
  ["atomic", "原子"],
  ["font", "字体"],
  ["reef", "礁石"],
  ["traversal", "遍历"],
  ["remote", "远程"],
  ["image", "图像"],
  ["integration", "集成"],
  ["garbage", "垃圾"],
  ["replica", "副本"],
  ["moon", "月球"],
  ["rain", "下雨"],
  ["signature", "签名"],
  ["release", "发布"],
  ["burst", "爆发"],
  ["vector", "向量"],
  ["battery", "电池"],
] as const;
function vectorProbes(start: number, end: number): Probe[] {
  return pairs.slice(start, end).map(([word, alias], i) => {
    const other = pairs[((i + 1) % (end - start)) + start]?.[0];
    const title = `Field report ${i}`;
    const sentence = (topic: string) =>
      `${title} / report ${i} / ${title}\n# ${title}\n\nThe ${topic} was listed in the August survey.`;
    return [alias, sentence(word), sentence(other ?? "other")];
  });
}
function vector(query: string, text: string) {
  const x = quantized(fakeVector(query, pairs), FAKE_DIMS);
  const y = quantized(fakeVector(text, pairs), FAKE_DIMS);
  return plainScore(x.q, y.q, y.inverse) * x.inverse;
}
function score(probes: Probe[], metric: Score) {
  return probes.flatMap(([query, positive, negative]) => [
    { key: query, positive: true, value: metric(query, positive) },
    { key: query, positive: false, value: metric(query, negative) },
  ]);
}
function evaluate(rows: ReturnType<typeof score>, threshold: number) {
  const failures = rows.filter((row) => row.positive !== row.value >= threshold);
  const fp = failures.filter((row) => !row.positive).length,
    fn = failures.length - fp;
  return { tp: rows.length / 2 - fn, tn: rows.length / 2 - fp, fp, fn, errors: failures.map((row) => row.key) };
}

function calibrate(metric: Score, deployed: number) {
  const train = score(metric === vector ? vectorProbes(0, 18) : fit, metric),
    test = score(metric === vector ? vectorProbes(18, 30) : heldOut, metric);
  const grid = Array.from({ length: 101 }, (_, i) => i / 100);
  const loss = grid.map((cutoff) => evaluate(train, cutoff).errors.length);
  const best = grid.filter((_, i) => loss[i] === Math.min(...loss));
  const selected = (metric === vector ? best.at(-1) : best[Math.floor(best.length / 2)]) ?? 1;
  return { best, selected, deployed, fit: evaluate(train, deployed), heldOut: evaluate(test, deployed) };
}
export function calibration() {
  return {
    local: calibrate(local, LOCAL_MIN),
    rank: calibrate(referenceRank, RANK_MIN),
    vector: calibrate(vector, VECTOR_MIN),
  };
}
if (import.meta.main) console.log(JSON.stringify(calibration()));
