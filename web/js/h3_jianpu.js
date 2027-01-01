/**
 * H3 俭朴2 · 段落规划 — 节点内嵌前端
 *
 * 版式（自上而下）：
 *   1. 原片轨道：可放多段原片，横向滚动
 *   2. 参数行：一采 / 二采分辨率、画幅、单段帧数（17n+5，带加减）
 *   3. 段设置：点轨道上的原片后展开，深度视频 / 参考图（加号框直传）/
 *      一采提示词 / 生成结果
 *   4. 运行条：一采、二采分别提交，跑完把成片摊回编辑器并自动弹预览
 *
 * 参数行是「面板上的设置」，原生 widget 被隐藏但仍参与序列化与后端执行：
 * 面板改值 = 写回 widget.value，后端 execute 拿到的还是同一份数据。
 *
 * 注意：本文件在 /extensions/<包名>/js/ 下，导入要上溯三层才是 /scripts/。
 */

import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const EXT_NAME = "H3JianpuMotion.Editor";
const NODE_NAME = "H3JianpuMotion";
const STATE_KEY = "h3jianpu2";
// 面板高度：上面是轨道/参数/输入，下面是大预览（300）+ 一采 / 二采两条成片轨道
const UI_HEIGHT = 1060;
//: 面板最多长到多高：中间编辑区按内容自己长，但不许长到离谱
const MAX_UI_HEIGHT = 1400;
//: 中间编辑区比内容多留一点，两个提示词框能各舒展几像素
const EDITOR_SLACK = 24;
//: 节点最小宽（原来是 364，翻倍）；用户只能往大拖，拖不到更小
const MIN_WIDTH = 728;
//: 节点左右内边距之和：面板宽度 = 节点宽度 - 这个值（和 LiteGraph 给 DOM widget 留的一致）
const NODE_PAD_X = 20;
//: 节点最小高：面板 + 标题栏余量，防止渲染时序把节点压扁
const MIN_NODE_HEIGHT = UI_HEIGHT + 40;
//: 每段最多几张参考图（多图参考，轨道内横向滚动）
const MAX_REFS = 9;
//: 采样预览方式。后端会写进 extra_data.preview_method，不写就一条预览都收不到
const PREVIEW_METHOD = "auto";
//: 运行中每隔多久回磁盘点一次名（循环每存完一段就是一个新文件）
const POLL_MS = 2500;

// 与 nodes.py 的 ASPECT_RATIOS 同序：就是「一采分辨率」节点下拉里的原生 8 个，
// 选什么存什么，提交时原样写进工作流。
const ASPECT_RATIOS = [
  "1:1 (Square)",
  "4:3 (Standard)",
  "3:2 (Photo)",
  "16:9 (Widescreen)",
  "21:9 (Ultrawide)",
  "3:4 (Portrait Standard)",
  "2:3 (Portrait Photo)",
  "9:16 (Portrait Widescreen)",
];

const HIDDEN_WIDGETS = ["mode", "first_megapixels", "second_megapixels", "aspect_ratio",
  "segment_frames", "size_step"];

// 玩法：动作迁移 / 人物替换。与 nodes.py 的 GAME_MODES 同序，值随节点 widget 保存。
const GAME_MODES = ["动作迁移", "人物替换"];
const DEFAULT_MODE = "动作迁移";

function modeOf(node) {
  const value = String(widgetOf(node, "mode")?.value ?? DEFAULT_MODE);
  return GAME_MODES.includes(value) ? value : DEFAULT_MODE;
}

// ---------- 换算式（与后端一致，仅用于显示） ----------

const SIZE_STEP = 32;
const MAX_EDGE = 16384;

// 分辨率上下限（百万像素），与 nodes.py 的 MP_MIN / MP_MAX 同一口径。
// 一采二采共用 2.0MP 天花板：输入框、显示、换算一律夹在这里，老工作流存的大值也拉回来。
const MP_MIN = 0.05;
const MP_MAX = 2.0;

function clampMegapixels(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return MP_MIN;
  return Math.min(MP_MAX, Math.max(MP_MIN, num));
}

// 单段帧数：必须是 17n+5（与 nodes.py 的 snap_frames 同一口径）
const FRAME_STEP = 17;
const FRAME_BASE = 5;
const FRAME_MIN = FRAME_STEP + FRAME_BASE;          // 22
const FRAME_MAX = FRAME_STEP * 240 + FRAME_BASE;    // 4085
const FRAME_DEFAULT = FRAME_STEP * 5 + FRAME_BASE;  // 90

/** 吸附到最近的 17n+5 并夹在合法区间，±1 步进的结果必然是 17 的等差。 */
function snapFrames(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return FRAME_DEFAULT;
  const n = Math.round((raw - FRAME_BASE) / FRAME_STEP);
  return Math.min(FRAME_MAX, Math.max(FRAME_MIN, n * FRAME_STEP + FRAME_BASE));
}

// 两个阶段：一采是草稿（便宜、快），二采读一采缓存精修。
// 后端按 stage 剪枝，只提交对应的那条链。
const STAGES = {
  first: { key: "first", label: "一采", tag: "1cai", hint: "低分辨率草稿，按单段帧数往后切分" },
  second: { key: "second", label: "二采", tag: "2cai", hint: "读一采缓存做精修，要先跑过一采" },
};

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|gif)$/i;

// 对比视图怎么摆：左右并排 / 上下叠放。参数行里选，不用每次弹窗问。
const COMPARE_DIRS = [["lr", "左右"], ["tb", "上下"]];
// H3 的输出和模板的输入都是 24fps，用它把「第 N 段」换算到原片上的时间点
const VIDEO_FPS = 24;
// 高级设置（UI 先做，约束/注入 API 后面定义）：
//   接续帧数量是离散档位（同为 17n+5），参考视频分辨率走 MP，范围 0.1~2.0，
//   参考视频画幅跟外面参数行的「画幅」保持一致，不单独设。
//   值存在节点 state.advanced 里，随工作流保存；面板只负责收集，不碰后端。
const JOIN_FRAME_CHOICES = [22, 5, 39, 56];
const REF_VIDEO_MP_MIN = 0.1;
const REF_VIDEO_MP_MAX = 2.0;
// 步预览：分辨率用百万像素（MP），和采样分辨率（参考视频分辨率 MP）同口径，
// 范围 0.1~0.6MP、默认 0.4MP（解码前按目标 MP 缩 latent 空间，帧数不变）；另有 CPU/GPU 模式
const STEP_PREVIEW_MP_MIN = 0.1;
const STEP_PREVIEW_MP_MAX = 0.6;
const STEP_PREVIEW_MP_DEFAULT = 0.4;
const STEP_PREVIEW_DEVICES = [["cpu", "CPU（独立进程，不占显存）"], ["gpu", "GPU（主进程内，占显存）"]];
const ADV_DEFAULTS = {
  joinFrames: 22, refVideoMP: 1.0,
  tailNoNoise: true,  // 末端不加噪声：分段跑最后一段旁路加噪节点，默认开启
  // 步预览：默认开启、0.4MP、CPU 独立进程；关闭 = 回到旧 taeh3.safetensors 即时预览
  stepPreview: true,
  stepPreviewMP: STEP_PREVIEW_MP_DEFAULT,
  stepPreviewDevice: "cpu",
};

function parseRatio(text) {
  // 兼容 "16:9 (Widescreen)" 这种带说明后缀的原生选项
  const raw = String(text || "").trim().split("(", 1)[0].trim().replace("/", ":");
  const parts = raw.split(":");
  const rw = Number(parts[0]);
  const rh = parts.length > 1 ? Number(parts[1]) : 1;
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return [1, 1];
  return [rw, rh];
}

/** 任意画幅文本（含旧版 "9:16" 短比值）就近落到原生 8 个里，外面参数行和高级设置共用。 */
function normalizeAspect(text, fallback) {
  const valueOf = (t) => { const [w, h] = parseRatio(t); return w / h; };
  const raw = String(text || "").trim();
  if (ASPECT_RATIOS.includes(raw)) return raw;
  if (!raw) return fallback || "16:9 (Widescreen)";
  const target = valueOf(raw);
  return ASPECT_RATIOS.reduce((best, t) =>
    Math.abs(valueOf(t) - target) < Math.abs(valueOf(best) - target) ? t : best);
}

/** 当前画幅：读外面那个 widget，归一到原生 8 个。高级设置的初值就跟着它。 */
function currentAspect(node) {
  return normalizeAspect(widgetOf(node, "aspect_ratio")?.value, "16:9 (Widescreen)");
}

function alignSide(value, step) {
  const s = Math.max(1, Number(step) || SIZE_STEP);
  const snapped = Math.round(Math.max(0, Number(value) || 0) / s) * s;
  return Math.max(s, Math.min(snapped, Math.floor(MAX_EDGE / s) * s));
}

function sizeForMegapixels(megapixels, ratioText, step) {
  const [rw, rh] = parseRatio(ratioText);
  const pixels = clampMegapixels(megapixels) * 1e6;
  const aspect = rw / rh;
  return {
    width: alignSide(Math.sqrt(pixels * aspect), step),
    height: alignSide(Math.sqrt(pixels / aspect), step),
  };
}

function widgetOf(node, name) {
  return (node?.widgets || []).find((w) => w.name === name);
}

function numberValue(node, name, fallback) {
  const value = Number(widgetOf(node, name)?.value);
  return Number.isFinite(value) ? value : fallback;
}

export function collectPlan(node) {
  const ratio = String(widgetOf(node, "aspect_ratio")?.value ?? "16:9 (Widescreen)");
  const step = numberValue(node, "size_step", SIZE_STEP);
  return {
    ratio,
    step,
    segmentFrames: snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT)),
    first: sizeForMegapixels(numberValue(node, "first_megapixels", 0.4), ratio, step),
    second: sizeForMegapixels(numberValue(node, "second_megapixels", 1.0), ratio, step),
  };
}

function summaryText(node, clip) {
  const plan = collectPlan(node);
  const total = Math.round(Number(clip?.frames) || 0);
  const lines = [
    `${plan.first.width}x${plan.first.height} → ${plan.second.width}x${plan.second.height}`,
    `${plan.ratio} · ${plan.segmentFrames}帧/段`,
  ];
  // 原片总帧数：读不到就少一行，不占位也不写「未知」
  if (total > 0) lines.push(`原片 ${total} 帧`);
  if (modeOf(node) === "动作迁移" && wfEngine?.motion === "tela") lines.push("引擎 Tela（内部分窗）");
  return lines.join("\n");
}

// 已经问过帧数的原片（clip.id + 文件路径）。问不到也记下来，免得每次重绘都打一次请求
const framesAsked = new Set();

/**
 * 原片一共多少帧：直接问 VHS 的 /vhs/queryvideo（它用 PyAV 读，不必为这个再引依赖）。
 * VHS 报的是视频物理帧数（可能是 30/60fps），这里换算成 24fps 口径 ——
 * 导演台单段 90 帧、相邻段错开 85 帧、帧号→秒数全按 VIDEO_FPS=24 算，
 * 帧数口径不一致，分段数和时间轴就跟工作流对不上。
 * 拿不到就保持 clip.frames 为空，界面少显示一行而已。
 */
async function ensureClipFrames(node, clip) {
  if (!clip || !clip.file || clip.frames) return;
  const ref = clip.file;
  const path = [ref.subfolder, ref.name].filter(Boolean).join("/");
  const key = `${clip.id}|${path}`;
  if (!path || framesAsked.has(key)) return;
  framesAsked.add(key);
  try {
    // VHS 的 queryvideo 把 subfolder 当独立参数，filename 只认文件名：
    // 把子目录拼进 filename 会被它 basename 丢掉，找不到文件就回 204 空 body。
    const url = `/vhs/queryvideo?filename=${encodeURIComponent(ref.name)}`
      + `&type=${encodeURIComponent(ref.type || "input")}`
      + (ref.subfolder ? `&subfolder=${encodeURIComponent(ref.subfolder)}` : "");
    const res = await api.fetchApi(url);
    if (res.status === 204) throw new Error("VHS 没找到文件（204）");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // 用时长换算成 24fps 帧数，不用 VHS 的物理帧数：
    // 物理帧数跟着原片帧率走（30fps 的 10 秒是 300 帧），导演台按 24fps 只认 240 帧。
    const seconds = Number(data?.source?.duration) || 0;
    const total = seconds > 0
      ? Math.round(seconds * VIDEO_FPS)
      : Math.round(Number(data?.source?.frames) || Number(data?.loaded?.frames) || 0);
    if (total > 0) {
      clip.frames = total;
      refreshSummary(node);
    }
  } catch (error) {
    console.warn("[H3俭朴2] 读不到原片帧数（/vhs/queryvideo）:", error);
  }
}

// ---------- 数据 ----------

/**
 * 同一阶段的成片按文件名字去重：一张片子只能占一格。
 *
 * 老记录里同一个文件会被算进好几个段号（重采排队 / 跑挂时后端按 mtime 认领的锅），
 * 轨道上就冒出「4 段 8 张」。段号小的那条留下，其余丢掉 —— 先落盘的位置才是它的。
 */
function dedupeStage(list) {
  const seen = new Set();
  const kept = [];
  const sorted = (list || []).slice()
    .sort((a, b) => (Number(a.segment) || 0) - (Number(b.segment) || 0));
  for (const item of sorted) {
    const name = String(item?.name || "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    kept.push(item);
  }
  return kept;
}

function normalizeRef(ref) {
  if (!ref || !ref.name) return null;
  const out = {
    name: String(ref.name),
    subfolder: String(ref.subfolder || ""),
    type: String(ref.type || "input"),
  };
  // 落盘时间当版本号：重跑会覆盖同名文件，靠它分辨「磁盘上换了内容」还是「同一张」
  const mtime = Number(ref.mtime);
  if (Number.isFinite(mtime) && mtime > 0) out.mtime = mtime;
  return out;
}

/** 这一格记录的落盘时间（版本号）：0 = 老记录 / 没问过磁盘，说明不了新旧。 */
function refStamp(ref) {
  const mtime = Number(ref?.mtime);
  return Number.isFinite(mtime) && mtime > 0 ? mtime : 0;
}

/** 文件名 -> 段号（和后端 workspace.segment_of 同一口径），认不出来返回 0。
 *  接续跑不清目录，VHS 计数接着已有文件排：clip_00003_.mp4 本身就是第 3 段。 */
function segmentFromName(name) {
  const base = String(name || "").split(/[\\/]/).pop() || "";
  const m = /^seg_(\d{1,3})(?:_|\.) /.exec(base) || /^seg_(\d{1,3})(?:_|\.)/.exec(base)
    || /^clip_(\d{5})_?\./.exec(base);
  return m ? parseInt(m[1], 10) : 0;
}

function ensureState(node) {
  const props = node.properties || (node.properties = {});
  let state = props[STATE_KEY];
  if (!state || typeof state !== "object") state = props[STATE_KEY] = {};
  if (!Array.isArray(state.clips)) state.clips = [];
  state.clips = state.clips.filter((clip) => clip && typeof clip === "object");
  state.clips.forEach((clip, i) => {
    if (!clip.id) clip.id = `clip-${Date.now().toString(36)}-${i}`;
    // 稳定编号：老快照缺 seq 时按当前位置补一次，补完就固定；删片不动它。
    // 合并片文件名靠它，删中间一张后后面的片不会换名留孤儿。
    if (!(Number(clip.seq) > 0)) clip.seq = clampSeq(i + 1) || 1;
    if (typeof clip.name !== "string") clip.name = "";
    clip.file = normalizeRef(clip.file);
    clip.frames = Number.isFinite(Number(clip.frames)) ? Number(clip.frames) : null;
    // 老工作流是单张 refImage，迁移成 refImages 数组
    if (!Array.isArray(clip.refImages)) clip.refImages = [];
    if (clip.refImage) {
      if (clip.refImages.length === 0) clip.refImages.push(clip.refImage);
      delete clip.refImage;
    }
    clip.refImages = clip.refImages.map(normalizeRef).filter(Boolean).slice(0, MAX_REFS);
    clip.depthVideo = normalizeRef(clip.depthVideo);
    // 参考视频「忽略」开关：下标即槽位（0=原片、1=深度），true 表示这一路不喂给 H3
    clip.refIgnore = [0, 1].map((i) => Boolean(Array.isArray(clip.refIgnore) && clip.refIgnore[i]));
    // 每张参考图也有自己的忽略开关，和 refImages 同下标同长度（删图时一起删）
    const imgIgnore = Array.isArray(clip.refImageIgnore) ? clip.refImageIgnore : [];
    clip.refImageIgnore = clip.refImages.map((_, i) => Boolean(imgIgnore[i]));
    if (typeof clip.prompt !== "string") clip.prompt = "";
    // 分段提示词：segmented=true 时每段一条（下标=段号-1），未分段时仍是整条 clip.prompt。
    clip.segmented = Boolean(clip.segmented);
    // 分段时锁存的接续帧数：老卡没有就留空，用时回退到高级设置当前值。
    if (!JOIN_FRAME_CHOICES.includes(Number(clip.joinFrames))) clip.joinFrames = null;
    if (!Array.isArray(clip.segPrompts)) clip.segPrompts = [];
    clip.segPrompts = clip.segPrompts.map((text) => (typeof text === "string" ? text : ""));
    // 当前在时间轴上选中的段（1 基）；切换段只是编辑目标，不影响跑批顺序
    clip.segActive = Math.max(1, Math.floor(Number(clip.segActive) || 1));
    // 老工作流里存过「原片第几段」，现在只在重采兜底时用得上（面板上已不提供修改入口）：
    // 整段跑永远从第 1 段起，单段重采用的是结果卡片上的段号。留着只为读旧档不报错。
    const segment = Math.floor(Number(clip.segment));
    clip.segment = Number.isFinite(segment) && segment >= 1 ? Math.min(999, segment) : 1;
    // 每一阶段生成过的视频，存成 output 类型的 ref，重开工作流也能回看
    if (!clip.results || typeof clip.results !== "object") clip.results = {};
    for (const key of Object.keys(STAGES)) {
      const list = Array.isArray(clip.results[key]) ? clip.results[key] : [];
      clip.results[key] = dedupeStage(list.map((item, i) => {
        const ref = normalizeRef({ ...item, type: item?.type || "output" });
        if (!ref) return null;
        // 这一段成片对应原片的第几段：重采、对比都靠它
        const seg = Math.floor(Number(item?.segment));
        ref.segment = Number.isFinite(seg) && seg >= 1 ? Math.min(999, seg) : i + 1;
        return ref;
      }).filter(Boolean));
    }
    // 每个阶段合并出来的那条完整视频（一采/二采各一条），只留 ref + 段数
    const merged = clip.merged && typeof clip.merged === "object" ? clip.merged : {};
    clip.merged = {};
    for (const key of Object.keys(STAGES)) {
      const ref = normalizeRef(merged[key]);
      if (!ref) continue;
      ref.count = Math.max(1, Math.floor(Number(merged[key]?.count)) || 1);
      // 名单也要留着：轨道变了之后靠它判断这条合并片是不是已经过期
      if (Array.isArray(merged[key]?.sources)) {
        ref.sources = merged[key].sources.map(String).filter(Boolean);
      }
      if (Array.isArray(merged[key]?.segments)) {
        ref.segments = merged[key].segments.map(Number).filter((n) => Number.isFinite(n));
      }
      clip.merged[key] = ref;
    }
  });
  // 下一个可用编号（项目级游标，随 project.json 落盘，后端只增不减）：
  // 删掉最后一张片后 max(seq) 会回落，光靠 max+1 会把用过的号重新发出去，
  // 新片就会和已归档的合并片同名。所以这里按「用过的最大号 + 1」兜底，
  // 并且把目录前缀也算进去（老项目没存 seq 时，那是唯一还留着的证据）。
  state.seqNext = Math.min(MAX_SEQ + 1,
    Math.max(1, Number(state.seqNext) || 0, maxUsedSeq(state) + 1));
  if (state.compareDir !== "tb") state.compareDir = "lr";
  // 高级设置：接续帧数量只认那几个档位，参考分辨率夹在 0.1~2.0
  if (!state.advanced || typeof state.advanced !== "object") state.advanced = {};
  if (!JOIN_FRAME_CHOICES.includes(Number(state.advanced.joinFrames))) {
    state.advanced.joinFrames = ADV_DEFAULTS.joinFrames;
  }
  const advMp = Number(state.advanced.refVideoMP);
  state.advanced.refVideoMP = Number.isFinite(advMp)
    ? Math.min(REF_VIDEO_MP_MAX, Math.max(REF_VIDEO_MP_MIN, Math.round(advMp * 100) / 100))
    : ADV_DEFAULTS.refVideoMP;
  // 参考视频画幅不再单独存，跟外面参数行的「画幅」保持一致
  if ("refVideoRatio" in state.advanced) delete state.advanced.refVideoRatio;
  // 末端不加噪声：默认开启，只有显式 false（用户取消勾选）才关
  state.advanced.tailNoNoise = state.advanced.tailNoNoise !== false;
  // 步预览：默认开启；分辨率是百万像素，夹在 0.1~0.6MP（默认 0.4）；模式只认 cpu / gpu（默认 cpu）
  // 旧版本存的是相对原片比例 stepPreviewScale（0.2~1.0）：没有新字段时把旧值按 MP 读入，
  // 然后删掉旧字段（0.4 比例 → 0.4MP，正是用户想表达的百万像素口径）
  state.advanced.stepPreview = state.advanced.stepPreview !== false;
  const advSpRaw = state.advanced.stepPreviewMP ?? state.advanced.stepPreviewScale;
  const advSpMp = Number(advSpRaw);
  state.advanced.stepPreviewMP = (advSpRaw !== undefined && advSpRaw !== null && advSpRaw !== "" && Number.isFinite(advSpMp))
    ? Math.min(STEP_PREVIEW_MP_MAX, Math.max(STEP_PREVIEW_MP_MIN, Math.round(advSpMp * 100) / 100))
    : STEP_PREVIEW_MP_DEFAULT;
  delete state.advanced.stepPreviewScale;
  state.advanced.stepPreviewDevice = state.advanced.stepPreviewDevice === "gpu" ? "gpu" : "cpu";
  if (state.activeId && !state.clips.some((c) => c.id === state.activeId)) state.activeId = null;
  // 当前项目：一个项目 = output/jianpu2/<项目名>/，里面按原片分子目录。
  // 没建项目（老画布 / 刚拖进节点）时名字为空，后端会退回加项目层之前的老结构。
  if (!state.project || typeof state.project !== "object") state.project = { name: "", dir: "" };
  if (typeof state.project.name !== "string") state.project.name = "";
  if (typeof state.project.dir !== "string") state.project.dir = "";
  return state;
}

/** 当前项目名（空串 = 还没建项目，后端走老结构）。 */
function projectName(node) {
  return String(ensureState(node).project?.name || "");
}

/**
 * 把「项目 / 这张原片的目录」塞进请求顶层。
 *
 * 后端所有落盘路径都由这两个值拼出来：output/jianpu2/<project>/<clip_dir>/。
 * 原片目录第一次由后端算好并写进 project.json，之后一直带着走 ——
 * 卡片顺序一变（删掉前面一张），索引会漂，重算就会把成片全带到别的目录去。
 */
function withScope(node, clip, body) {
  const state = ensureState(node);
  const target = clip || currentClip(node);
  const seq = Number(target?.seq) > 0 ? clampSeq(target.seq) : 0;
  const out = {
    ...(body || {}),
    project: String(state.project?.name || ""),
    clip_dir: String(target?.dir || ""),
    clip_seq: seq,
  };
  // 后端拿不到落盘目录时，要靠编号反推目录名（000001_片名_指纹）：
  // 把卡片的稳定编号塞进 clip，别让它退回数组位置，算出一个对不上的目录。
  if (out.clip && typeof out.clip === "object" && !out.clip.seq) {
    out.clip = { ...out.clip, seq };
  }
  return out;
}

function viewUrl(ref) {
  if (!ref) return "";
  const q = new URLSearchParams({
    filename: ref.name, subfolder: ref.subfolder || "", type: ref.type || "input",
  });
  // /view 对视频只发 Last-Modified，没有 Cache-Control（启发式可缓存）：重跑会覆盖
  // 同名文件，URL 不变浏览器就直接吃上一次的旧片。带上落盘时间，内容一换 URL 就变。
  const mtime = Number(ref.mtime);
  if (Number.isFinite(mtime) && mtime > 0) q.set("v", String(mtime));
  return api.apiURL(`/view?${q.toString()}`);
}

async function uploadFile(file) {
  const body = new FormData();
  body.append("image", file);          // 该接口不校验扩展名，视频同样走这里
  body.append("type", "input");
  const res = await api.fetchApi("/upload/image", { method: "POST", body });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return { name: data.name, subfolder: data.subfolder || "", type: data.type || "input" };
}

/**
 * 视频上传 → 立刻转 24fps 源片，返回指向 24fps 文件的 ref。
 * 原始上传件留在 input 不动；ComfyUI / Tela / 比较 / 帧数计算全用这一份，
 * 项目归档也直接跟着 clip.file 走。转码失败如实抛出，不静默用原始帧率。
 */
async function uploadVideo(file) {
  const raw = await uploadFile(file);
  const data = await postJSON("/h3jianpu2/source-24fps", { file: raw });
  if (!data?.ok || !data?.ref) {
    const msg = data?.error || "转 24fps 失败";
    toast(`${file.name}：${msg}`, "bad");
    throw new Error(msg);
  }
  return data.ref;
}

function pickFiles(accept, multiple = false) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    if (accept) input.accept = accept;
    if (multiple) input.multiple = true;
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", () => {
      const files = Array.from(input.files || []);
      input.remove();
      resolve(files);
    });
    input.click();
  });
}

function pickFile(accept) {
  return pickFiles(accept, false).then((files) => files[0] || null);
}

// ---------- 预览浮层 ----------

let viewerEl = null;

function closePreview() {
  // 反复打开对比/预览时可能叠了多层浮层（选择框等也用 .jp2-viewer），
  // 只 remove viewerEl 会留下下面几层，看着像「点了关不掉」。一次清干净。
  document.querySelectorAll(".jp2-viewer").forEach((el) => el.remove());
  viewerEl = null;
  document.removeEventListener("keydown", onViewerKey);
}

function onViewerKey(event) {
  if (event.key === "Escape") closePreview();
}

/**
 * 小选择框：全屏遮罩 + 中间一列按钮，点空白 / Esc / 取消都算放弃。
 *
 * 为什么要自己画：window.confirm 只有「确定 / 取消」两个词，选项一多就说不清；
 * 这里一个按钮就是一件事，返回值是选中项的 key（放弃是 null）。
 */
function chooseDialog({ title, hint, options }) {
  return new Promise((resolve) => {
    const mask = mk("div", "jp2-viewer");
    const box = mk("div", "jp2-choice-box");
    box.append(mk("div", "jp2-choice-title", title));
    if (hint) box.appendChild(mk("div", "jp2-choice-hint", hint));

    let done = false;
    const finish = (key) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey);
      mask.remove();
      resolve(key);
    };
    // 函数声明有提升：finish 里能先引用到它
    function onKey(event) {
      if (event.key === "Escape") finish(null);
    }

    options.forEach((opt) => {
      const button = mk("button",
        "jp2-choice-btn" + (opt.soon ? " jp2-choice-btn--soon" : ""), opt.label);
      button.type = "button";
      button.title = opt.title || opt.label;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        finish(opt.key);
      });
      box.appendChild(button);
    });

    const cancel = mk("button", "jp2-choice-cancel", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(null);
    });
    box.appendChild(cancel);

    mask.appendChild(box);
    // 点遮罩本身才算放弃；点在框里（含按钮之间的空隙）不关
    mask.addEventListener("click", (event) => {
      if (event.target === mask) finish(null);
    });
    document.body.appendChild(mask);
    document.addEventListener("keydown", onKey);
  });
}

/** 视频 / 图片预览：铺一层全屏遮罩，点空白或 Esc 关闭。 */
function openPreview(ref, kind, title) {
  closePreview();
  if (!ref) return;

  const mask = mk("div", "jp2-viewer");
  const box = mk("div", "jp2-viewer-box");
  const bar = mk("div", "jp2-viewer-bar");
  bar.appendChild(mk("span", "jp2-viewer-title", title || ref.name));

  const close = mk("button", "jp2-viewer-close", "\u00d7");
  close.type = "button";
  close.title = "关闭（Esc）";
  close.addEventListener("click", closePreview);
  bar.appendChild(close);

  // 预览就是「现在就要看这一个文件」：地址带上时间戳绕开浏览器的媒体缓存。
  // 不带的话，文件被移走后浏览器仍会把上次存在本地的副本再放一遍，看着像是文件还在；
  // 带上了服务端会如实答 404，标题条立刻变成「文件已不在磁盘」（下面的 error 分支）。
  const base = viewUrl(ref);
  const url = `${base}${base.includes("?") ? "&" : "?"}jp2live=${Date.now()}`;
  let media;
  if (kind === "image") {
    media = mk("img", "jp2-viewer-media");
    media.src = url;
    media.alt = ref.name;
  } else {
    media = mk("video", "jp2-viewer-media");
    media.src = url;
    media.controls = true;
    media.autoplay = true;
    media.loop = true;
    media.playsInline = true;
    // 文件读不到（404 等）别留一声不吭的黑屏：标题条直接说明原因
    media.addEventListener("error", () => {
      bar.replaceChild(mk("span", "jp2-viewer-title", `${title || ref.name}｜文件已不在磁盘，读不到`), bar.firstChild);
    }, { once: true });
  }

  box.append(bar, media);
  mask.appendChild(box);
  mask.addEventListener("click", (event) => {
    if (event.target === mask) closePreview();
  });

  document.body.appendChild(mask);
  document.addEventListener("keydown", onViewerKey);
  viewerEl = mask;
  return mask;   // 预览某一段时要拿到里面的 <video> 跳到该段起始帧
}

/**
 * 段卡片的成片 -> 同一原片目录里的 cache/步预览/latest.mp4。
 * 合并片在「合并结果/」下，没有对应步预览，返回 null。
 * 预览只留最新一版、不认段号，所以这个地址不拼步号也不拼段号。
 */
/**
 * 本段 cache/步预览/latest.mp4 的 ref（全局唯一一份，滚动覆盖、不认段号）。
 * 从「项目 + 原片目录」直接拼，跟后端 runner.py 的 workspace.rel_cache 同口径，
 * 这样还没出成片、一采轨道为空时也能拿得到。
 */
function latestPreviewRefOf(node, clip) {
  const dir = String(clip?.dir || "").trim();
  if (!dir) return null;
  const state = ensureState(node);
  // 跟后端 workspace.project_slug 同规则：项目名落盘前会做一次 slug
  const project = String(state.project?.name || "").trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 48);
  const parts = ["jianpu2"];
  if (project && project !== "jianpu2") parts.push(project);
  parts.push(dir, "cache", "步预览");
  return { name: "latest.mp4", subfolder: parts.join("/"), type: "output" };
}

/**
 * 双路对比播放器的公共核心：左原片 + 右侧指定视频，两边按帧号钉在一起。
 * 原片从这一段的起点开始放（第 N 段跳过 (单段-5)×(N-1) + 初始跳过 帧，跟模板 #786 同一个算法），
 * 替换片从 0 开始，共用一个时钟 —— 「动作对不对」直接对齐在时间上。
 * 成片卡片和步预览卡片各自带自己的起点口径和标题控件进来，互不串逻辑。
 */
function compareViewer(node, clip, rightRef, initialSkip, headExtra, defaultSound, rightSkipFrames = 0) {
  closePreview();
  if (!rightRef || !clip?.file) return null;

  // 上传时已统一转成 24fps 源片，clip.file 直接就是对比和模型看到的那一份
  const originRef = clip.file;
  const state = ensureState(node);
  let skip = Math.max(0, Number(initialSkip) || 0);
  // 右侧视频自身要跳过的帧数（步预览第 2 段起含开头 join 帧接续，成片对比为 0）。
  // 两边都按「段内有效帧号」走：左片第 skip+c 帧对右片第 rightSkip+c 帧。
  let rightSkip = Math.max(0, Number(rightSkipFrames) || 0);
  let offset = (skip - rightSkip) / VIDEO_FPS;

  const mask = mk("div", "jp2-viewer");
  const box = mk("div", "jp2-cmp");
  box.dataset.dir = state.compareDir === "tb" ? "tb" : "lr";

  const bar = mk("div", "jp2-viewer-bar");
  const head = mk("div", "jp2-cmphead");
  const frameLabel = mk("span", "jp2-cmpframe", `从第 ${skip} 帧开始`);
  head.appendChild(frameLabel);
  if (headExtra) head.append(...headExtra);
  bar.appendChild(head);
  const close = mk("button", "jp2-viewer-close", "\u00d7");
  close.type = "button";
  close.title = "关闭（Esc）";
  close.addEventListener("click", closePreview);
  bar.appendChild(close);

  const panes = mk("div", "jp2-cmppanes");
  const pane = (url) => {
    const wrap = mk("div", "jp2-cmppane");
    const video = mk("video", "jp2-cmpmedia");
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    wrap.appendChild(video);
    panes.appendChild(wrap);
    return video;
  };
  // 跟单独播放一致：地址带时间戳，强制每次打开都重新取文件。
  // 只带 v=mtime 的话，卡片在文件写一半时抓到过早 mtime 生成的地址会被浏览器缓存住
  // 半截 mp4，视频元素卡在坏状态（duration 读不到 → 逐帧/拖动/播放全失效、画面黑）。
  const liveUrl = (r) => {
    const base = viewUrl(r);
    return `${base}${base.includes("?") ? "&" : "?"}jp2live=${Date.now()}`;
  };
  const origin = pane(liveUrl(originRef));
  const made = pane(liveUrl(rightRef));

  const ctrl = mk("div", "jp2-cmpbar");
  const play = mk("button", "jp2-dry", "\u25b6 播放");
  play.type = "button";
  // 逐帧比对：按 24fps 一格一格走，停下来也不影响对齐（两边都按帧号算）
  const prevFrame = mk("button", "jp2-dry jp2-stepbtn", "\u2039 上一帧");
  prevFrame.type = "button";
  prevFrame.title = "后退一帧（两路一起走）";
  const nextFrame = mk("button", "jp2-dry jp2-stepbtn", "下一帧 \u203a");
  nextFrame.type = "button";
  nextFrame.title = "前进一帧（两路一起走）";
  const seek = mk("input", "jp2-cmpseek");
  seek.type = "range";
  seek.min = "0";
  seek.max = "1000";
  seek.value = "0";
  seek.title = "拖到任意位置，两边一起走";
  const clock = mk("span", "jp2-cmpclock", "第 1 帧");
  ctrl.append(prevFrame, play, nextFrame, seek, clock);

  // 声音切换：两路都有声音，一起开会对不上拍（原片起点不同 + AAC 接缝），一次只听一边。
  // 默认听右侧（成片对比听替换声；步预览无音轨，由调用方指定听原片声）。
  const setSound = (which) => {
    origin.muted = which !== "origin";
    made.muted = which !== "made";
    for (const btn of soundBtns) btn.classList.toggle("jp2-on", btn.dataset.sound === which);
  };
  const soundBtns = [["origin", "原片声"], ["made", "替换声"], ["none", "静音"]].map(([key, label]) => {
    const btn = mk("button", "jp2-dry", label);
    btn.type = "button";
    btn.dataset.sound = key;
    btn.title = "对比视图里听哪一边的声音（一次只开一边，两路一起响会对不上拍）";
    btn.addEventListener("click", () => setSound(key));
    return btn;
  });
  const soundWrap = mk("span", "jp2-cmpsound");
  soundWrap.append(...soundBtns);
  ctrl.appendChild(soundWrap);
  setSound(defaultSound || "made");

  box.append(bar, panes, ctrl);
  mask.appendChild(box);
  mask.addEventListener("click", (event) => {
    if (event.target === mask) closePreview();
  });
  document.body.appendChild(mask);
  document.addEventListener("keydown", onViewerKey);
  viewerEl = mask;

  let playing = false;
  // 当前停在第几帧（段内，从 0 数）。逐帧、拖条都改这个数，再据此把两路 seek 过去 ——
  // 直接加减 currentTime 会在帧边界上抖（0.05s 减一帧还可能落在同一帧里，看着像没反应）
  let frameCursor = 0;
  const both = [origin, made];
  const frameTotal = () => (Number(made.duration)
    ? Math.max(1, Math.round(made.duration * VIDEO_FPS) - rightSkip) : 0);
  // 时间 → 帧号一律向下取整。用 round 的话，帧中点（n+0.5）会算成 n+1，
  // 逐帧按钮就会「点一下走两格」（真机上改完 currentTime 还会补一次 timeupdate 再算一遍）
  const frameAt = (time) => Math.max(0, Math.floor((Number(time) || 0) * VIDEO_FPS + 1e-6) - rightSkip);
  const seekOrigin = (time) => {
    // 边距必须小于半帧（1/48≈0.0208s）：原来留 0.05s 会把原片最后一帧夹掉，
    // 段 2 只剩 57 帧能动、第 58 帧原地不动。跟右侧一样只退 0.001s。
    const limit = Math.max(0, (Number(origin.duration) || 0) - 0.001);
    try { origin.currentTime = Math.min(Math.max(0, time), limit); } catch (error) { /* 还没元数据就算了 */ }
  };
  // 帧号 → 该帧中点。两边都按同一个帧号算，不再拿 made.currentTime 反推原片位置：
  // 浏览器把 made 钉在 duration-0.001 时，反推会把原片带偏半帧甚至一帧。
  const frameTime = (frame) => (Math.max(0, frame) + rightSkip + 0.5) / VIDEO_FPS;
  const originTime = (frame) => (skip + Math.max(0, frame) + 0.5) / VIDEO_FPS;

  /** 画帧号 / 进度条，不碰视频。 */
  const paint = () => {
    const total = frameTotal();
    const last = Math.max(0, total - 1);
    if (total) frameCursor = Math.min(Math.max(0, frameCursor), last);
    seek.value = String(total ? Math.round((frameCursor / Math.max(1, last)) * 1000) : 0);
    // 到头了就说一声：不然一直在第一帧上点「上一帧」，看着就像按钮坏了
    const edge = total && frameCursor === 0 ? " · 已是开头"
      : total && frameCursor === last ? " · 已是结尾" : "";
    clock.textContent = total ? `第 ${frameCursor + 1} 帧 / 共 ${total} 帧${edge}` : "第 1 帧";
  };

  /** 播放中原片跟着替换片走（连续时间）；只有漂移超过半帧才纠偏，避免每帧 seek 卡顿。
   *  暂停态的逐帧/拖条不走这里，直接按帧号钉两边，见 goFrame()。 */
  const alignOrigin = (force) => {
    const t = Number(made.currentTime) || 0;
    if (force || Math.abs((Number(origin.currentTime) || 0) - (offset + t)) > 0.12) {
      seekOrigin(offset + t);
    }
  };

  /** 播放中：以视频自己的时间为准，顺手把原片拉齐。
   *
   *  只有播放时才能用 currentTime 反推帧号 —— 逐帧/拖条是我们自己把视频 seek 到
   *  `n/24 + 0.5/24`（帧中点），这之后浏览器会补一次 timeupdate，若在这里 `round`
   *  一次就会算出 n+1：于是「点一下下一帧跳两帧」、「点上一帧退回去马上又前进一帧」。
   */
  const sync = () => {
    if (playing) frameCursor = frameAt(made.currentTime);
    alignOrigin(false);
    paint();
  };

  /** 暂停态：按帧号把两路钉到同一帧（落在帧中间，避开 seek 停在边界上的问题）。
   *  原片不再读 made.currentTime，直接用 skip + 帧号算，避免末帧 clamp 把两边错开。 */
  const goFrame = (frame) => {
    const total = frameTotal();
    if (!total) {
      clock.textContent = "视频还在加载…";
      return;
    }
    frameCursor = Math.min(Math.max(0, frame), Math.max(0, total - 1));
    const madeT = frameTime(frameCursor);
    try {
      made.currentTime = Math.min(madeT, Math.max(0, (Number(made.duration) || 0) - 0.001));
    } catch (error) {
      return;   // 还没元数据，点了也没用
    }
    seekOrigin(originTime(frameCursor));
    paint();
  };

  made.addEventListener("loadeddata", () => {
    frameCursor = 0;
    goFrame(0);
  });
  origin.addEventListener("loadeddata", () => { seekOrigin(offset); sync(); });
  // 两块面板的宽高按原片比例固定成同一份：替换片哪怕分辨率不同，显示框也完全对齐
  origin.addEventListener("loadedmetadata", () => {
    const w = Number(origin.videoWidth) || 0;
    const h = Number(origin.videoHeight) || 0;
    if (w && h) box.style.setProperty("--cmp-ar", `${w} / ${h}`);
  });
  made.addEventListener("timeupdate", sync);
  made.addEventListener("ended", () => {
    playing = false;
    play.textContent = "\u25b6 播放";
    for (const video of both) video.pause?.();
    frameCursor = Math.max(0, frameTotal() - 1);   // 播完停在最后一帧，帧号跟着对上
    goFrame(frameCursor);                          // 两路都钉到这一帧，别让播放漂移留在末帧
  });

  const stepFrame = (delta) => {
    for (const video of both) video.pause?.();
    playing = false;
    play.textContent = "\u25b6 播放";
    const total = frameTotal();
    const last = Math.max(0, total - 1);
    // 已经到头就别再 seek：否则 made 被 clamp 在原帧，原片却被重新钉一帧，看着像「下一帧还在动」。
    if (total && ((delta > 0 && frameCursor >= last) || (delta < 0 && frameCursor <= 0))) {
      paint();
      return;
    }
    goFrame(frameCursor + delta);
  };
  prevFrame.addEventListener("click", () => stepFrame(-1));
  nextFrame.addEventListener("click", () => stepFrame(1));

  play.addEventListener("click", async () => {
    if (playing) {
      for (const video of both) video.pause?.();
      playing = false;
      play.textContent = "\u25b6 播放";
      return;
    }
    seekOrigin(offset + (Number(made.currentTime) || 0));
    playing = true;   // 先置位：play() 一起播就有 timeupdate，晚置位会让帧号停在原地
    try {
      await Promise.all(both.map((video) => video.play?.()));
      play.textContent = "\u23f8 暂停";
    } catch (error) {
      playing = false;
      console.warn("[H3俭朴2] 对比播放失败:", error);
    }
  });
  seek.addEventListener("input", () => {
    const total = frameTotal();
    if (!total) return;
    goFrame(Math.round((Number(seek.value) / 1000) * (total - 1)));
  });

  /** 步预览选段时换两侧起点；两路保持当前段内帧号，重钉到同一帧。 */
  const setSkip = (nextSkip, nextRightSkip = 0) => {
    for (const video of both) video.pause?.();
    playing = false;
    play.textContent = "\u25b6 播放";
    skip = Math.max(0, Number(nextSkip) || 0);
    rightSkip = Math.max(0, Number(nextRightSkip) || 0);
    offset = (skip - rightSkip) / VIDEO_FPS;
    frameLabel.textContent = `从第 ${skip} 帧开始`;
    paint();
    try {
      made.currentTime = Math.min(frameTime(frameCursor), Math.max(0, (Number(made.duration) || 0) - 0.001));
    } catch (error) { /* 还没元数据就算了 */ }
    seekOrigin(originTime(frameCursor));
  };
  return { mask, setSkip };
}

/** 成片卡片对比：左侧按成片覆盖的那段原片起点（0/107/192…）对齐。 */
async function openCompare(node, clip, stage, ref) {
  if (!ref) return;
  if (!clip?.file) return setStatus(node, "这段还没有原片，没法对比", "err");
  const seg = Number(ref.segment) || 1;
  return compareViewer(node, clip, ref, segmentMadeStartFrame(node, clip, seg), null, "made")?.mask;
}

/**
 * 步预览卡片对比：右侧固定 latest.mp4（不认段号），左侧由用户选「原片第几段」。
 * 步预览解的是该段采样的整段 latent（含第 2 段起开头那 join 帧接续），
 * 所以第 2 段起右侧跳掉前 join 帧，左侧原片也按砍掉接续后的起点对齐（0/107/192…），
 * 跟成片对比同一口径，不把重叠帧当成新画面来比。
 */
async function openPreviewCompare(node, clip, previewRef) {
  if (!previewRef) return;
  if (!clip?.file) return setStatus(node, "这段还没有原片，没法对比", "err");
  const total = Math.max(1, segmentCountOf(node, clip) || 1);
  // latest.mp4 每步滚动覆盖、不认段号：本次会话提交过一采就用提交时记下的段号；
  // 重启后盘上留着上次的 latest.mp4，就取一采已落盘的最大段号（最近写的是最后一段）。
  const madeSegs = (clip?.results?.first || [])
    .map((r) => Number(r.segment) || segmentFromName(r.name))
    .filter((n) => n > 0);
  const lastMade = madeSegs.length ? Math.max(...madeSegs) : 1;
  const ui = node?._jp2 || {};
  // 整批跑运行中 latest.mp4 是「当前正在跑的那一段」：按状态栏同一口径取 segmentsDone+1，
  // 否则第 1 段会被当成最后一段，对比时白白裁掉接续帧。
  const liveSeg = ui.running && ui.activityScope === "all"
    ? (Number(ui.segmentsDone) || 0) + 1
    : 0;
  const activeSeg = ui.running ? Number(ui.stepPreviewSeg) || 0 : 0;
  const defSeg = Math.min(total, Math.max(1, liveSeg || activeSeg || lastMade || 1));
  const pickLabel = mk("span", "jp2-cmpframe", "原片第");
  const sel = mk("select", "jp2-cmpseg");
  for (let s = 1; s <= total; s++) {
    const opt = mk("option", null, `第 ${s} 段`);
    opt.value = String(s);
    sel.appendChild(opt);
  }
  sel.value = String(defSeg);
  sel.title = "latest.mp4 不认段号，选它当前对应原片的哪一段来对比";
  // 第 2 段起右侧步预览跳过前 join 帧接续，左侧原片从砍掉接续后的起点放，两边对齐。
  const skipOf = (seg) => ({
    left: segmentMadeStartFrame(node, clip, seg),
    right: seg > 1 ? joinFramesOf(node, clip) : 0,
  });
  const start = skipOf(defSeg);
  const viewer = compareViewer(node, clip, previewRef, start.left,
    [pickLabel, sel, mk("span", "jp2-cmpframe", "段")], "origin", start.right);
  if (viewer) {
    sel.addEventListener("change", () => {
      const seg = Math.min(total, Math.max(1, Number(sel.value) || 1));
      const next = skipOf(seg);
      viewer.setSkip(next.left, next.right);
    });
  }
  return viewer?.mask;
}

// ---------- 原生 widget 隐藏 ----------

function hideWidget(widget) {
  if (!widget) return;
  widget.options = widget.options || {};
  widget.options.hidden = true;
  widget.options.canvasOnly = true;
  widget.hidden = true;
  widget.type = "hidden";
  widget.computeSize = () => [0, -4];
}

function hideNativeWidgets(node) {
  for (const name of HIDDEN_WIDGETS) hideWidget(widgetOf(node, name));
}

/**
 * 这一阶段节点不向外输出任何数据（nodes.py 的 RETURN_TYPES 已经是空）。
 * 这里再清一次，是为了老进程 / 老缓存里还留着 7 个输出口时也能立刻变干净。
 */
function stripOutputs(node) {
  if (!node.outputs || node.outputs.length === 0) return;
  node.outputs = [];
  node.size = node.computeSize();
}

/** 面板改值 → 写回原生 widget，后端 execute 读到的就是同一个值。 */
function setWidgetValue(node, name, value) {
  const widget = widgetOf(node, name);
  if (!widget) return false;
  widget.value = value;
  try {
    widget.callback?.(value);
  } catch (error) {
    console.warn("[H3俭朴2] widget callback 异常:", error);
  }
  return true;
}

// ---------- 样式 ----------

const STYLE_ID = "h3jianpu2-style";

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.jp2-root{display:flex;flex-direction:column;gap:8px;width:100%;height:${UI_HEIGHT}px;box-sizing:border-box;
  font:12px/1.4 ui-sans-serif,system-ui,"Segoe UI",sans-serif;color:var(--input-text,#ddd);}
.jp2-track{flex:0 0 auto;display:flex;align-items:center;gap:8px;height:86px;padding:6px 8px;
  box-sizing:border-box;border:1px solid var(--border-color,#4a4a4a);border-radius:8px;
  background:var(--comfy-input-bg,#2b2b2b);}
.jp2-scroller{flex:1 1 auto;min-width:0;height:100%;display:flex;align-items:center;gap:8px;
  overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;}
.jp2-sum{flex:0 0 auto;font-size:10px;line-height:1.35;color:#8a8a8a;text-align:right;
  white-space:pre;border-left:1px solid var(--border-color,#4a4a4a);padding-left:8px;}
.jp2-clip{position:relative;flex:0 0 auto;width:92px;height:64px;border-radius:6px;overflow:hidden;
  cursor:pointer;border:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.25);
  display:flex;flex-direction:column;justify-content:flex-end;}
.jp2-clip:hover{border-color:rgba(120,170,255,.7);}
.jp2-clip.jp2-active{border-color:#6aa6ff;box-shadow:0 0 0 1px #6aa6ff inset;}
.jp2-thumbbg{position:absolute;inset:0;overflow:hidden;opacity:.78;}
.jp2-thumbbg video,.jp2-thumbbg canvas{width:100%;height:100%;object-fit:cover;display:block;}
.jp2-idx{position:absolute;top:3px;left:4px;padding:0 4px;border-radius:3px;
  font-size:10px;background:rgba(0,0,0,.6);color:#fff;}
/* 片段编号摆左下角（压在上面那层 16px 渐隐之上），6 位定宽，和合并片文件名前缀一致 */
.jp2-idx-bl{top:auto;bottom:3px;z-index:1;font-variant-numeric:tabular-nums;}
.jp2-tools{position:absolute;top:2px;right:3px;display:flex;gap:2px;opacity:.92;}
.jp2-clip:hover .jp2-tools,.jp2-drop:hover .jp2-tools{opacity:1;}
.jp2-tool{width:15px;height:15px;padding:0;border:0;border-radius:3px;cursor:pointer;
  background:rgba(0,0,0,.62);color:#fff;font-size:10px;line-height:15px;text-align:center;}
.jp2-tool:hover{background:rgba(120,170,255,.85);color:#fff;}
/* 移除原片按钮的第一下：变红变宽问「删?」，和成片卡片的双点删除一个语气 */
.jp2-tool-armed{width:auto;min-width:22px;padding:0 3px;background:rgba(170,54,54,.92);
  color:#fff;box-shadow:0 0 0 1px rgba(224,133,133,.9);}
/* 已忽略的那一路：按钮压暗，和它所在的格子一个语气（格子本身是 .jp2-ignored） */
.jp2-tool-off{background:rgba(96,96,96,.9);color:rgba(255,255,255,.72);}
/* 底部留一点暗角，序号和图标在亮画面上也看得清（文件名已挪到 tooltip） */
.jp2-clip::after{content:"";position:absolute;left:0;right:0;bottom:0;height:16px;pointer-events:none;
  background:linear-gradient(transparent,rgba(0,0,0,.55));}
.jp2-add{flex:0 0 auto;width:92px;height:64px;border-radius:6px;cursor:pointer;
  border:1px dashed var(--border-color,#5a5a5a);background:transparent;color:inherit;
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;}
.jp2-add:hover{border-color:#6aa6ff;color:#8bbaff;}
.jp2-add b{font-size:16px;font-weight:400;line-height:1;}
.jp2-params{flex:0 0 auto;display:flex;flex-direction:column;gap:6px;
  padding:8px;box-sizing:border-box;border:1px solid var(--border-color,#4a4a4a);
  border-radius:8px;background:var(--comfy-input-bg,#2b2b2b);}
/* 玩法独占一行，右边挂一个小的「高级设置」按钮；剩下 4 个参数两列排在下面 */
.jp2-modeline{display:flex;align-items:center;gap:8px;}
.jp2-modeline .jp2-param{flex:1 1 auto;}
.jp2-advbtn{flex:0 0 auto;height:22px;padding:0 9px;border-radius:5px;cursor:pointer;
  font:inherit;font-size:10px;color:#9fb4d0;white-space:nowrap;
  border:1px solid rgba(106,166,255,.4);background:rgba(106,166,255,.1);}
.jp2-advbtn:hover{background:rgba(106,166,255,.24);color:#dce9ff;}
.jp2-paramgrid{display:grid;grid-template-columns:1fr 1fr;gap:6px 12px;}
/* 高级设置面板：两个字段，沿用参数框的宽度与输入框样式 */
.jp2-advbox{width:280px;gap:10px;}
.jp2-field.jp2-advcheck{flex-direction:row;align-items:center;justify-content:flex-start;gap:7px;cursor:pointer;}
.jp2-field.jp2-advcheck .jp2-field-label{font-size:11px;}
.jp2-checkbox{width:15px;height:15px;accent-color:#6aa6ff;cursor:pointer;margin:0;}
.jp2-advbox .jp2-input{height:24px;padding:0 6px;border-radius:5px;font:inherit;font-size:11px;
  color:#e8edf6;background:rgba(0,0,0,.42);border:1px solid rgba(140,160,200,.35);box-sizing:border-box;}
.jp2-advbox select.jp2-input{cursor:pointer;}
.jp2-advhint{font-size:10px;line-height:14px;color:#8a8a8a;}
.jp2-param{display:flex;align-items:center;gap:5px;font-size:11px;color:#9a9a9a;white-space:nowrap;}
.jp2-param input{flex:1 1 auto;min-width:0;width:0;height:22px;box-sizing:border-box;padding:0 4px;
  text-align:right;border-radius:4px;border:1px solid var(--border-color,#4a4a4a);
  background:var(--comfy-menu-bg,#1e1e1e);color:inherit;font:inherit;}
.jp2-param select{flex:1 1 auto;min-width:0;height:22px;box-sizing:border-box;padding:0 2px;
  border-radius:4px;border:1px solid var(--border-color,#4a4a4a);
  background:var(--comfy-menu-bg,#1e1e1e);color:inherit;font:inherit;}
.jp2-unit{color:#6f6f6f;}
.jp2-stepper{flex:1 1 auto;min-width:0;display:flex;align-items:center;height:22px;box-sizing:border-box;
  border:1px solid var(--border-color,#4a4a4a);border-radius:4px;overflow:hidden;
  background:var(--comfy-menu-bg,#1e1e1e);}
.jp2-step{flex:0 0 auto;width:20px;height:100%;padding:0;border:0;cursor:pointer;
  background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1;}
.jp2-step:hover:not(:disabled){background:rgba(120,170,255,.18);color:#8bbaff;}
.jp2-step:disabled{opacity:.3;cursor:default;}
.jp2-stepval{flex:1 1 auto;min-width:0;text-align:center;font-size:11px;}
.jp2-editor{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:7px;
  padding:8px;box-sizing:border-box;border:1px solid var(--border-color,#4a4a4a);border-radius:8px;
  background:var(--comfy-input-bg,#2b2b2b);}
/* 编辑区里那一叠字段撑满高度：面板富余的那点空间给两个提示词框，而不是空在底下 */
.jp2-editor>.jp2-fields{flex:1 1 auto;min-height:0;}
.jp2-head{display:flex;align-items:center;gap:6px;font-size:11px;color:#8a8a8a;}
.jp2-fields{display:flex;flex-direction:column;gap:7px;}
.jp2-media-row{display:flex;align-items:stretch;gap:8px;}
.jp2-drop{position:relative;box-sizing:border-box;border-radius:8px;cursor:pointer;
  border:1px dashed var(--border-color,#5a5a5a);background:rgba(0,0,0,.16);overflow:hidden;
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;
  min-height:78px;}
.jp2-depth{flex:0 0 120px;min-height:84px;}
/* 素材区：上面参考视频（最多 3 路），下面参考图（最多 9 张） */
.jp2-assets{display:flex;flex-direction:column;gap:5px;padding:7px 8px 8px;box-sizing:border-box;
  border:1px solid var(--border-color,#4a4a4a);border-radius:8px;background:var(--comfy-input-bg,#2b2b2b);}
.jp2-sechead{display:flex;align-items:baseline;gap:6px;font-size:10px;color:#9a9a9a;}
.jp2-seccount{font-size:10px;color:#6f6f6f;}
.jp2-vids{display:flex;align-items:stretch;gap:6px;overflow-x:auto;overflow-y:hidden;padding-bottom:2px;}
/* 每一格固定按 4:3 排（宽 120 → 高 90），不随格数拉伸：
   格子一多就横向滚动（.jp2-vids 已有 overflow-x），画面比例永远是 4:3 */
.jp2-vidslot{flex:0 0 auto;width:120px;aspect-ratio:4/3;}
/* 槽左上角的槽号（1/2/3 = H3 的第几路参考视频）：槽里的片子换来换去，
   按号认位比按内容起名稳 */
.jp2-slotname{position:absolute;top:2px;left:2px;z-index:2;padding:0 4px;border-radius:3px;
  font-size:10px;line-height:14px;font-weight:600;background:rgba(0,0,0,.66);color:#dfe6f2;
  pointer-events:none;}
/* 第三路占位：留个加号，暂时不接 */
.jp2-vidslot.jp2-parked{cursor:default;opacity:.45;}
.jp2-vidslot.jp2-parked:hover{border-color:var(--border-color,#5a5a5a);background:rgba(0,0,0,.16);}
/* 一键生成：空槽里的小按钮 + 跑起来时的呼吸边框 */
.jp2-genbtn{flex:0 0 auto;width:88px;height:18px;padding:0;margin-top:1px;cursor:pointer;
  border:1px solid rgba(140,180,255,.45);border-radius:9px;font:inherit;font-size:10px;
  line-height:16px;color:#bcd6ff;background:rgba(90,140,230,.16);}
.jp2-genbtn:hover:not(:disabled){background:rgba(120,170,255,.34);color:#fff;border-color:#8bbaff;}
.jp2-genbtn:disabled{opacity:.55;cursor:default;}
.jp2-drop.jp2-busy{border-color:#c9a227;background:rgba(201,162,39,.1);cursor:progress;}
.jp2-drop.jp2-busy .jp2-plus{color:#e0be5c;font-size:13px;}
.jp2-drop.jp2-busy .jp2-dropcap{color:#e0be5c;}
.jp2-drop:hover{border-color:#6aa6ff;background:rgba(120,170,255,.09);}
.jp2-drop.jp2-filled{border-style:solid;border-color:var(--border-color,#4a4a4a);}
.jp2-drop.jp2-filled:hover{border-color:#6aa6ff;}
/* 已忽略的参考视频：文件还在，只是这次不喂给 H3 —— 淡下来、文件名划掉，开关还在工具条上 */
.jp2-drop.jp2-ignored{border-style:dashed;border-color:#5a5a5a;background:rgba(120,120,120,.06);}
.jp2-drop.jp2-ignored .jp2-media{opacity:.4;}
.jp2-drop.jp2-ignored .jp2-dropname{text-decoration:line-through;color:#8a8a8a;}
.jp2-drop.jp2-ignored:hover{border-color:#6aa6ff;}
.jp2-plus{font-size:20px;font-weight:400;line-height:1;color:#8a8a8a;}
.jp2-drop:hover .jp2-plus,.jp2-refadd:hover{color:#8bbaff;}
.jp2-dropcap{font-size:11px;color:#8a8a8a;}
.jp2-media{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#111;}
/* 已填槽的底条：文件名 + 常驻的「重新生成」。原来重生藏在右上角三个小图标里，
   已有深度视频时几乎没人找得到 —— 2026-12-02 改成看得见的文字按钮。 */
.jp2-dropbar{position:absolute;left:0;right:0;bottom:0;z-index:2;display:flex;align-items:center;gap:3px;
  padding:2px 3px;background:linear-gradient(transparent,rgba(0,0,0,.86));}
.jp2-dropname{flex:1 1 auto;min-width:0;padding:0;font-size:10px;color:#fff;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.jp2-redo{flex:0 0 auto;height:16px;padding:0 5px;border-radius:8px;cursor:pointer;font:inherit;
  font-size:10px;line-height:14px;color:#bcd6ff;border:1px solid rgba(140,180,255,.55);
  background:rgba(18,28,46,.86);}
.jp2-redo:hover:not(:disabled){background:rgba(120,170,255,.42);color:#fff;border-color:#8bbaff;}
.jp2-redo:disabled{opacity:.62;cursor:default;}
.jp2-refs{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px;justify-content:center;}
.jp2-refhead{display:flex;align-items:center;justify-content:space-between;font-size:10px;color:#8a8a8a;}
.jp2-refcount{color:#6f6f6f;}
.jp2-refrow{display:flex;align-items:center;gap:6px;min-width:0;}
.jp2-refstrip{flex:0 1 auto;min-width:0;display:flex;align-items:center;gap:6px;
  overflow-x:auto;overflow-y:hidden;padding-bottom:3px;}
.jp2-refstrip::-webkit-scrollbar{height:6px;}
.jp2-refstrip::-webkit-scrollbar-button{display:none;width:0;height:0;}
.jp2-refstrip::-webkit-scrollbar-thumb{border-radius:3px;background:rgba(180,195,215,.45);}
.jp2-refstrip::-webkit-scrollbar-track{background:transparent;}
.jp2-ref{position:relative;flex:0 0 auto;width:64px;height:64px;border-radius:6px;overflow:hidden;
  cursor:pointer;border:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.3);}
.jp2-ref:hover{border-color:#6aa6ff;}
.jp2-ref img{width:100%;height:100%;object-fit:cover;display:block;}
.jp2-ref .jp2-idx{top:1px;left:2px;font-size:9px;padding:0 3px;}
/* 每张参考图三个小按钮，分开摆不打架：右上角替换（↻，和视频槽同一个图标）/移除（×）、左下角忽略（⊘）。
   平时藏起来，hover 或者已经忽略时露出来 —— 已忽略的那张 ⊘ 常亮，一眼能看出来。 */
.jp2-reftools{position:absolute;top:1px;right:2px;display:flex;gap:2px;opacity:0;transition:opacity .12s;}
.jp2-ref:hover .jp2-reftools{opacity:1;}
.jp2-refignore{position:absolute;left:1px;bottom:1px;width:15px;height:15px;padding:0;border:0;
  border-radius:3px;background:rgba(0,0,0,.7);color:#fff;font-size:10px;line-height:15px;
  text-align:center;cursor:pointer;opacity:0;transition:opacity .12s;}
.jp2-ref:hover .jp2-refignore{opacity:1;}
.jp2-refbtn{width:15px;height:15px;padding:0;border:0;border-radius:3px;background:rgba(0,0,0,.7);
  color:#fff;font-size:10px;line-height:15px;text-align:center;cursor:pointer;}
.jp2-refbtn:hover{background:rgba(120,170,255,.85);}
.jp2-ref.jp2-refoff{border-style:dashed;border-color:#5a5a5a;background:rgba(120,120,120,.08);}
.jp2-ref.jp2-refoff img{opacity:.32;filter:grayscale(1);}
.jp2-ref.jp2-refoff .jp2-refignore{opacity:1;color:#ffd479;border:1px solid rgba(255,212,121,.5);}
.jp2-refadd{flex:0 0 auto;width:64px;height:64px;border-radius:6px;cursor:pointer;
  border:1px dashed var(--border-color,#5a5a5a);background:transparent;color:#8a8a8a;
  font-size:18px;line-height:1;display:flex;align-items:center;justify-content:center;}
.jp2-refadd:hover{border-color:#6aa6ff;}
.jp2-refadd[disabled]{opacity:.3;cursor:default;}
.jp2-viewer{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.72);display:flex;
  align-items:center;justify-content:center;padding:24px;}
.jp2-viewer-box{display:flex;flex-direction:column;gap:6px;max-width:min(1100px,92vw);
  max-height:92vh;padding:10px;border-radius:10px;background:var(--comfy-menu-bg,#1e1e1e);
  border:1px solid var(--border-color,#4a4a4a);box-shadow:0 12px 40px rgba(0,0,0,.55);}
.jp2-viewer-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;
  font-size:12px;color:#cfcfcf;}
.jp2-viewer-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.jp2-viewer-close{position:relative;z-index:10;flex:0 0 auto;width:26px;height:26px;padding:0;
  border:0;border-radius:4px;background:rgba(0,0,0,.35);color:#fff;cursor:pointer;
  font-size:16px;line-height:1;}
.jp2-viewer-close:hover{background:rgba(255,80,80,.75);}
.jp2-viewer-media{display:block;max-width:88vw;max-height:76vh;background:#000;border-radius:6px;}
/* 小选择框：复用预览那层遮罩，中间一列按钮（生成深度 / 生成遮罩…） */
.jp2-choice-box{display:flex;flex-direction:column;gap:6px;width:260px;padding:12px;
  border-radius:10px;background:var(--comfy-menu-bg,#1e1e1e);
  border:1px solid var(--border-color,#4a4a4a);box-shadow:0 12px 40px rgba(0,0,0,.55);}
.jp2-choice-title{font-size:12px;font-weight:600;color:#e6e6e6;}
.jp2-choice-hint{font-size:10px;line-height:14px;color:#8a8a8a;}
.jp2-choice-btn{width:100%;height:26px;padding:0 8px;border-radius:6px;cursor:pointer;
  font:inherit;font-size:11px;text-align:center;color:#dfe6f2;
  border:1px solid rgba(140,180,255,.4);background:rgba(90,140,230,.16);}
.jp2-choice-btn:hover{background:rgba(120,170,255,.34);color:#fff;border-color:#8bbaff;}
/* 还没实现的选项：留着位置，但一眼看出是半成品 */
.jp2-choice-btn--soon{color:#9a9a9a;border-color:rgba(255,255,255,.14);background:rgba(255,255,255,.04);}
.jp2-choice-btn--soon:hover{background:rgba(255,255,255,.1);color:#cfcfcf;border-color:rgba(255,255,255,.26);}
.jp2-choice-cancel{width:100%;height:22px;padding:0;border:0;border-radius:6px;
  font:inherit;font-size:10px;color:#8a8a8a;background:transparent;cursor:pointer;}
.jp2-choice-cancel:hover{color:#cfcfcf;background:rgba(255,255,255,.08);}
/* 批量报告：只读文本，长报告在框里滚，不把整个面板撑开 */
.jp2-report-box{width:min(620px,86vw);max-height:80vh;}
.jp2-report-text{margin:0;padding:8px 10px;max-height:62vh;overflow:auto;white-space:pre-wrap;
  word-break:break-all;font:11px/17px ui-monospace,Consolas,monospace;color:#d6dce6;
  border-radius:6px;background:rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.08);}

/* 参数框：生成遮罩前填三行（提示词 / 监控数量 / 扩散值），比按钮框宽一点 */
.jp2-param-box{width:300px;gap:8px;}
.jp2-field{display:flex;flex-direction:column;gap:3px;}
.jp2-field-label{font-size:10px;color:#cfd6e4;}
.jp2-input{height:24px;padding:0 6px;border-radius:5px;font:inherit;font-size:11px;
  color:#e8edf6;background:rgba(0,0,0,.42);border:1px solid rgba(140,160,200,.35);}
.jp2-input:focus{outline:none;border-color:#8bbaff;background:rgba(0,0,0,.55);}
.jp2-field-hint{font-size:9px;line-height:12px;color:#7d7d7d;}

/* 原片 vs 替换 对比浮层：左右并排 / 上下叠放，按同一个时钟走 */
.jp2-cmp{display:flex;flex-direction:column;gap:8px;max-width:min(1500px,94vw);
  max-height:94vh;padding:10px;border-radius:10px;background:var(--comfy-menu-bg,#1e1e1e);
  border:1px solid var(--border-color,#4a4a4a);box-shadow:0 12px 40px rgba(0,0,0,.55);}
/* 左上角只报「这一段从原片第几帧开始」，不再写秒 */
.jp2-cmphead{display:flex;align-items:center;gap:8px;min-width:0;}
.jp2-cmpframe{font-size:11px;color:#cfcfcf;font-variant-numeric:tabular-nums;}
.jp2-cmpseg{height:22px;padding:0 5px;border:1px solid var(--border-color,#4a4a4a);border-radius:3px;
  background:var(--comfy-menu-bg,#1e1e1e);color:#e8e8e8;font:inherit;font-size:11px;cursor:pointer;}
.jp2-viewer-bar .jp2-dry.jp2-on{border-color:#6aa6ff;color:#8bbaff;background:rgba(106,166,255,.12);}
.jp2-cmppanes{display:flex;gap:8px;min-height:0;justify-content:center;align-items:center;}
.jp2-cmp[data-dir="tb"] .jp2-cmppanes{flex-direction:column;}
/* 两块的宽高由同一个比例（原片）算出来，所以左右两路显示尺寸完全一致；
   替换片分辨率不同也不会一大一小，逐帧比对时像素位置能对上 */
.jp2-cmppane{position:relative;flex:0 0 auto;height:64vh;aspect-ratio:var(--cmp-ar,9 / 16);
  max-width:46vw;background:#000;border-radius:6px;overflow:hidden;}
.jp2-cmp[data-dir="tb"] .jp2-cmppane{height:34vh;max-width:100%;}
.jp2-cmpmedia{display:block;width:100%;height:100%;object-fit:cover;background:#000;}
.jp2-cmpbar{display:flex;align-items:center;gap:8px;font-size:11px;color:#9a9a9a;}
.jp2-stepbtn{padding:0 6px;}
.jp2-cmpseek{flex:1 1 auto;min-width:80px;accent-color:#6aa6ff;}
.jp2-cmpclock{flex:0 0 auto;font-variant-numeric:tabular-nums;color:#cfcfcf;min-width:118px;
  text-align:right;}

/* 结果卡片右上角：重采 / 对比 / 删除 三个小按钮 */
.jp2-resacts{position:absolute;right:3px;top:3px;display:flex;gap:3px;opacity:.82;}
.jp2-resitem:hover .jp2-resacts{opacity:1;}
.jp2-mini{height:17px;padding:0 5px;border-radius:3px;cursor:pointer;font:inherit;font-size:9px;
  line-height:15px;border:1px solid rgba(255,255,255,.35);background:rgba(0,0,0,.66);color:#eaeaea;}
.jp2-mini:hover{border-color:#6aa6ff;color:#8bbaff;background:rgba(0,0,0,.85);}
/* 删除：点第一下变成「删?」，1.8 秒内再点才真删，避免手滑 */
.jp2-mini-del{min-width:17px;padding:0 4px;border-color:rgba(224,133,133,.45);color:#e0a8a8;}
.jp2-mini-del:hover,.jp2-mini-del[data-armed="1"]{border-color:#e08585;color:#fff;
  background:rgba(170,54,54,.9);}
/* 重采中：红圈 + 一圈往外扩的脉冲；跑完换成静止的绿圈，5 秒后自己消失 */
.jp2-resitem.jp2-regen{border-color:#e06a6a;box-shadow:0 0 0 2px rgba(224,90,90,.75),0 0 14px rgba(224,90,90,.35);}
.jp2-resitem.jp2-regen::after{content:"";position:absolute;inset:-2px;border:2px solid #e06a6a;
  border-radius:8px;pointer-events:none;animation:jp2-ring 1.5s ease-out infinite;}
@keyframes jp2-ring{0%{opacity:.85;transform:scale(1);}70%{opacity:.12;transform:scale(1.06);}
  100%{opacity:0;transform:scale(1.06);}}
.jp2-resitem.jp2-regen-done{border-color:#5ecf8a;
  box-shadow:0 0 0 2px rgba(94,207,138,.7),0 0 14px rgba(94,207,138,.3);}
.jp2-label{display:flex;align-items:center;gap:6px;font-size:11px;color:#9a9a9a;}
/* 提示词右上角的放大镜：点开是整页大字编辑器，小格子只用来「看一眼」 */
.jp2-zoom{margin-left:auto;height:16px;padding:0 4px;border:0;border-radius:4px;cursor:pointer;
  background:transparent;color:#7d7d7d;font:inherit;font-size:11px;line-height:16px;}
.jp2-zoom:hover{background:rgba(120,170,255,.2);color:#bcd6ff;}
.jp2-zoom-mask{position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.6);}
.jp2-zoom-panel{display:flex;flex-direction:column;width:min(1080px,92vw);height:min(760px,88vh);
  box-sizing:border-box;border:1px solid var(--border-color,#4a4a4a);border-radius:10px;overflow:hidden;
  background:var(--comfy-menu-bg,#1e1e1e);color:var(--input-text,#ddd);
  font:13px/1.6 ui-sans-serif,system-ui,"Segoe UI",sans-serif;box-shadow:0 18px 60px rgba(0,0,0,.6);}
.jp2-zoom-top{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:10px 12px;
  border-bottom:1px solid var(--border-color,#4a4a4a);}
.jp2-zoom-title{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;}
.jp2-zoom-count{flex:0 0 auto;font-size:11px;color:#8a8a8a;}
.jp2-zoom-area{flex:1 1 auto;width:100%;box-sizing:border-box;resize:none;padding:14px 16px;border:0;
  outline:none;background:transparent;color:inherit;font:inherit;font-size:15px;line-height:1.75;}
.jp2-zoom-foot{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:8px 12px;
  border-top:1px solid var(--border-color,#4a4a4a);font-size:11px;color:#8a8a8a;}
.jp2-zoom-foot>span{flex:1 1 auto;min-width:0;}
.jp2-zoom-done{flex:0 0 auto;height:26px;padding:0 14px;border-radius:6px;cursor:pointer;font-size:12px;
  border:1px solid #4a7fd0;background:rgba(106,166,255,.16);color:#b7d4ff;}
.jp2-zoom-done:hover{background:rgba(106,166,255,.28);}
/* 提示词标签旁的历史按钮 + 历史列表面板（复用 zoom 面板骨架） */
.jp2-hist{height:16px;padding:0 5px;border:0;border-radius:4px;cursor:pointer;
  background:transparent;color:#7d7d7d;font:inherit;font-size:11px;line-height:16px;white-space:nowrap;}
.jp2-hist:hover{background:rgba(120,170,255,.2);color:#bcd6ff;}
.jp2-hist-list{flex:1 1 auto;overflow:auto;padding:8px 12px;}
.jp2-hist-empty{padding:24px 8px;text-align:center;color:#8a8a8a;font-size:12px;}
.jp2-hist-item{padding:9px 11px;margin-bottom:8px;border:1px solid var(--border-color,#4a4a4a);
  border-radius:7px;background:rgba(0,0,0,.18);cursor:pointer;}
.jp2-hist-item:hover{border-color:#4a7fd0;background:rgba(106,166,255,.1);}
.jp2-hist-meta{display:flex;align-items:center;gap:8px;font-size:11px;color:#8a8a8a;margin-bottom:5px;}
.jp2-hist-meta .seg{color:#b7d4ff;}
.jp2-hist-meta .zoom,.jp2-hist-meta .restore{color:#b7d4ff;cursor:pointer;}
.jp2-hist-meta .del{color:#e08c8c;cursor:pointer;}
.jp2-hist-meta .del:hover{color:#ff6b6b;}
.jp2-hist-meta .zoom{margin-left:auto;}
.jp2-hist-text{font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;
  max-height:3.2em;overflow:hidden;color:inherit;user-select:text;}
.jp2-histsave{height:16px;padding:0 6px;border:0;border-radius:4px;cursor:pointer;
  background:transparent;color:#8f8f8f;font:inherit;font-size:11px;line-height:16px;white-space:nowrap;}
.jp2-histsave:hover:not([disabled]){background:rgba(120,170,255,.2);color:#bcd6ff;}
.jp2-histsave[disabled]{opacity:.5;cursor:default;}
/* 分段提示词轨道：一整条原片，段块按帧位置铺开，相邻段重叠 5 帧 */
.jp2-segtl{flex:0 0 auto;padding:5px 6px;margin-bottom:2px;border-radius:5px;
  background:rgba(106,166,255,.06);border:1px solid rgba(106,166,255,.18);}
.jp2-segtl-head{display:flex;align-items:center;gap:6px;margin-bottom:4px;
  font-size:11px;color:#9fb4d0;white-space:nowrap;}
.jp2-segtl-head .jp2-segtl-hint{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;}
.jp2-segtl-hint{font-size:11px;color:#8a8a8a;}
/* 轨道：刻度底 + 绝对定位的段块，后一段压在前一段上，交叠那截就是重合区 */
.jp2-segtrack{position:relative;height:30px;border-radius:4px;overflow:hidden;
  border:1px solid rgba(106,166,255,.22);
  background:repeating-linear-gradient(90deg,rgba(255,255,255,.035) 0 1px,transparent 1px 10%);}
.jp2-segcell{position:absolute;top:0;bottom:0;display:flex;align-items:center;justify-content:center;
  padding:0 2px;cursor:pointer;overflow:hidden;box-sizing:border-box;
  border:1px solid rgba(106,166,255,.55);border-radius:3px;
  background:rgba(106,166,255,.16);color:#cfe0ff;font:inherit;font-size:11px;white-space:nowrap;}
/* 段块左端那截斜纹 = 与上一段重合的 5 帧 */
.jp2-segcell::before{content:"";position:absolute;left:0;top:0;bottom:0;
  width:var(--ov,0);background:rgba(255,255,255,.07);
  border-right:1px dashed rgba(180,215,255,.55);pointer-events:none;}
.jp2-segcell:hover{background:rgba(120,170,255,.32);color:#eaf2ff;}
.jp2-segcell.jp2-on{border-color:#8fc0ff;background:rgba(106,166,255,.42);color:#fff;
  box-shadow:inset 0 0 0 1px rgba(143,192,255,.5);}
.jp2-segcell.jp2-done:not(.jp2-on){color:#bfe8c6;border-color:rgba(120,200,140,.65);
  background:rgba(120,200,140,.16);}
.jp2-segcell.jp2-running{border-color:#ffb84d;color:#ffd79a;}
.jp2-segtl-prev,.jp2-segtl-off{height:18px;padding:0 6px;border-radius:3px;cursor:pointer;
  border:1px solid #4a4a4a;background:transparent;color:#9a9a9a;font:inherit;font-size:11px;line-height:16px;}
.jp2-segtl-prev:hover,.jp2-segtl-off:hover{background:rgba(120,170,255,.16);color:#cfe0ff;}
.jp2-segbtn{color:#8fce9f;}
.jp2-segbtn:hover{color:#c7f0ce;}
.jp2-hint{color:#8a8a8a;font-size:11px;padding:6px 2px;}
.jp2-prompt{width:100%;box-sizing:border-box;min-height:70px;flex:1 1 auto;resize:vertical;padding:6px;
  border-radius:4px;border:1px solid var(--border-color,#4a4a4a);
  background:var(--comfy-menu-bg,#1e1e1e);color:inherit;font:inherit;}
.jp2-param input:focus,.jp2-prompt:focus{outline:1px solid #6aa6ff;outline-offset:-1px;}
.jp2-runbar{flex:0 0 auto;display:flex;align-items:center;gap:8px;font-size:11px;color:#8a8a8a;}
.jp2-run{flex:0 0 auto;height:24px;padding:0 12px;border-radius:6px;cursor:pointer;font-size:12px;
  border:1px solid #4a7fd0;background:rgba(106,166,255,.14);color:#b7d4ff;}
.jp2-run:hover{background:rgba(106,166,255,.26);}
.jp2-run[disabled]{opacity:.5;cursor:default;}
.jp2-run2{border-color:#6f52b5;background:rgba(170,130,255,.16);color:#d6c6ff;}
.jp2-run2:hover{background:rgba(170,130,255,.3);}
.jp2-req{font-size:9px;color:#e0a07a;border:1px solid rgba(224,160,122,.45);
  border-radius:3px;padding:0 3px;line-height:12px;}
.jp2-reshost{flex:0 0 auto;display:flex;flex-direction:column;}
.jp2-res{display:flex;flex-direction:column;gap:7px;padding:8px;box-sizing:border-box;
  border:1px solid var(--border-color,#4a4a4a);border-radius:8px;background:rgba(0,0,0,.2);}
.jp2-reshead{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#9a9a9a;}
/* 结果区标题右侧：对比方向 + 清空，和卡片上的「对比」挨得近 */
.jp2-reshead-tools{display:flex;align-items:center;gap:8px;}
.jp2-param-sm{font-size:10px;gap:4px;color:#8a8a8a;}
.jp2-param-sm select{flex:0 0 auto;width:auto;height:18px;font-size:10px;}
.jp2-resclear{height:18px;padding:0 7px;border:1px solid var(--border-color,#4a4a4a);
  border-radius:3px;background:transparent;color:#8a8a8a;font:inherit;font-size:10px;cursor:pointer;}
.jp2-resclear:hover{border-color:#e08585;color:#e08585;}
.jp2-resbox{display:flex;flex-direction:column;gap:5px;padding:6px;box-sizing:border-box;
  border:1px solid var(--border-color,#3a3a3a);border-radius:6px;
  background:var(--comfy-menu-bg,#1e1e1e);}
.jp2-restitle{display:flex;align-items:center;justify-content:space-between;font-size:10px;color:#8a8a8a;}
.jp2-restag{flex:0 0 auto;}
.jp2-rescount{flex:0 0 auto;color:#6f6f6f;}
.jp2-resitem{position:relative;flex:0 0 auto;width:168px;height:96px;border-radius:6px;
  overflow:hidden;cursor:pointer;border:1px solid var(--border-color,#4a4a4a);background:#000;}
.jp2-resitem:hover{border-color:#6aa6ff;}
.jp2-resitem video,.jp2-resitem canvas{width:100%;height:100%;object-fit:cover;display:block;}
.jp2-resitem span{position:absolute;left:0;right:0;bottom:0;padding:2px 4px;font-size:10px;
  color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.82));white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;}
/* 步预览卡片：跟成片卡片同一套外观，只有 latest.mp4 真落盘了才出现 */
.jp2-steppreview .jp2-prevthumb{position:absolute;inset:0;}
.jp2-steppreview .jp2-prevthumb canvas{width:100%;height:100%;object-fit:cover;display:block;}

/* 大预览：整段画面按原始比例完整显示，比例不合的地方用黑底填满（不裁切、不拉伸） */
.jp2-livepanel{position:relative;flex:0 0 auto;height:300px;border-radius:8px;overflow:hidden;
  border:1px solid var(--border-color,#3a3a3a);background:#000;box-sizing:border-box;
  display:flex;align-items:center;justify-content:center;}
.jp2-livepanel img{display:none;max-width:100%;max-height:100%;width:auto;height:auto;
  object-fit:contain;background:#000;}
.jp2-livepanel[data-on="1"]{border-color:#c97a4a;}
.jp2-livepanel[data-on="1"] img{display:block;}
.jp2-livecap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  padding:0 12px;text-align:center;font-size:11px;color:#6f6f6f;pointer-events:none;}
.jp2-livepanel[data-on="1"] .jp2-livecap{display:none;}
.jp2-livebadge{display:none;}
.jp2-livepanel[data-on="1"] .jp2-livebadge{display:block;position:absolute;left:6px;top:6px;
  padding:1px 6px;border-radius:3px;font-size:10px;line-height:14px;color:#fff;
  background:rgba(201,122,74,.92);}
.jp2-livestep{display:none;position:absolute;right:6px;top:6px;padding:1px 6px;border-radius:3px;
  font-size:10px;line-height:14px;color:#e8e8e8;background:rgba(0,0,0,.6);pointer-events:none;}
.jp2-livepanel[data-on="1"] .jp2-livestep{display:block;}

/* 一采 / 二采各自一条成片轨道 */
.jp2-outrow{display:flex;align-items:center;gap:8px;padding:5px 6px;box-sizing:border-box;
  border:1px solid var(--border-color,#3a3a3a);border-radius:6px;
  background:var(--comfy-menu-bg,#1e1e1e);}
.jp2-outtag{flex:0 0 auto;display:flex;flex-direction:column;align-items:center;gap:1px;
  width:46px;font-size:10px;color:#9a9a9a;line-height:1.3;text-align:center;}
.jp2-outcount{color:#6f6f6f;font-size:9px;}
.jp2-outstrip{flex:1 1 auto;min-width:0;min-height:96px;display:flex;align-items:center;gap:8px;
  overflow-x:auto;overflow-y:hidden;padding-bottom:3px;}
.jp2-outstrip::-webkit-scrollbar{height:6px;}
.jp2-outstrip::-webkit-scrollbar-button{display:none;width:0;height:0;}
.jp2-outstrip::-webkit-scrollbar-thumb{border-radius:3px;background:rgba(180,195,215,.45);}
.jp2-outstrip::-webkit-scrollbar-track{background:transparent;}
/* 轨道末尾一格两用：上半「合并」、下半「继续跑」。虚线框跟成片卡片区分开 */
.jp2-endtile{flex:0 0 auto;width:88px;height:96px;box-sizing:border-box;border-radius:6px;
  border:1px dashed rgba(140,170,210,.55);background:rgba(120,160,220,.08);overflow:hidden;
  display:flex;flex-direction:column;}
.jp2-endtile button{flex:1 1 50%;min-height:0;border:none;background:transparent;
  color:#bcd2ee;font:inherit;font-size:10px;line-height:1.5;cursor:pointer;
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;}
.jp2-endtile button:hover{color:#8bbaff;background:rgba(106,166,255,.16);}
.jp2-endtile button:active{transform:translateY(1px);}
.jp2-endtile button[disabled]{opacity:.5;cursor:default;}
.jp2-endtile button+button{border-top:1px dashed rgba(140,170,210,.45);}
/* 下半「继续跑」按 runbar 时代口径着色：一采蓝、二采紫 */
.jp2-endcont{color:#b7d4ff !important;}
.jp2-endcont:hover{background:rgba(106,166,255,.26) !important;}
.jp2-endtile2{border-color:rgba(170,130,255,.55);background:rgba(170,130,255,.07);}
.jp2-endtile2 button{color:#d6c6ff;}
.jp2-endtile2 button:hover{background:rgba(170,130,255,.2);}
.jp2-endtile2 button+button{border-top-color:rgba(170,130,255,.45);}
.jp2-endtile2 .jp2-endcont:hover{background:rgba(170,130,255,.3) !important;}
.jp2-mergeicon{font-size:17px;line-height:1;}
/* 合并出来的那条完整片：绿框区分「这是拼好的整条」，不是某一段 */
.jp2-resmerged{border-color:rgba(110,200,150,.62);}
.jp2-resmerged span{background:rgba(14,64,42,.8);color:#c9f2da;}
.jp2-outempty{flex:1 1 auto;min-width:168px;height:96px;box-sizing:border-box;padding:0 10px;
  display:flex;align-items:center;justify-content:center;text-align:center;font-size:10px;
  color:#6f6f6f;border:1px dashed var(--border-color,#3f3f3f);border-radius:6px;}
.jp2-need{border-color:#e08585 !important;box-shadow:0 0 0 1px rgba(224,133,133,.35) !important;}
.jp2-dry{flex:0 0 auto;height:24px;padding:0 8px;border-radius:6px;cursor:pointer;font-size:11px;
  border:1px solid var(--border-color,#4a4a4a);background:transparent;color:inherit;}
.jp2-dry:hover{border-color:#6aa6ff;color:#8bbaff;}
/* 对比视图的声音切换：当前听到的那一边点亮 */
.jp2-cmpsound{display:flex;gap:4px;margin-left:2px;}
.jp2-cmpbar .jp2-dry.jp2-on{border-color:#6aa6ff;color:#8bbaff;background:rgba(106,166,255,.12);}
.jp2-status{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-size:12.5px;font-weight:600;letter-spacing:.2px;color:#b7b7b7;}
/* 「正在干什么」：亮黄色 + 前面一颗会呼吸的小点，长跑时一眼看得见 */
.jp2-status[data-live="1"]{color:#ffd479;}
.jp2-status[data-live="1"]::before{content:"\\25cf";margin-right:4px;font-size:10px;color:#ffb43a;
  animation:jp2-blink 1.4s ease-in-out infinite;}
@keyframes jp2-blink{0%,100%{opacity:1;}50%{opacity:.25;}}
.jp2-statusbox{flex:1 1 auto;min-width:0;display:flex;align-items:center;}
.jp2-status[data-tone="ok"]{color:#7fd39b;}
.jp2-status[data-tone="run"]{color:#e0c07a;}
.jp2-status[data-tone="err"]{color:#e08585;}
/* 轨道右上角只留齿轮（设置）。「打开这一段目录」放到了原片卡片自己的悬停工具条上，
   不然两个文件夹图标挨在一起，看着像同一个按钮点两遍。 */
.jp2-track{position:relative;}
.jp2-gear{position:absolute;top:4px;right:4px;width:18px;height:18px;padding:0;border:0;border-radius:4px;
  cursor:pointer;background:transparent;color:#7d7d7d;font:inherit;font-size:12px;line-height:18px;text-align:center;}
.jp2-gear:hover{background:rgba(120,170,255,.2);color:#bcd6ff;}
.jp2-sum{padding-right:22px;}
/* 项目栏：常驻面板最上面一行 —— 一眼看到「现在在做哪支片子」，右边是批量导入。
   项目名那个胶囊点一下进项目页（切换 / 新建），不用去翻齿轮。 */
.jp2-projbar{flex:0 0 auto;display:flex;align-items:center;gap:6px;height:22px;
  font-size:11px;line-height:22px;color:#8a8a8a;box-sizing:border-box;}
.jp2-projname{max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  padding:0 8px;height:20px;line-height:18px;border:1px solid var(--border-color,#4a4a4a);
  border-radius:10px;background:rgba(120,170,255,.10);color:#cfdcf2;
  font:inherit;font-size:11px;cursor:pointer;}
.jp2-projname:hover{background:rgba(120,170,255,.22);color:#e8f0ff;}
.jp2-projname.jp2-none{background:transparent;border-style:dashed;color:#8a8a8a;}
.jp2-projmeta{white-space:nowrap;color:#757575;}
.jp2-grow{flex:1 1 auto;min-width:0;}
.jp2-projbar .jp2-btn{height:20px;line-height:18px;padding:0 7px;font-size:11px;}

/* ---------- 设置页（独立整页，盖在画布上） ---------- */
.jp2-cfg-mask{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.55);}
.jp2-cfg{display:flex;flex-direction:column;width:min(1040px,94vw);height:min(720px,90vh);box-sizing:border-box;
  border:1px solid var(--border-color,#4a4a4a);border-radius:10px;overflow:hidden;
  background:var(--comfy-menu-bg,#1e1e1e);color:var(--input-text,#ddd);
  font:12px/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif;box-shadow:0 18px 60px rgba(0,0,0,.55);}
.jp2-cfg-top{flex:0 0 auto;display:flex;align-items:flex-start;gap:10px;padding:12px 14px;
  border-bottom:1px solid var(--border-color,#4a4a4a);}
.jp2-cfg-top>div:first-child{flex:1 1 auto;min-width:0;}
.jp2-cfg-title{font-size:14px;font-weight:600;}
.jp2-cfg-sub{font-size:11px;color:#8a8a8a;margin-top:2px;}
.jp2-cfg-x{flex:0 0 auto;width:26px;height:26px;padding:0;border:0;border-radius:5px;cursor:pointer;
  background:transparent;color:#9a9a9a;font-size:18px;line-height:24px;text-align:center;}
.jp2-cfg-x:hover{background:rgba(255,255,255,.08);color:#fff;}
.jp2-cfg-main{flex:1 1 auto;min-height:0;display:flex;}
.jp2-cfg-nav{flex:0 0 168px;display:flex;flex-direction:column;gap:2px;padding:10px 8px;
  border-right:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.16);}
.jp2-cfg-navitem{display:flex;flex-direction:column;gap:1px;padding:7px 9px;border-radius:6px;
  cursor:pointer;color:#bdbdbd;border:1px solid transparent;}
.jp2-cfg-navitem small{font-size:10px;color:#777;}
.jp2-cfg-navitem:hover{background:rgba(255,255,255,.05);}
.jp2-cfg-navitem.jp2-on{background:rgba(106,166,255,.16);border-color:rgba(106,166,255,.4);color:#dceaff;}
.jp2-cfg-navitem.jp2-on small{color:#8bbaff;}
.jp2-cfg-page{flex:1 1 auto;min-width:0;overflow-y:auto;padding:14px 16px;
  display:flex;flex-direction:column;gap:10px;}
.jp2-cfg-page h3{margin:0;font-size:13px;font-weight:600;}
.jp2-cfg-muted{color:#8a8a8a;font-size:11px;margin:3px 0 0;line-height:1.6;}
.jp2-btn{height:24px;padding:0 10px;box-sizing:border-box;border-radius:5px;cursor:pointer;
  font:inherit;font-size:11px;border:1px solid var(--border-color,#4a4a4a);
  background:var(--comfy-input-bg,#2b2b2b);color:#ccc;}
.jp2-btn:hover:not(:disabled){border-color:#6aa6ff;color:#fff;background:rgba(120,170,255,.14);}
.jp2-btn:disabled{opacity:.5;cursor:default;}
.jp2-btn.jp2-primary{border-color:rgba(106,166,255,.55);background:rgba(90,140,230,.2);color:#cfe2ff;}
.jp2-btn.jp2-primary:hover:not(:disabled){background:rgba(120,170,255,.34);color:#fff;}
.jp2-btn.jp2-danger:hover:not(:disabled){border-color:rgba(230,110,110,.7);color:#ffbdbd;
  background:rgba(200,70,70,.14);}
.jp2-btn.jp2-btn-sm{height:22px;padding:0 8px;font-size:10px;}
.jp2-wf-head{display:flex;align-items:flex-start;gap:12px;}
.jp2-wf-head>div:first-child{flex:1 1 auto;min-width:0;}
.jp2-wf-list{display:flex;flex-direction:column;gap:6px;}
/* 两栏：转深度视频 / 动作迁移 */
.jp2-wf-section{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;}
.jp2-wf-sec-head{display:flex;align-items:center;gap:8px;padding:2px 2px 0;font-size:11px;color:#8a8a8a;}
.jp2-wf-sec-head b{font-size:12px;font-weight:600;color:#cfe0f5;}
.jp2-wf-sec-head .jp2-btn{margin-left:auto;}
/* 设置页大组折叠：动作迁移 / 人物替换 / 辅助 */
.jp2-wf-group{margin-bottom:12px;border:1px solid var(--border-color,#4a4a4a);border-radius:8px;
  background:rgba(0,0,0,.08);}
.jp2-wf-group-head{display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:pointer;
  user-select:none;font-size:12px;color:#cfe0f5;}
.jp2-wf-group-head:hover{background:rgba(120,170,255,.08);}
.jp2-wf-group-head .jp2-caret{font-size:10px;color:#8fa4bd;width:12px;}
.jp2-wf-group-head .jp2-wf-eng{margin-left:auto;font-size:10px;padding:1px 6px;border-radius:4px;
  border:1px solid rgba(106,166,255,.45);color:#a9c9ff;}
.jp2-wf-group-body{padding:0 10px 10px;display:flex;flex-direction:column;gap:10px;}
.jp2-wf-group-body.jp2-hidden{display:none;}
.jp2-eng-bar{display:flex;align-items:center;gap:6px;font-size:11px;color:#8a8a8a;}
.jp2-eng-btn{height:23px;padding:0 10px;border-radius:5px;cursor:pointer;font:inherit;font-size:11px;
  border:1px solid var(--border-color,#4a4a4a);background:var(--comfy-input-bg,#2b2b2b);color:#9ab0c9;}
.jp2-eng-btn.jp2-on{border-color:rgba(106,166,255,.6);background:rgba(106,166,255,.18);color:#d8e9ff;}
/* Tela 模式模型 / LoRA 配置 */
.jp2-tela-cfg{margin-top:4px;padding:10px;border:1px solid var(--border-color,#4a4a4a);
  border-radius:7px;background:rgba(0,0,0,.14);display:flex;flex-direction:column;gap:6px;}
.jp2-tela-cfg-head{display:flex;align-items:center;gap:8px;font-size:11px;color:#8a8a8a;}
.jp2-tela-cfg-head b{font-size:12px;font-weight:600;color:#cfe0f5;}
.jp2-tela-cfg-head .jp2-btn{margin-left:auto;}
.jp2-tela-row{display:flex;align-items:center;gap:8px;font-size:11px;color:#a9bdd6;}
.jp2-tela-row>label{flex:0 0 136px;}
.jp2-tela-row input,.jp2-tela-row select{height:26px;padding:0 8px;border-radius:5px;
  border:1px solid var(--border-color,#4a4a4a);background:var(--comfy-input-bg,#2b2b2b);
  color:#e2e6ee;font:inherit;font-size:12px;line-height:normal;box-sizing:border-box;}
/* 文件名用等宽字体：Segoe UI/Inter 在 11px + 125% 缩放下 "_" 只有一条亚像素细线，会被抗锯齿吃掉 */
.jp2-tela-row .jp2-tela-name{flex:1 1 auto;min-width:0;
  font-family:ui-monospace,"Cascadia Mono",Consolas,"Courier New",monospace;letter-spacing:0;}
.jp2-tela-row .jp2-tela-weight{width:68px;flex:0 0 68px;}
.jp2-tela-row .jp2-tela-mode{width:92px;flex:0 0 92px;}
.jp2-tela-loras{display:flex;flex-direction:column;gap:6px;}
.jp2-tela-pickwrap{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:4px;}
.jp2-tela-pickwrap .jp2-tela-name{flex:1 1 auto;min-width:0;}
.jp2-tela-pick{flex:0 0 auto;height:26px;padding:0 10px;border-radius:5px;cursor:pointer;
  font:inherit;font-size:11px;white-space:nowrap;
  border:1px solid var(--border-color,#4a4a4a);background:var(--comfy-input-bg,#2b2b2b);
  color:#a9bdd6;line-height:1;}
.jp2-tela-pick:hover{border-color:rgba(106,166,255,.6);color:#d8e9ff;}
.jp2-tela-pick:disabled{opacity:.5;cursor:default;}
.jp2-tela-ops{display:flex;align-items:center;gap:6px;margin-top:2px;}
.jp2-tela-hint{font-size:10px;color:#8a8a8a;line-height:1.5;}
.jp2-tela-row .jp2-tela-preview{flex:1 1 auto;min-width:0;}
.jp2-tela-check{margin-top:4px;}
.jp2-tela-check:empty{display:none;}
.jp2-wf-empty{padding:10px 12px;border:1px dashed var(--border-color,#5a5a5a);border-radius:7px;
  font-size:11px;line-height:1.6;color:#8a8a8a;background:rgba(0,0,0,.08);}
/* 编辑工作流时贴在画布顶上的保存条 */
.jp2-editbar{position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:20000;
  display:flex;align-items:center;gap:9px;padding:7px 10px;border-radius:9px;font-size:11px;
  border:1px solid rgba(106,166,255,.55);background:rgba(26,34,48,.97);color:#dce8f8;
  box-shadow:0 8px 26px rgba(0,0,0,.45);max-width:min(92vw,900px);}
.jp2-editbar .jp2-editname{font-size:12px;font-weight:600;color:#bcd6ff;white-space:nowrap;}
.jp2-editbar .jp2-edithint{color:#8fa4bd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.jp2-editbar .jp2-editerr{color:#f0a79c;max-width:460px;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;}
.jp2-wf-x{flex:0 0 auto;width:20px;height:20px;padding:0;border:0;border-radius:4px;cursor:pointer;
  background:transparent;color:#8fa4bd;font-size:14px;line-height:18px;text-align:center;}
.jp2-wf-x:hover{background:rgba(255,255,255,.1);color:#fff;}
.jp2-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:30000;
  padding:9px 14px;border-radius:8px;font-size:12px;line-height:1.5;color:#e8f2ff;
  border:1px solid rgba(106,166,255,.5);background:rgba(26,34,48,.97);
  box-shadow:0 10px 28px rgba(0,0,0,.5);max-width:min(90vw,720px);}
.jp2-toast.ok{border-color:rgba(95,185,111,.6);}
.jp2-toast.bad{border-color:rgba(207,107,95,.65);color:#ffd3cc;}
.jp2-wf-row{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:7px;
  border:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.14);}
.jp2-wf-row.jp2-on{border-color:rgba(106,166,255,.55);background:rgba(106,166,255,.08);}
.jp2-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#6b6b6b;}
.jp2-dot.ok{background:#5fb96f;box-shadow:0 0 5px rgba(95,185,111,.6);}
.jp2-dot.bad{background:#cf6b5f;}
.jp2-dot.none{background:transparent;border:1px solid #8a8a8a;}
.jp2-wf-info{flex:1 1 auto;min-width:0;}
.jp2-wf-name{display:flex;align-items:center;gap:6px;font-size:12px;color:#e2e2e2;}
.jp2-tag{font-size:9px;line-height:14px;padding:0 5px;border-radius:7px;
  border:1px solid var(--border-color,#4a4a4a);color:#8f8f8f;white-space:nowrap;}
.jp2-tag.jp2-tag-on{border-color:rgba(106,166,255,.5);color:#9cc4ff;background:rgba(106,166,255,.12);}
.jp2-tag.jp2-tag-off{color:#777;}
.jp2-wf-meta{margin-top:2px;font-size:10px;color:#8a8a8a;word-break:break-all;}
/* 项目页：导入路径输入框（占满 info 那一段，和旁边按钮同一行） */
.jp2-proj-path{width:100%;box-sizing:border-box;padding:4px 7px;border-radius:5px;
  border:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.25);color:#dcdcdc;
  font:inherit;font-size:11px;}
.jp2-proj-path:focus{outline:none;border-color:rgba(106,166,255,.6);}
.jp2-wf-prob{margin-top:3px;font-size:10px;color:#e08a80;word-break:break-all;}
.jp2-wf-ops{flex:0 0 auto;display:flex;gap:5px;}
/* 四个按钮定宽，几行摆一起时列能对齐 */
.jp2-wf-ops .jp2-btn{min-width:44px;}
.jp2-wf-note{border-radius:7px;padding:9px 11px;font-size:11px;line-height:1.6;white-space:pre-wrap;
  border:1px solid var(--border-color,#4a4a4a);background:rgba(0,0,0,.2);}
.jp2-wf-note.ok{border-color:rgba(95,185,111,.45);background:rgba(95,185,111,.08);}
.jp2-wf-note.bad{border-color:rgba(207,107,95,.5);background:rgba(207,107,95,.08);}
.jp2-wf-note.info{border-color:rgba(106,166,255,.4);background:rgba(106,166,255,.07);}
.jp2-wf-note b{display:block;margin-bottom:2px;font-weight:600;}
.jp2-wf-note ul{margin:4px 0 0;padding-left:16px;}
.jp2-wf-note li{margin:1px 0;}
.jp2-empty{display:flex;flex-direction:column;align-items:flex-start;gap:7px;padding:12px;
  border:1px dashed var(--border-color,#5a5a5a);border-radius:7px;background:rgba(0,0,0,.1);}
.jp2-kv{display:grid;grid-template-columns:auto 1fr;gap:5px 14px;font-size:11px;color:#a8a8a8;}
.jp2-kv b{color:#d0d0d0;font-weight:500;}
.jp2-code{font-family:ui-monospace,Consolas,monospace;font-size:10px;color:#9fb8d8;word-break:break-all;}
`;
  document.head.appendChild(style);
}

// ---------- DOM ----------

function mk(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/**
 * 视频静态缩略图：临时用 <video> 解出首帧画到 <canvas>，画完立刻释放解码器。
 * 卡片只留一张位图，不再常驻几十个 video 解码器和 GPU 纹理（切到导演台涨显存的主因）。
 * 真要播放走 openPreview / openCompare，那里才建 <video>。
 */
function firstFrame(ref, className) {
  const canvas = mk("canvas", className || null);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  let done = false;
  const release = () => {
    try { video.pause(); } catch (error) { /* 没在播就算了 */ }
    video.removeAttribute("src");
    try { video.load(); } catch (error) { /* 已卸载就算了 */ }
  };
  const draw = () => {
    if (done) return;
    done = true;
    const w = Number(video.videoWidth) || 0, h = Number(video.videoHeight) || 0;
    if (w && h) {
      // 缩略图限最长边 320px，足够卡片显示，位图本身也很小
      const scale = Math.min(1, 320 / Math.max(w, h));
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      try {
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      } catch (error) { /* 画不出来就留黑底 */ }
    }
    release();
  };
  video.addEventListener("loadeddata", () => {
    try {
      if (Number(video.duration) > 0.1) video.currentTime = 0.05;
      else draw();
    } catch (error) { draw(); }
  }, { once: true });
  video.addEventListener("seeked", draw, { once: true });
  video.addEventListener("error", () => {
    if (done || video.dataset.retried) { release(); return; }
    // 认领时文件可能还在写（半截 mp4 解不动），过几秒换个地址重取一次
    video.dataset.retried = "1";
    setTimeout(() => {
      if (done) return;
      video.src = `${viewUrl(ref)}&jp2retry=${Date.now()}`;
      video.load();
    }, 3500);
  });
  video.src = viewUrl(ref);
  video.load();
  return canvas;
}

/** 步预览卡片角标：正在跑时带上采样步，没跑就只写「步预览」。 */
function refreshStepPreviewLabel(node) {
  const ui = node?._jp2;
  if (!ui?.stepPreviewLabel) return;
  const step = ui.running ? stepShown(ui.liveStepBy?.first || ui.liveProgress) : null;
  ui.stepPreviewLabel.textContent = step ? `步预览 ${step.value}/${step.max}` : "步预览";
}

/** 步预览是否存在 / 最新 mtime 的本地状态（不落盘），按 latest.mp4 的目录区分。 */
function stepPreviewState(node, key) {
  const ui = node._jp2 || (node._jp2 = {});
  let st = ui.stepPreviewState;
  if (!st || st.key !== key) {
    st = ui.stepPreviewState = {
      key, known: false, exists: false, mtime: 0, size: 0, at: 0, busy: false,
    };
  }
  return st;
}

/** 问一次 /view：latest.mp4 在不在磁盘上。只发 HEAD（不下载内容），拿 Last-Modified 当刷新依据。 */
async function probeStepPreview(ref) {
  const url = `${viewUrl(ref)}&jp2probe=${Date.now()}`;
  try {
    let res = await api.fetchApi(url, { method: "HEAD", cache: "no-store" });
    if (res && res.status === 405) {
      // 少数反向代理不放 HEAD：退回只取 1 字节的 Range GET
      res = await api.fetchApi(url, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
    }
    if (!res) return null;
    if (res.status !== 200 && res.status !== 206) {
      return res.status === 404 ? { exists: false, mtime: 0, size: 0 } : null;
    }
    const mtime = Date.parse(res.headers.get("Last-Modified") || "") / 1000 || 0;
    const size = res.status === 200 ? Number(res.headers.get("Content-Length")) || 0 : 0;
    return { exists: true, mtime, size };
  } catch (error) {
    return null;   // 断线 / 请求失败别改现状，下次再问
  }
}

/** 只重画缩略图：latest.mp4 每步被原子覆盖，mtime 变了才重新取首帧。 */
function refreshStepPreviewThumb(node, state) {
  const ui = node?._jp2;
  if (!ui?.stepPreviewThumb || !ui?.stepPreviewRef) return;
  const stamp = Number(state?.mtime) || 0;
  if (ui.stepPreviewDrawn === stamp) return;
  ui.stepPreviewDrawn = stamp;
  ui.stepPreviewThumb.replaceChildren(firstFrame({ ...ui.stepPreviewRef, mtime: stamp || Date.now() / 1000 }));
}

/**
 * latest.mp4 存在性探测 + 缩略图刷新。
 * 不存在就不显示这张卡（没有文件时不该出现一个能点的空卡）；文件落盘后自动出现。
 * 存在性变化才重画整个结果区，仅 mtime 变化只换缩略图。
 */
async function syncStepPreview(node, clip, ref, force) {
  const ui = node?._jp2;
  if (!ui || !ref || !clip) return;
  const key = `${ref.subfolder}/${ref.name}`;
  const st = stepPreviewState(node, key);
  const now = Date.now();
  if (st.busy) return;
  if (!force && st.known && now - st.at < 1200) return;
  st.at = now;
  st.busy = true;
  const hit = await probeStepPreview(ref);
  st.busy = false;
  if (node._jp2 !== ui || ui.stepPreviewState !== st) return;   // 面板重建 / 已切到别的原片
  if (hit === null) return;
  const was = st.known && st.exists;
  st.known = true;
  st.exists = Boolean(hit.exists);
  st.mtime = Number(hit.mtime) || 0;
  st.size = Number(hit.size) || 0;
  if (st.exists !== was) {
    renderBoard(node);   // 有文件才出现卡片；文件被清掉就撤掉卡片
    return;
  }
  if (st.exists) refreshStepPreviewThumb(node, st);
  refreshStepPreviewLabel(node);
}

/** 采样来新帧 / 轮询时调用：角标跟着步数走，再探测一次 latest.mp4 是否已落盘/更新。 */
function refreshStepPreviewTile(node) {
  const ui = node?._jp2;
  const ref = ui?.stepPreviewRef;
  if (!ui || !ref) return;
  refreshStepPreviewLabel(node);
  const state = ensureState(node);
  const clip = state.clips.find((c) => c.id === state.activeId);
  if (clip) syncStepPreview(node, clip, ref, false);
}

/** 悬浮小按钮，点了不触发外层卡片的选中 / 预览。 */
function toolButton(text, title, onClick, className) {
  const button = mk("button", className || "jp2-tool", text);
  button.type = "button";
  button.title = title;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return button;
}

function newClip(name, file, seq) {
  return {
    id: `clip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    // seq = 稳定编号（1 基）：创建时定、删片不变、存进 project.json。合并片文件名
    // 用它而不是数组位置 —— 删掉中间一张后，后面的片位置前移但 seq 不变，重合并
    // 还是覆盖同一个文件，不会留下"旧序号"的孤儿片。
    seq: clampSeq(seq) || 1,
    name, file, frames: null, refImages: [], depthVideo: null, extraVideo: null, prompt: "",
  };
}

// 编号是 6 位定宽（000001~999999）：超过上界就没法再建片段，命名不再加宽。
const MAX_SEQ = 999999;

function clampSeq(value) {
  const n = Math.floor(Number(value) || 0);
  return Math.max(0, Math.min(MAX_SEQ, n));
}

// 目录名开头的序号（01_xxx / 29_1-51_1_f889cb）：老项目没存 seq 时，靠它判断
// 「这个号已经被用过」，新片就不会捡回一个已经发过的号。
function dirSeqOf(clip) {
  const m = /^(\d+)_/.exec(String(clip?.dir || ""));
  const n = m ? Math.floor(Number(m[1]) || 0) : 0;
  return n > 0 ? n : 0;
}

/** 这一批卡里用过的最大号（seq 优先，回落目录前缀）。 */
function maxUsedSeq(state) {
  return (state?.clips || []).reduce(
    (max, c) => Math.max(max, Number(c?.seq) || 0, dirSeqOf(c)), 0);
}

// 下一张片的稳定编号 = 项目游标（只增不减：删片不回收旧号）
function nextSeq(state) {
  return Math.max(1, Number(state?.seqNext) || 1, maxUsedSeq(state) + 1);
}

/** 新建原片前的上界检查：返回非空字符串就是不能建（要提示给用户）。 */
function seqRoomError(state, adding = 1) {
  const next = nextSeq(state);
  if (next + adding - 1 <= MAX_SEQ) return "";
  return `片段编号最多到 ${MAX_SEQ}（6 位），已经用完了，不能再新建片段`;
}

/**
 * 只重建一张卡片（缩略图 / 序号变了的时候用），别的卡片原样留着。
 * 找不到那张卡（还没渲染过 / 节点重建过）就退回整块重画，保证状态不会错。
 */
function replaceClipCard(node, clip) {
  const ui = node?._jp2;
  const state = ensureState(node);
  const index = state.clips.indexOf(clip);
  const old = ui && ui.scroller
    ? ui.scroller.querySelector(`.jp2-clip[data-clip="${String(clip.id || "")}"]`)
    : null;
  if (!ui || index < 0 || !old) {
    render(node);
    return;
  }
  old.replaceWith(clipCard(node, clip, index));
  renderBoard(node);
}

/**
 * 换掉这一段的原片：上传 → 转 24fps → 换掉 clip.file → 存盘。
 * 轨道卡片上的 ↻ 和素材区第 1 格共用这一条路（段目录、已有产物一个字都不动，
 * 所以换完还是接着这个目录跑）。
 */
async function replaceSource(node, clip, file) {
  if (!file) return;
  try {
    clip.file = await uploadVideo(file);
    clip.name = file.name;
    // 换片后旧帧数作废：清掉缓存和该 clip 的查询记录，让 ensureClipFrames 重新问 VHS
    clip.frames = null;
    for (const key of framesAsked) {
      if (key.startsWith(`${clip.id}|`)) framesAsked.delete(key);
    }
    // 只有这一张的缩略图变了：重建这一张就够，别把整条轨道连带重画
    replaceClipCard(node, clip);
    refreshSummary(node);
    ensureClipFrames(node, clip);
    saveProject(node, clip, { archive: true, now: true });
  } catch (error) {
    console.error("[H3俭朴2] 原片替换失败:", error);
  }
}

/**
 * 移除一段原片：项目记录、它的合并片、以及它自己的工作目录一起删掉。
 *
 * 删的是 output/jianpu2/<项目>/<原片目录>/ 里的成片、缓存、中转文件（后端只认
 * 那几种扩展名，目录里别的东西一概不碰）；原片上传件（input/）和项目 assets/
 * 里的素材副本保留，重新选一次还能接上。
 * 编号（seq）不回收：项目游标只增不减，删掉最后一张也不会把它的号发给新片。
 *
 * 按钮那条路已经双点确认过了（第一下变「删?」），传 confirmed 进来就不再弹第二个
 * 框；从别处（脚本 / 快捷键）直接调的时候没有那层兜底，才走 window.confirm 问一次。
 */
async function removeClip(node, clip, index, opts = {}) {
  const st = ensureState(node);
  const label = clip.name || clip.file?.name || "原片";
  const mergedRefs = Object.values(clip.merged || {}).filter((ref) => ref && ref.name);
  const lines = [
    `移除第 ${index + 1} 段「${label}」？`,
    "",
    "会一起删掉（不进回收站）：",
  ];
  if (clip.dir) lines.push(`目录：output/jianpu2/${st.project?.name || ""}/${clip.dir}`);
  if (mergedRefs.length) lines.push(`合并片：${mergedRefs.map((ref) => ref.name).join("、")}`);
  lines.push("", "原片文件、参考图、提示词保留。确定移除？");
  if (!opts.confirmed && !window.confirm(lines.join("\n"))) {
    return setStatus(node, "已取消，没有删任何东西", "ok");
  }

  st.clips = st.clips.filter((c) => c.id !== clip.id);
  if (st.activeId === clip.id) {
    st.activeId = st.clips[Math.min(index, st.clips.length - 1)]?.id || null;
  }
  render(node);
  saveProject(node, null, { now: true });

  const problems = [];
  // 1) 合并片：二采的落在项目根「合并结果/」，不在原片目录里，得单独删
  for (const ref of mergedRefs) {
    try {
      const data = await postJSON("/h3jianpu2/delete", {
        name: ref.name, subfolder: ref.subfolder || "", type: ref.type || "output",
      });
      if (!data?.ok) problems.push(`${ref.name}：${data?.error || "未知原因"}`);
    } catch (error) {
      problems.push(`${ref.name}：${error?.message || error}`);
    }
  }
  // 2) 原片工作目录整棵删掉（成片 / 缓存 / 中转文件）
  let removed = 0;
  if (clip.dir) {
    try {
      const data = await postJSON("/h3jianpu2/clip-remove", {
        project: st.project?.name || "", clip_dir: clip.dir,
      });
      if (!data?.ok) problems.push(`目录：${data?.error || "未知原因"}`);
      else {
        removed += (Number(data.files) || 0) + (Number(data.condition) || 0);
        if (data.leftover) problems.push(`目录里还有 ${data.leftover} 个非产物文件，没删`);
      }
    } catch (error) {
      problems.push(`目录：${error?.message || error}`);
    }
  }

  if (problems.length) {
    console.warn("[H3俭朴2] 移除片段时没清干净:", problems);
    setStatus(node, `片段已移除，但有 ${problems.length} 处没删干净（见控制台）`, "err");
  } else {
    setStatus(node, `片段已移除，磁盘上删了 ${removed} 个文件`, "ok");
  }
}

function clipCard(node, clip, index) {
  const state = ensureState(node);
  const card = mk("div", "jp2-clip" + (clip.id === state.activeId ? " jp2-active" : ""));
  // 记住是哪张卡的 DOM：换选中、换缩略图时按 id 找回来，不用整条轨道重建
  card.dataset.clip = String(clip.id || "");

  // 缩略图取「原片」首帧（之前错绑到参考图上）
  const bg = mk("div", "jp2-thumbbg");
  if (clip.file) bg.appendChild(firstFrame(clip.file));
  card.appendChild(bg);
  // 片段编号（稳定 seq，补到 6 位，和合并片文件名前缀一模一样的口径）
  const seq = Number(clip.seq) > 0 ? Math.floor(Number(clip.seq)) : index + 1;
  card.appendChild(mk("span", "jp2-idx jp2-idx-bl", String(seq).padStart(6, "0")));

  const tools = mk("div", "jp2-tools");
  tools.appendChild(toolButton("\u25b6", "预览原片", () => {
    if (clip.file) openPreview(clip.file, "video", clip.file.name);
  }));
  tools.appendChild(toolButton("\u21bb", "重新选择原片", async () => {
    await replaceSource(node, clip, await pickFile("video/*"));
  }));
  tools.appendChild(toolButton("\u00d7", "移除这一段（它的合并片和整个工作目录一起删掉）", (event) => {
    const button = event.currentTarget;
    // 两下才删：和成片卡片右上角那个 × 一个规矩 —— 第一下变红问一句，1.8 秒内
    // 没再点就复原。整段移除比删一张成片重得多（目录、缓存、合并片一起走），
    // 不加这层，手一滑就没了。
    if (button.dataset.armed !== "1") {
      const pending = `再点一次移除第 ${index + 1} 段「${clip.name || clip.file?.name || "原片"}」`
        + "（工作目录和合并片一起删，不进回收站）";
      button.dataset.armed = "1";
      button.textContent = "删?";
      button.classList.add("jp2-tool-armed");
      setStatus(node, pending, "run");
      clearTimeout(button._jp2Timer);
      button._jp2Timer = setTimeout(() => {
        button.dataset.armed = "";
        button.textContent = "\u00d7";
        button.classList.remove("jp2-tool-armed");
        // 1.8 秒内没再点：状态栏那句「再点一次」也得撤掉，否则像还挂着待删
        if (node._jp2?.statusText === pending) setStatus(node, "已取消移除，没有删任何东西", "ok");
      }, 1800);
      return;
    }
    clearTimeout(button._jp2Timer);
    button.dataset.armed = "";
    button.textContent = "\u00d7";
    button.classList.remove("jp2-tool-armed");
    removeClip(node, clip, index, { confirmed: true });
  }));
  card.appendChild(tools);

  // 原片列表只要缩略图：文件名放 hover 提示里，不占卡片高度（一个项目几十张，
  // 底下每张都甩一行文件名太吵，认人靠画面本身）。
  card.title = clip.file?.name || clip.name || "未命名原片";

  card.addEventListener("click", () => {
    const st = ensureState(node);
    // 已经选中的这张再点一下不做任何事：以前是「取消选中」，结果编辑器整块变成
    // 一句提示 + 一大片空白，看着像面板坏了，还得再点一次才回来。
    if (st.activeId === clip.id) return;
    st.activeId = clip.id;
    // 换选中只改高亮和下面这一段的编辑区：以前整条轨道都重建，点一下闪一片
    paintActiveClip(node);
    renderBoard(node);
    // 切换原视频：顺手扫一遍磁盘，把这一张的一采/二采成片补回轨道
    hydrateResults(node, { clip: { clip, index: st.clips.indexOf(clip) }, force: true })
      .catch(() => {});
  });
  return card;
}

/**
 * 换选中：只把高亮挪到另一张卡上，卡片本身一个都不重建。
 *
 * 点一下卡片要重建整条轨道（28 张卡 = 28 次抽帧）是原来最没必要的开销，
 * 而且会把滚动位置和正在 hover 的卡片打断。
 */
function paintActiveClip(node) {
  const ui = node?._jp2;
  const state = ensureState(node);
  if (!ui) return;
  for (const card of ui.scroller.querySelectorAll(".jp2-clip")) {
    card.classList.toggle("jp2-active", card.dataset.clip === String(state.activeId || ""));
  }
}

function addCard(node) {
  const button = mk("button", "jp2-add");
  button.type = "button";
  button.appendChild(mk("b", null, "+"));
  button.appendChild(mk("span", null, "添加原片"));
  button.addEventListener("click", async () => {
    const file = await pickFile("video/*");
    if (file) await addVideos(node, [file]);
  });
  return button;
}

/**
 * 一批视频一次性加到当前项目。
 *
 * 为什么要串行：上传接口是把文件写进 input/，并发几十个只会把磁盘和连接一起拖垮，
 * 而且失败时看不出是哪一支。串行还能每传完一支就报一次进度（3/8）。
 *
 * 建卡和落盘放在最后统一做：中途失败一两支也不至于让面板留下半截状态。
 * 走的是和单张一模一样的 newClip + saveProject(archive)，所以批量进来的一批片子
 * 和自己一张张点进来的没有区别 —— clip.dir 按顺序算好一次就固定。
 */
async function addVideos(node, files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return 0;
  // 还没有项目就顺手按第一支片子建一个：批量拖进来是最常见的用法，
  // 不该先逼用户去项目页点一次「新建」
  await ensureProject(node, list[0].name);
  const state = ensureState(node);
  // 编号只有 6 位（000001~999999）：到顶就不让再建，避免和已有合并片撞名
  const room = seqRoomError(state, list.length);
  if (room) {
    setStatus(node, room, "err");
    return 0;
  }
  const saved = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    if (list.length > 1) setStatus(node, `导入 ${i + 1}/${list.length}：${file.name}`, "run");
    try {
      saved.push({ file, ref: await uploadVideo(file) });
    } catch (error) {
      console.error("[H3俭朴2] 原片上传失败:", file.name, error);
    }
  }
  if (!saved.length) {
    setStatus(node, "一支都没导进来，看浏览器控制台的报错", "err");
    return 0;
  }

  const added = [];
  for (const item of saved) {
    // 编号从项目游标发，发过的号不再回收（删掉最后一张也不会把 29 再发一次）。
    // 用 nextSeq 而不是直接读 seqNext：面板上还挂着旧快照、游标落后于已有卡片时，
    // 至少不会发一个比现存最大号还小的号。
    const seq = clampSeq(nextSeq(state)) || 1;
    const clip = newClip(item.file.name, item.ref, seq);
    state.clips.push(clip);
    added.push(clip);
    state.seqNext = Math.min(MAX_SEQ + 1, seq + 1);
  }
  state.activeId = state.clips[state.clips.length - 1].id;
  // 只把新卡接到轨道末尾，前面的卡片、滚动位置、缩略图都不重建
  appendClipCards(node, added, state.clips.length - added.length);
  renderBoard(node);
  // 新卡一次落盘 + 归档素材：这个项目目录从此刻起能独立搬走
  saveProject(node, null, { archive: true, now: true });
  setStatus(node, saved.length === 1
    ? `已导入：${saved[0].file.name}`
    : `已导入 ${saved.length} 张原片 · 项目里共 ${state.clips.length} 张`,
  "ok");
  return saved.length;
}

/** 项目栏上的「批量导入」：一次选多个视频，全部进当前项目。 */
async function batchImport(node) {
  if (!node) return;
  const files = await pickFiles("video/*", true);
  if (!files.length) return;
  await addVideos(node, files);
}

// ---------- 深度视频：一键跑用户自己的深度工作流 ----------
//
// 面板不实现深度算法，只负责「把这张原片喂进 workflow、等一个 mp4 出来」。
// 流程是三段：POST 提交 -> 每 1.5s 问一次 GET -> 好了后端已经把它搬进 input 目录，
// 返回的 ref 和手工上传的完全一样，所以后续注入逻辑一句都不用改。
//
// 用 Map 而不是挂 clip 上：clip 会被序列化进 node.properties，塞定时器和函数会写坏工作流。

const depthJobs = new Map();   // clipId -> { promptId, started, timer }

function depthSlotBox(node, key) {
  const slots = node?._jp2?.slots;
  return slots ? slots[key] || null : null;
}

/** 只改那一行小字，不整块 render —— 每秒重绘一次面板会打断输入框焦点。
 *  深度和遮罩各有各的忙碌标记（槽上记着 busyKey / noteKey），互不干扰。 */
function paintDepthNote(node, clip, key, busyKey) {
  const slots = node?._jp2?.slots || {};
  let slot = slots[key];
  // 遮罩在「动作迁移 + 还没有深度」时，空槽登记成 depthVideo（busyKey=depthBusy），
  // 按 "maskBlack" 找不到。按忙碌标记兜底，找到真正承载这次生成的那一格：
  // 优先认 maskBusy 的槽，没有就退而认 depthBusy 的槽（那个空槽被借来放遮罩）。
  if (busyKey) {
    const mine = Object.values(slots).filter((s) => s.clipId === clip.id);
    slot = mine.find((s) => s.busyKey === busyKey)
        || (busyKey === "maskBusy" ? mine.find((s) => s.busyKey === "depthBusy") : null)
        || slot;
  }
  // 生成期间用户可能切到别的原片：槽已经换成别人的了，别把进度写到它脸上
  if (!slot || slot.clipId !== clip.id) return;
  // 遮罩进度写的是 maskBusy/maskNote，但这格可能认 depthBusy/depthNote；
  // 同步到它实际认的字段，按钮禁用和文字刷新才对得上。
  if (busyKey && slot.busyKey !== busyKey) {
    clip[slot.busyKey] = Boolean(clip[busyKey]);
    clip[slot.noteKey] = busyKey === "maskBusy" ? (clip.maskNote || "") : (clip.depthNote || "");
  }
  const busy = Boolean(clip[slot.busyKey]);
  const note = clip[slot.noteKey] || "";
  if (slot.cap) slot.cap.textContent = note || slot.label;
  // 已填充的槽没有 cap，进度就写在底条的文件名位置
  if (slot.name) slot.name.textContent = busy ? (note || "生成中…") : clip[slot.key || key]?.name || "";
  if (slot.gen) slot.gen.disabled = busy;
  if (slot.redo) slot.redo.textContent = busy ? "生成中…" : "\u26a1 生成";
}

async function startDepthGenerate(node, clip) {
  if (!clip.file) {
    setStatus(node, "先生成原片，再生成深度视频", "err");
    return;
  }
  if (depthJobs.has(clip.id)) {           // 已经在跑，别叠第二单
    setStatus(node, "上一单深度还在跑，等它出结果", "run");
    return;
  }
  clip.depthBusy = true;
  clip.depthNote = "深度 提交中…";
  renderBoard(node);
  paintDepthNote(node, clip, "depthVideo");
  setStatus(node, "深度 生成中…", "run");
  try {
    const res = await api.fetchApi("/h3jianpu2/depth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: clip.file,
        // 带上项目名：换机器后 input 是空的，后端要按它从项目 assets/ 把原片搬回来
        project: String(ensureState(node).project?.name || ""),
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      // 后端会把完整原因放在 error / node_errors 里，状态栏放不下，整份打到控制台
      console.error(`[H3俭朴2] 深度提交被拒绝（完整信息，可直接复制）
prompt_id: ${data.prompt_id || "(未提交)"}
error: ${data.error || `HTTP ${res.status}`}
node_errors: ${JSON.stringify(data.node_errors || {}, null, 2)}`);
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    depthJobs.set(clip.id, { promptId: data.prompt_id, started: Date.now(), timer: 0 });
    clip.depthNote = "深度 生成中…";
    paintDepthNote(node, clip, "depthVideo");
    pollDepthJob(node, clip);
  } catch (error) {
    depthJobs.delete(clip.id);
    clip.depthBusy = false;
    clip.depthNote = "";
    renderBoard(node);
    setStatus(node, `深度生成失败：${error.message}`, "err");
    console.error("[H3俭朴2] 深度提交失败:", error);
  }
}

async function pollDepthJob(node, clip) {
  const job = depthJobs.get(clip.id);
  if (!job) return;
  let data = null;
  try {
    const url = `/h3jianpu2/depth?prompt_id=${encodeURIComponent(job.promptId)}`;
    const res = await api.fetchApi(url);
    data = await res.json();
  } catch (error) {
    data = { state: "retry" };      // 网络抖一下不算失败，下一轮再问
  }

  const finish = (text, tone) => {
    depthJobs.delete(clip.id);
    clip.depthBusy = false;
    clip.depthNote = "";
    // 用户已经切到别的原片时就别重绘了，免得打断正在输入提示词的人
    if (ensureState(node).activeId === clip.id) render(node);
    if (text) setStatus(node, text, tone);
  };

  if (data.state === "done" && data.ref) {
    clip.depthVideo = data.ref;
    // 命中缓存时只说「画面没变」，文件名槽里本来就看得到，状态栏别挤成长句
    finish(data.note ? `深度视频已生成 · ${data.note}` : `深度视频已生成：${data.ref.name}`, "ok");
    saveProject(node, clip, { archive: true, now: true });
    return;
  }
  if (data.state === "error") {
    // 状态栏只能放一句，完整详情（节点、异常、traceback）整段打到控制台，方便直接复制
    console.error(`[H3俭朴2] 深度生成失败（完整信息，可直接复制）
prompt_id: ${data.prompt_id || job.promptId}
error: ${data.error || "未知原因"}
${data.detail || "(后端没给 detail)"}`);
    finish(`深度生成失败：${data.error || "未知原因"}`, "err");
    return;
  }
  if (data.state === "missing") {
    finish("深度生成中断（ComfyUI 队列里找不到这一单，可能重启过）", "err");
    return;
  }

  const secs = Math.round((Date.now() - job.started) / 1000);
  // 批处理会分好几段跑，只报已完成几段，够看进度就行
  const batches = Number(data.batches) || 0;
  const batchNote = batches ? ` · 已完成 ${batches} 段` : "";
  clip.depthNote = data.state === "pending"
    ? `深度 排队中…${batchNote}`
    : `深度 生成中 ${secs}s${batchNote}`;
  paintDepthNote(node, clip, "depthVideo");
  job.timer = setTimeout(() => pollDepthJob(node, clip), 1500);
}

/**
 * 「生成」只留一个入口：不管这一格空着还是已经有片子，都先问生成哪一种。
 *
 * 空槽的「生成」和已填槽底条的「⚡ 生成」都走这里 —— 否则深度视频一填进去，
 * 就再也没有地方点「生成遮罩视频」了。
 */
async function chooseGenerate(node, clip, label, replacing) {
  const pick = await chooseDialog({
    title: `参考视频 ${label}：生成哪个？`,
    hint: replacing ? "选一种重新生成，会覆盖这一格现有的片" : "生成完直接填进这一格",
    options: [
      { key: "depth", label: "\u26a1 生成深度视频", title: "用这一段的片子跑一遍「一键转深度视频」工作流" },
      { key: "mask", label: "\u751f\u6210\u906e\u7f69\u89c6\u9891", title: "SAM3 跟踪 + 遮罩扩散，一次出黑、绿两个文件" },
    ],
  });
  if (pick === "depth") startDepthGenerate(node, clip);
  else if (pick === "mask") await startMaskGenerate(node, clip);
  return pick;
}

// ---------- 遮罩视频：SAM3 跟踪 + 遮罩扩散 ----------
//
// 和深度同一条流水线（POST 提交、1.5s 轮询），差别是一次出两个文件：
// 黑的是纯遮罩（下游用），绿的是叠加预览（人眼看遮罩贴得准不准）。
// 参数按段记住：提示词 / 监控数量 / 扩散值，下次接着用上一次填的。

const maskJobs = new Map();   // clipId -> { promptId, started, timer }

/** 生成遮罩前的参数框。返回 {prompt, maxObjects, expandPx}，放弃返回 null。 */
function askMaskParams(clip) {
  const saved = clip.maskParams || {};
  const values = {
    prompt: typeof saved.prompt === "string" ? saved.prompt : "person",
    maxObjects: Number.isFinite(saved.maxObjects) ? saved.maxObjects : 1,
    expandPx: Number.isFinite(saved.expandPx) ? saved.expandPx : 64,
  };
  return new Promise((resolve) => {
    const mask = mk("div", "jp2-viewer");
    const box = mk("div", "jp2-choice-box jp2-param-box");
    box.append(mk("div", "jp2-choice-title", "生成遮罩视频"));
    box.appendChild(mk("div", "jp2-choice-hint", "跟踪谁 · 最多几个 · 向外扩多少"));

    const field = (label, input, hint) => {
      const row = mk("label", "jp2-field");
      row.appendChild(mk("span", "jp2-field-label", label));
      row.appendChild(input);
      if (hint) row.appendChild(mk("span", "jp2-field-hint", hint));
      box.appendChild(row);
      return input;
    };

    const text = mk("input", "jp2-input");
    text.type = "text";
    text.value = values.prompt;
    text.placeholder = "person";
    field("跟踪提示词", text, "对应画布里的「输入-提示词」");

    const count = mk("input", "jp2-input");
    count.type = "number";
    count.min = "0"; count.max = "64"; count.step = "1";
    count.value = String(values.maxObjects);
    field("监控数量", count, "「视频跟踪」最多跟几个对象，0 = 内部上限");

    const expand = mk("input", "jp2-input");
    expand.type = "number";
    expand.min = "0"; expand.max = "256"; expand.step = "1";
    expand.value = String(values.expandPx);
    field("扩散值", expand, "「遮罩扩散」向外扩的像素半径");

    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey);
      mask.remove();
      if (!ok) { resolve(null); return; }
      const out = {
        prompt: text.value.trim() || "person",
        maxObjects: Math.max(0, Math.min(64, Math.round(Number(count.value) || 0))),
        expandPx: Math.max(0, Math.min(256, Math.round(Number(expand.value) || 0))),
      };
      clip.maskParams = out;      // 按段记住，下次打开就是上次填的
      resolve(out);
    };
    // 函数声明有提升：finish 里先引用了它
    function onKey(event) {
      if (event.key === "Escape") finish(false);
    }

    const go = mk("button", "jp2-choice-btn", "\u26a1 开始生成");
    go.type = "button";
    go.title = "提交到 ComfyUI 队列，跑完自动填进格子里";
    go.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    });
    box.appendChild(go);

    const cancel = mk("button", "jp2-choice-cancel", "关闭");
    cancel.type = "button";
    cancel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    });
    box.appendChild(cancel);

    mask.appendChild(box);
    // 点弹窗外的空白处不再关闭：填参数时手滑点到旁边容易误关、丢掉已填内容。
    // 只有点下面的「关闭」按钮（或 Esc）才算放弃。
    document.body.appendChild(mask);
    document.addEventListener("keydown", onKey);
    text.focus?.();
  });
}

/**
 * 成片另存的文件名输入框。返回用户填的名字，放弃返回 null。
 * 同样不用 window.prompt：内嵌浏览器 / Electron 里 prompt() 直接返回 null。
 */
function askSaveName(ref, project, dir) {
  const base = String(ref?.name || "").replace(/\.[^.]+$/, "");
  return new Promise((resolve) => {
    const mask = mk("div", "jp2-viewer");
    const box = mk("div", "jp2-choice-box jp2-param-box");
    box.append(mk("div", "jp2-choice-title", "保存成片"));
    const hint = mk("div", "jp2-choice-hint",
      `存到 output/jianpu2/${project}/${dir}/保存文件/`);
    hint.style.wordBreak = "break-all";
    box.appendChild(hint);

    const row = mk("label", "jp2-field");
    row.appendChild(mk("span", "jp2-field-label", "文件名"));
    const text = mk("input", "jp2-input");
    text.type = "text";
    text.value = base;
    text.placeholder = "例如 最终版01";
    row.appendChild(text);
    row.appendChild(mk("span", "jp2-field-hint",
      "不用填扩展名，自动沿用原片格式；同名文件不会覆盖"));
    box.appendChild(row);

    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey);
      mask.remove();
      if (!ok) { resolve(null); return; }
      resolve(text.value.trim() || null);
    };
    function onKey(event) {
      if (event.key === "Escape") finish(false);
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
    }

    const go = mk("button", "jp2-choice-btn", "保存");
    go.type = "button";
    go.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    });
    box.appendChild(go);

    const cancel = mk("button", "jp2-choice-cancel", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    });
    box.appendChild(cancel);

    mask.appendChild(box);
    document.body.appendChild(mask);
    document.addEventListener("keydown", onKey);
    text.focus?.();
    text.select?.();
  });
}

async function startMaskGenerate(node, clip) {
  if (!clip.file) {
    setStatus(node, "先生成原片，再生成遮罩视频", "err");
    return;
  }
  if (maskJobs.has(clip.id)) {
    setStatus(node, "上一单遮罩还在跑，等它出结果", "run");
    return;
  }
  const params = await askMaskParams(clip);
  if (!params) return;

  clip.maskBusy = true;
  clip.maskNote = "遮罩 提交中…";
  renderBoard(node);
  paintDepthNote(node, clip, "maskBlack", "maskBusy");
  setStatus(node, "遮罩 生成中…", "run");
  try {
    const res = await api.fetchApi("/h3jianpu2/mask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: clip.file,
        project: String(ensureState(node).project?.name || ""),
        prompt: params.prompt,
        max_objects: params.maxObjects,
        expansion_px: params.expandPx,
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      console.error(`[H3俭朴2] 遮罩提交被拒绝（完整信息，可直接复制）
prompt_id: ${data.prompt_id || "(未提交)"}
error: ${data.error || `HTTP ${res.status}`}
node_errors: ${JSON.stringify(data.node_errors || {}, null, 2)}`);
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    maskJobs.set(clip.id, { promptId: data.prompt_id, started: Date.now(), timer: 0 });
    clip.maskNote = "遮罩 生成中…";
    paintDepthNote(node, clip, "maskBlack", "maskBusy");
    pollMaskJob(node, clip);
  } catch (error) {
    maskJobs.delete(clip.id);
    clip.maskBusy = false;
    clip.maskNote = "";
    if (!depthJobs.has(clip.id)) {
      clip.depthBusy = false;
      clip.depthNote = "";
    }
    renderBoard(node);
    setStatus(node, `遮罩生成失败：${error.message}`, "err");
    console.error("[H3俭朴2] 遮罩提交失败:", error);
  }
}

async function pollMaskJob(node, clip) {
  const job = maskJobs.get(clip.id);
  if (!job) return;
  let data = null;
  try {
    const url = `/h3jianpu2/mask?prompt_id=${encodeURIComponent(job.promptId)}`;
    const res = await api.fetchApi(url);
    data = await res.json();
  } catch (error) {
    data = { state: "retry" };      // 网络抖一下不算失败，下一轮再问
  }

  const finish = (text, tone) => {
    maskJobs.delete(clip.id);
    clip.maskBusy = false;
    clip.maskNote = "";
    // 动作迁移+无深度时进度借用了 depthBusy/depthNote 那格，一并清掉别留「生成中」；
    // 但深度正单独在跑时别碰它的状态。
    if (!depthJobs.has(clip.id)) {
      clip.depthBusy = false;
      clip.depthNote = "";
    }
    if (ensureState(node).activeId === clip.id) render(node);
    if (text) setStatus(node, text, tone);
  };

  if (data.state === "done" && data.refs) {
    // 两个文件一起进来：黑的是主产物，绿的只是预览。缺绿不算失败。
    if (data.refs.black) clip.maskBlack = data.refs.black;
    if (data.refs.green) clip.maskGreen = data.refs.green;
    finish(`遮罩视频已生成：${data.refs.black?.name || data.refs.green?.name}`, "ok");
    saveProject(node, clip, { archive: true, now: true });
    return;
  }
  if (data.state === "error") {
    console.error(`[H3俭朴2] 遮罩生成失败（完整信息，可直接复制）
prompt_id: ${data.prompt_id || job.promptId}
error: ${data.error || "未知原因"}
${data.detail || "(后端没给 detail)"}`);
    finish(`遮罩生成失败：${data.error || "未知原因"}`, "err");
    return;
  }
  if (data.state === "missing") {
    finish("遮罩生成中断（ComfyUI 队列里找不到这一单，可能重启过）", "err");
    return;
  }

  const secs = Math.round((Date.now() - job.started) / 1000);
  clip.maskNote = data.state === "pending" ? "遮罩 排队中…" : `遮罩 生成中 ${secs}s`;
  paintDepthNote(node, clip, "maskBlack", "maskBusy");
  job.timer = setTimeout(() => pollMaskJob(node, clip), 1500);
}

/**
 * 参考视频槽（第 2 路 = 深度视频）：空的时候是「框 + 加号」点一下导入；
 * 已导入显示首帧 + 文件名，右上角 ▶ 预览 / ⟳ 重新选择 / ⊘ 忽略。
 *
 * label 是格子上角的序号（1/2/3），人话名（原片 / 深度视频）只进提示文字：
 * 槽里的片子本身也可能被换掉，界面上就按 H3 的槽位报号，不按内容起名。
 */
/**
 * 「忽略」开关只改这一格的样式和提示，不重画面板。
 *
 * 原来点一下忽略就 render()，28 段的项目要重建 28 张卡（每张还去抽一帧缩略图），
 * 滚到哪儿、hover 哪张、编辑器里正在输入的选区全跟着闪一下。
 */
function paintIgnore(box, button, ignored, titleText) {
  if (box) {
    box.classList.toggle("jp2-ignored", Boolean(ignored));
    box.title = titleText(Boolean(ignored));
  }
  if (button) {
    button.title = ignored
      ? "恢复这一路参考：重新喂给 H3"
      : "忽略这一路参考：这次不喂给 H3";
    button.classList.toggle("jp2-tool-off", Boolean(ignored));
  }
}

function videoSlot(node, clip, key, label, accept, options) {
  const opts = options || {};
  const human = opts.human || label;
  const ref = clip[key];
  // 深度槽可以由面板自己跑工作流生成，其余槽只能导入
  const canGenerate = Boolean(opts.generate);
  // 两种生成各有各的忙碌标记：深度跑着不挡遮罩，遮罩跑着也不挡深度
  const busyKey = opts.busyKey || "depthBusy";
  const noteKey = opts.noteKey || "depthNote";
  const busy = canGenerate && Boolean(clip[busyKey]);
  // 这一路在 H3 里是第几个参考视频（0=原片、1=深度）：给了才显示「忽略」开关
  const refIndex = Number.isInteger(opts.refIndex) ? opts.refIndex : -1;
  // 第 3 路参考视频不走 refIgnore 数组（下标跟 H3 槽位对不上），单独用布尔字段
  const ignoreKey = opts.ignoreKey || "";
  const ignoreList = Array.isArray(clip.refIgnore) ? clip.refIgnore : (clip.refIgnore = []);
  const ignored = ignoreKey ? Boolean(clip[ignoreKey]) : (refIndex >= 0 && Boolean(ignoreList[refIndex]));
  const box = mk("div", "jp2-drop jp2-vidslot jp2-depth" + (ref ? " jp2-filled" : "")
    + (busy ? " jp2-busy" : "") + (ignored ? " jp2-ignored" : ""));
  box.dataset.slot = key;
  box.appendChild(mk("span", "jp2-slotname", label));
  // 生成进度要就地改这一行字，把引用挂到 ui 上（不进 properties，不参与序列化）
  if (node._jp2) {
    node._jp2.slots = node._jp2.slots || {};
    node._jp2.slots[key] = { box, cap: null, gen: null, label: human, clipId: clip.id,
                             key, busyKey, noteKey };
  }

  const useFile = async (file) => {
    if (!file) return;
    try {
      clip[key] = await uploadVideo(file);
      renderBoard(node);            // 换的是这一段的素材，轨道卡片不受影响
      // 素材换了：连文件一起归档进项目 assets/，这样整个目录能独立搬走
      saveProject(node, clip, { archive: true, now: true });
    } catch (error) {
      console.error(`[H3俭朴2] ${human}导入失败:`, error);
    }
  };

  if (ref) {
    box.title = `参考视频 ${label}（${human}）：${ref.name}`
      + (opts.previewOnly ? "（只是预览，不喂给 H3）" : ignored ? "（已忽略，这次不喂给 H3）" : "");
    box.appendChild(firstFrame(ref, "jp2-media"));

    const tools = mk("div", "jp2-tools");
    tools.appendChild(toolButton("\u25b6", `预览${human}`, () => openPreview(ref, "video", ref.name)));
    tools.appendChild(toolButton("\u21bb", `重新选择${human}`, async () => {
      await useFile(await pickFile(accept));
    }));
    // 忽略：文件留着，只是这次不喂给 H3 的参考视频槽（断开对应的 ref_video_N）
    if (refIndex >= 0 || ignoreKey) {
      let toggle = null;
      toggle = toolButton("\u2298",
        ignored ? "恢复这一路参考：重新喂给 H3" : "忽略这一路参考：这次不喂给 H3",
        () => {
          let next;
          if (ignoreKey) {
            next = !Boolean(clip[ignoreKey]);
            clip[ignoreKey] = next;
          } else {
            next = !Boolean((clip.refIgnore || [])[refIndex]);
            clip.refIgnore = (clip.refIgnore || []).slice();
            clip.refIgnore[refIndex] = next;
          }
          paintIgnore(box, toggle, next, (on) => `参考视频 ${label}（${human}）：${ref.name}`
            + (on ? "（已忽略，这次不喂给 H3）" : ""));
          saveProject(node, clip);
        });
      if (ignored) toggle.classList.add("jp2-tool-off");
      tools.appendChild(toggle);
    }
    // 删除：真把这路挪走，后面的格子顶上来（第 2 格空了，第 3 格就变成第 2 路）
    // 忽略是「留着但不喂」，删除是「不存在这一路」—— 两件事别混
    if (opts.deletable !== false) {
      tools.appendChild(toolButton("\u00d7", `删除这一路（${human}），后面的往前顶`, () => {
        clip[key] = null;
        if (ignoreKey) clip[ignoreKey] = false;
        if (refIndex >= 0 && Array.isArray(clip.refIgnore) && clip.refIgnore.length > refIndex) {
          const list = clip.refIgnore.slice();
          list.splice(refIndex, 1);      // 后面的忽略标记跟着往前进一位
          clip.refIgnore = list;
        }
        renderBoard(node);          // 只影响这一段的格子，轨道卡片不用动
        saveProject(node, clip);
      }));
    }
    box.appendChild(tools);

    // 底条常驻显示文件名和「⚡ 生成」：改过工作流参数、或者想换一版结果时直接点，
    // 不用再 hover 找右上角的小图标。点开仍要先选生成哪一种（深度 / 遮罩）。
    // 重跑期间这行就变成进度。
    const bar = mk("div", "jp2-dropbar");
    const nameEl = mk("span", "jp2-dropname",
      busy ? (clip[noteKey] || "生成中…") : ref.name);
    bar.appendChild(nameEl);
    node._jp2.slots[key].name = nameEl;
    if (canGenerate) {
      const again = mk("button", "jp2-redo", busy ? "\u751f\u6210\u4e2d\u2026" : "\u26a1 \u751f\u6210");
      again.type = "button";
      again.title = "选一种生成到这一格，会覆盖现有的片";
      again.disabled = busy;
      again.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();       // 别冒泡成「打开预览」
        await chooseGenerate(node, clip, label, true);
      });
      bar.appendChild(again);
      node._jp2.slots[key].gen = again;
      node._jp2.slots[key].redo = again;
    }
    box.appendChild(bar);

    box.addEventListener("click", () => openPreview(ref, "video", ref.name));
  } else {
    box.title = busy ? "正在跑深度工作流…"
      : (canGenerate ? `点击导入参考视频 ${label}，或用下面的按钮直接生成` : `点击导入参考视频 ${label}`);
    const plus = mk("b", "jp2-plus", busy ? "\u25cf" : "+");
    const cap = mk("span", "jp2-dropcap", clip[noteKey] || human);
    box.append(plus, cap);
    node._jp2.slots[key].cap = cap;
    if (canGenerate) {
      // 一个「生成」按钮进去再选生成什么：以后还会加别的（遮罩），按钮上不写死一种
      const gen = mk("button", "jp2-genbtn", busy ? "生成中…" : "生成");
      gen.type = "button";
      gen.title = "选一种生成到这一格";
      gen.disabled = busy;
      gen.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();       // 别冒泡成「点击导入」
        await chooseGenerate(node, clip, label, false);
      });
      box.appendChild(gen);
      node._jp2.slots[key].gen = gen;
    }
    box.addEventListener("click", async () => {
      await useFile(await pickFile(accept));
    });
  }

  // 直接把文件丢到框上也算导入，别让它冒泡到节点级「添加原片」
  box.addEventListener("dragover", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  box.addEventListener("drop", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await useFile(event.dataTransfer?.files?.[0] || null);
  });
  return box;
}

/**
 * 第 1 路参考视频 = 这一段自己的片子（习惯上是原片，但也可以换）。
 *
 * 能做的三件事：▶ 预览 / ⟳ 重新选择（换文件，段目录和已有产物都不动）/ ⊘ 忽略。
 * 不做「清空」：这一段没有片子就整段没法跑，要换就换、不要删。
 */
function sourceSlot(node, clip) {
  const ignored = Boolean((clip.refIgnore || [])[0]);
  const ref = clip.file;
  const box = mk("div", "jp2-drop jp2-vidslot" + (ref ? " jp2-filled" : "") + (ignored ? " jp2-ignored" : ""));
  box.dataset.slot = "file";
  box.appendChild(mk("span", "jp2-slotname", "1"));

  if (!ref) {
    box.title = "这一段还没有片子：点一下导入，或者把视频拖进来";
    box.append(mk("b", "jp2-plus", "?"), mk("span", "jp2-dropcap", "缺原片"));
    box.addEventListener("click", async () => {
      await replaceSource(node, clip, await pickFile("video/*"));
    });
    box.addEventListener("dragover", (event) => { event.preventDefault(); event.stopPropagation(); });
    box.addEventListener("drop", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await replaceSource(node, clip, event.dataTransfer?.files?.[0] || null);
    });
    return box;
  }

  box.title = `参考视频 1（原片）：${ref.name}` + (ignored ? "（已忽略，这次不喂给 H3）" : "");
  box.appendChild(firstFrame(ref, "jp2-media"));

  const tools = mk("div", "jp2-tools");
  tools.appendChild(toolButton("\u25b6", "预览原片", () => openPreview(ref, "video", ref.name)));
  tools.appendChild(toolButton("\u21bb", "重新选择原片（换这一个槽里的片子）", async () => {
    await replaceSource(node, clip, await pickFile("video/*"));
  }));
  let toggle = null;
  toggle = toolButton("\u2298",
    ignored ? "恢复这一路参考：重新喂给 H3" : "忽略这一路参考：这次不喂给 H3",
    () => {
      const next = !Boolean((clip.refIgnore || [])[0]);
      clip.refIgnore = (clip.refIgnore || [false, false]).slice();
      clip.refIgnore[0] = next;
      paintIgnore(box, toggle, next,
        (on) => `参考视频 1（原片）：${ref.name}` + (on ? "（已忽略，这次不喂给 H3）" : ""));
      saveProject(node, clip);
    });
  if (ignored) toggle.classList.add("jp2-tool-off");
  tools.appendChild(toggle);
  box.appendChild(tools);

  const bar = mk("div", "jp2-dropbar");
  bar.appendChild(mk("span", "jp2-dropname", ref.name));
  box.appendChild(bar);
  box.addEventListener("click", () => openPreview(ref, "video", ref.name));

  // 只读槽：文件拖上来不要冒泡成节点级「添加原片」
  box.addEventListener("dragover", (event) => { event.preventDefault(); event.stopPropagation(); });
  box.addEventListener("drop", (event) => { event.preventDefault(); event.stopPropagation(); });
  return box;
}

/** 参考图条：最多 9 张，横向排开，滚轮可横着翻，末尾一个加号继续加。 */
function refStrip(node, clip) {
  const strip = mk("div", "jp2-refstrip");
  strip.dataset.slot = "refImages";

  clip.refImages.forEach((ref, i) => {
    const ignored = Boolean((clip.refImageIgnore || [])[i]);
    const cell = mk("div", "jp2-ref" + (ignored ? " jp2-refoff" : ""));
    cell.dataset.ref = String(i);
    cell.title = `${ref.name}（点击预览）` + (ignored ? "（已忽略，这次不喂给 H3）" : "");
    const img = mk("img");
    img.src = viewUrl(ref);
    img.alt = ref.name;
    cell.appendChild(img);
    cell.appendChild(mk("span", "jp2-idx", String(i + 1)));
    // 忽略（左下角）：图还留着，只是这次不注入给 H3；后面的图会依次顶上，不留空位
    let ignoreBtn = null;
    ignoreBtn = toolButton("\u2298",
      ignored ? "恢复这张参考图：重新喂给 H3" : "忽略这张参考图：这次不喂给 H3",
      () => {
        const on = !Boolean((clip.refImageIgnore || [])[i]);
        clip.refImageIgnore = (clip.refImageIgnore || []).slice();
        clip.refImageIgnore[i] = on;
        // 就地改这一格的样式和提示：图多的时候每次重画整条会闪
        cell.classList.toggle("jp2-refoff", on);
        cell.title = `${ref.name}（点击预览）` + (on ? "（已忽略，这次不喂给 H3）" : "");
        ignoreBtn.title = on ? "恢复这张参考图：重新喂给 H3" : "忽略这张参考图：这次不喂给 H3";
        ignoreBtn.classList.toggle("jp2-tool-off", on);
        saveProject(node, clip);
      }, "jp2-refignore");
    if (ignored) ignoreBtn.classList.add("jp2-tool-off");
    cell.appendChild(ignoreBtn);
    const tools = mk("div", "jp2-reftools");
    // 替换这张（原位覆盖，后面的图和忽略开关都不动）：以前想换第 1 张得先删它
    // 再把后面全删掉重新传，太麻烦。新图先上传进 input，再只改这一格。
    tools.appendChild(toolButton("\u21bb", "替换这张参考图（后面的图保留原位）", async () => {
      const file = await pickFile("image/*");
      if (!file) return;
      try {
        const replacement = await uploadFile(file);
        clip.refImages[i] = replacement;
        renderBoard(node);                       // 只重画素材条，轨道卡片不动
        saveProject(node, clip, { archive: true, now: true });
      } catch (error) {
        console.error("[H3俭朴2] 参考图替换失败:", error);
        toast("参考图替换失败：" + (error?.message || error), "err");
      }
    }, "jp2-refbtn"));
    tools.appendChild(toolButton("\u00d7", "移除这张参考图", () => {
      clip.refImages.splice(i, 1);
      // 忽略标记跟图同步删，否则后面每一张的开关都会串位
      clip.refImageIgnore.splice(i, 1);
      renderBoard(node);            // 只重画这一段的素材条，轨道卡片不动
      saveProject(node, clip, { now: true });
    }, "jp2-refbtn"));
    cell.appendChild(tools);
    cell.addEventListener("click", () => openPreview(ref, "image", ref.name));
    strip.appendChild(cell);
  });

  const add = mk("button", "jp2-refadd", "+");
  add.type = "button";
  add.disabled = clip.refImages.length >= MAX_REFS;
  add.title = add.disabled ? `最多 ${MAX_REFS} 张参考图` : "添加参考图（可一次多选）";
  add.addEventListener("click", async () => {
    const room = MAX_REFS - clip.refImages.length;
    if (room <= 0) return;
    const files = (await pickFiles("image/*", true)).slice(0, room);
    for (const file of files) {
      try {
        clip.refImages.push(await uploadFile(file));
      } catch (error) {
        console.error("[H3俭朴2] 参考图导入失败:", error);
      }
    }
    if (files.length) {
      renderBoard(node);           // 素材条变了，轨道卡片不变
      saveProject(node, clip, { archive: true, now: true });
    }
  });
  // 加号固定在条外，不跟着滚动，任何时候都能点
  const row = mk("div", "jp2-refrow");
  row.append(strip, add);

  // 鼠标滚轮竖着滚，就让它横着走
  strip.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY;
  }, { passive: false });

  // 标题（参考图 N/9）由素材区统一给，这里只返回「一排格子 + 加号」
  return row;
}

// ---------- 提示词放大镜 ----------
//
// 面板上的两个提示词框只有 70px 高，几十上百字的提示词在里面看不全，改错字也难
// 看出来。放大镜把它放到整页大字编辑器里 —— 改的是同一个 clip 字段，边打边同步
// 回小格子，关掉不丢字，也没有第二份「草稿」需要记。

let zoomRoot = null;

function zoomEscape(event) {
  if (event.key !== "Escape") return;
  // 抢在画布自己的 Esc 处理之前关掉：不然按一下可能把别的东西也关了
  event.preventDefault();
  event.stopPropagation();
  closePromptZoom();
}

function closePromptZoom() {
  document.removeEventListener("keydown", zoomEscape, true);
  if (zoomRoot) {
    zoomRoot.remove();
    zoomRoot = null;
  }
}

function openPromptZoom(opts) {
  closePromptZoom();
  const mask = mk("div", "jp2-zoom-mask");
  const panel = mk("div", "jp2-zoom-panel");
  const top = mk("div", "jp2-zoom-top");
  const title = mk("div", "jp2-zoom-title", opts.title || "提示词");
  const count = mk("div", "jp2-zoom-count");
  const close = mk("button", "jp2-cfg-x", "\u00d7");
  close.type = "button";
  close.title = "关闭（Esc）";

  const area = mk("textarea", "jp2-zoom-area");
  area.value = opts.value || "";
  area.placeholder = opts.placeholder || "";
  area.spellcheck = false;
  // 只读模式：看历史存档用，不让改动（历史是存下来的版本，不该被就地改写）
  const readonly = Boolean(opts.readonly);
  if (readonly) area.readOnly = true;

  const foot = mk("div", "jp2-zoom-foot");
  const done = mk("button", "jp2-zoom-done", readonly ? "关闭" : "完成");
  done.type = "button";

  const paintCount = () => { count.textContent = `${area.value.length} 字`; };
  paintCount();

  // 每敲一个字都写回 clip：关窗、刷新、直接点运行，拿到的都是这上面写的
  area.addEventListener("input", () => {
    paintCount();
    if (!readonly && opts.onInput) opts.onInput(area.value);
  });

  close.addEventListener("click", closePromptZoom);
  done.addEventListener("click", closePromptZoom);
  mask.addEventListener("pointerdown", (event) => {
    if (event.target === mask) closePromptZoom();
  });
  document.addEventListener("keydown", zoomEscape, true);

  top.append(title, count, close);
  foot.append(mk("span", null, readonly ? "历史存档 · 只读查看（Esc 关闭）" : "边打边同步回面板，关掉就是保存"), done);
  panel.append(top, area, foot);
  mask.appendChild(panel);
  document.body.appendChild(mask);
  zoomRoot = mask;
  try {
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  } catch (error) { /* 焦点抢不到不影响编辑 */ }
}

/** 提示词标签右边那颗放大镜。 */
function zoomButton(label, mirror, placeholder, getValue, setValue) {
  const button = mk("button", "jp2-zoom", "\ud83d\udd0d");
  button.type = "button";
  button.title = `放大编辑${label}（Esc 关闭）`;
  button.addEventListener("pointerdown", (event) => event.stopPropagation());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openPromptZoom({
      title: label,
      placeholder,
      value: getValue(),
      onInput: (text) => {
        setValue(text);
        mirror.value = text;      // 小格子跟着变，关掉以后看到的也是新内容
      },
    });
  });
  return button;
}

// ---------- 提示词历史：每次提交一采存一版，点一条恢复 ----------

let historyRoot = null;

function closePromptHistory() {
  document.removeEventListener("keydown", historyEscape, true);
  if (historyRoot) {
    historyRoot.remove();
    historyRoot = null;
  }
}

function historyEscape(event) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  closePromptHistory();
}

/** 把秒级时间戳显示成本地时间。 */
function historyTime(ts) {
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 打开历史面板，列出这个片段存过的提示词。
 * onPick(text) 由调用方把选中的文本填回提示词框（并触发保存）。
 */
async function openPromptHistory(node, clip, onPick) {
  closePromptHistory();
  const project = projectName(node);
  const mask = mk("div", "jp2-zoom-mask");
  const panel = mk("div", "jp2-zoom-panel");
  const top = mk("div", "jp2-zoom-top");
  top.append(mk("div", "jp2-zoom-title", "历史提示词"));
  const close = mk("button", "jp2-cfg-x", "\u00d7");
  close.type = "button";
  close.title = "关闭（Esc）";
  close.addEventListener("click", closePromptHistory);
  top.appendChild(close);

  const list = mk("div", "jp2-hist-list");
  list.appendChild(mk("div", "jp2-hist-empty", "读取中…"));

  const foot = mk("div", "jp2-zoom-foot");
  foot.appendChild(mk("span", null, "点某条的「放大」看全文 · 「恢复」填回编辑框 · 点提示词旁的「保存」存入新版本"));

  panel.append(top, list, foot);
  mask.appendChild(panel);
  document.body.appendChild(mask);
  historyRoot = mask;
  document.addEventListener("keydown", historyEscape, true);

  if (!project) {
    list.replaceChildren(mk("div", "jp2-hist-empty", "还没有项目，先建一个"));
    return;
  }

  let data;
  try {
    data = await postJSON("/h3jianpu2/prompt-history", {
      action: "list", project, clip_id: clip.id || "",
    });
  } catch (error) {
    list.replaceChildren(mk("div", "jp2-hist-empty", `读取失败：${error}`));
    return;
  }
  if (historyRoot !== mask) return;   // 面板已经被关掉了
  const items = (data && data.items) || [];
  if (!data || !data.ok) {
    list.replaceChildren(mk("div", "jp2-hist-empty", `读取失败：${(data && data.error) || "未知错误"}`));
    return;
  }
  if (!items.length) {
    list.replaceChildren(mk("div", "jp2-hist-empty", "还没有历史，点提示词旁的「保存」存入一版"));
    return;
  }

  list.replaceChildren();
  for (const item of items) {
    const text = String(item.prompt || "");
    const card = mk("div", "jp2-hist-item");
    const meta = mk("div", "jp2-hist-meta");
    const stamp = historyTime(item.ts);
    const zoom = mk("span", "zoom", "放大 ⤢");
    zoom.title = "用大编辑器看这一版的全文（只读）";
    zoom.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closePromptHistory();                 // 先关列表，再开放大编辑器，避免两层遮罩叠加
      openPromptZoom({
        title: `历史提示词 · 第 ${Number(item.segment) || 1} 段 · ${stamp}`,
        value: text,
        readonly: true,                     // 历史是存档，只读不改
      });
    });
    const restore = mk("span", "restore", "恢复 ↩");
    restore.title = "把这一版填回编辑框";
    restore.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onPick(text);
      closePromptHistory();
    });
    const del = mk("span", "del", "删除 ×");
    del.title = "删除这一版历史（不可恢复）";
    del.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!window.confirm("删除这一版历史提示词？删了就找不回来了。")) return;
      del.textContent = "…";
      try {
        const data = await postJSON("/h3jianpu2/prompt-history", {
          action: "remove", project, clip_id: clip.id || "", id: item.id,
        });
        if (data && data.ok) {
          openPromptHistory(node, clip, onPick);   // 重新拉一遍列表刷新
        } else {
          del.textContent = "失败";
        }
      } catch (error) {
        console.warn("[H3俭朴2] 删除历史提示词失败:", error);
        del.textContent = "失败";
      }
    });
    meta.append(
      mk("span", "seg", `第 ${Number(item.segment) || 1} 段`),
      mk("span", null, stamp),
      zoom,
      restore,
      del,
    );
    // 列表里只放预览（CSS 截断到几行）；看全文点「放大」。不整卡点击，避免误恢复。
    card.append(meta, mk("div", "jp2-hist-text", text));
    list.appendChild(card);
  }
}

/** 提示词标签右边那颗保存按钮：手动把当前提示词存一版到历史。 */
function saveHistoryButton(node, clip, mirror, segmentOverride) {
  const button = mk("button", "jp2-histsave", "保存");
  button.type = "button";
  button.title = "把当前提示词存一版到历史（点保存才存，提交不会自动存）";
  button.addEventListener("pointerdown", (event) => event.stopPropagation());
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const text = String(mirror.value || "");
    const project = projectName(node);
    if (!text.trim()) {
      button.textContent = "空";
      setTimeout(() => { button.textContent = "保存"; }, 1000);
      return;
    }
    if (!project) {
      button.textContent = "无项目";
      setTimeout(() => { button.textContent = "保存"; }, 1200);
      return;
    }
    button.disabled = true;
    button.textContent = "…";
    try {
      const data = await postJSON("/h3jianpu2/prompt-history", {
        action: "add", project, clip_id: clip.id || "",
        segment: segmentOverride || Number(clip.segment) || 1, prompt: text,
      });
      button.textContent = data && data.ok ? "已存" : "失败";
    } catch (error) {
      console.warn("[H3俭朴2] 历史提示词保存失败:", error);
      button.textContent = "失败";
    }
    setTimeout(() => { button.disabled = false; button.textContent = "保存"; }, 1200);
  });
  return button;
}

/** 提示词标签右边那颗历史按钮。 */
function historyButton(node, clip, mirror, setValue) {
  const button = mk("button", "jp2-hist", "历史");
  button.type = "button";
  button.title = "查看/恢复这条片段的历史提示词";
  button.addEventListener("pointerdown", (event) => event.stopPropagation());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openPromptHistory(node, clip, (text) => {
      setValue(text);
      mirror.value = text;      // 小格子跟着变
    });
  });
  return button;
}

/**
 * 这张卡「分段用的接续帧数」。已分段时取分段那一刻锁在 clip.joinFrames 里的值
 * （改高级设置不影响已分好的段）；没分段/老卡没有该字段时，回退到高级设置当前值。
 * 工作流跳帧公式用的就是这个数：(单段 - 接续帧) × (段号-1)。
 */
function joinFramesOf(node, clip) {
  if (clip?.segmented && JOIN_FRAME_CHOICES.includes(Number(clip.joinFrames))) {
    return Number(clip.joinFrames);
  }
  return Number(ensureState(node).advanced?.joinFrames) || ADV_DEFAULTS.joinFrames;
}

/**
 * 分段数：和工作流跳帧公式一致。
 *   N = 1                                                   若 原片帧数 <= 单段帧数
 *   N = 1 + ceil((原片帧数 - 单段) / (单段 - 接续帧))          否则
 * 段数在点「分段」那一刻按接续帧算好并锁定；这里实时算用于分段按钮和没分段时的预览。
 * 原片帧数还读不到时返回 0，调用方据此提示「还在读帧数」。
 */
function segmentCountOf(node, clip) {
  const total = Math.floor(Number(clip?.frames) || 0);
  const per = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
  const join = joinFramesOf(node, clip);
  if (!total || per <= join) return total ? 1 : 0;
  return total <= per ? 1 : 1 + Math.ceil((total - per) / (per - join));
}

/** 第 seg 段在原片里的起始帧（跳帧公式，和后端/模板一致）。 */
function segmentStartFrame(node, clip, seg) {
  const per = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
  const join = joinFramesOf(node, clip);
  return Math.max(0, (Number(clip?.startFrame) || 0) + (per - join) * (Math.max(1, seg) - 1));
}

/**
 * 第 seg 段「成片」在原片里的起始帧——对比视图左片、预览本段用这个口径。
 * 生成时段 seg 加载原片 [skip, skip+per]（skip 见 segmentStartFrame），
 * 从段 2 起砍掉开头 join 帧接续，成片对应原片 [skip+join, skip+per]。
 * 于是成片起点 = 0(段1) / 107 / 192 …（per=107, join=22），
 * 也就是「第一段 0，第二段 107，第三段 107+85」。
 * 注意：时间轴段块展示的是「加载范围+重叠」，合并音频起点另有口径，
 * 这两处继续用 segmentStartFrame，不受这里影响。
 */
function segmentMadeStartFrame(node, clip, seg) {
  const per = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
  const join = joinFramesOf(node, clip);
  const s = Math.max(1, seg);
  const base = Number(clip?.startFrame) || 0;
  return Math.max(0, base + (per - join) * (s - 1) + (s > 1 ? join : 0));
}

/** 当前在编辑的那一段的提示词（未分段时就是整条的 clip.prompt）。 */
function activePrompt(clip) {
  if (!clip?.segmented) return String(clip?.prompt || "");
  const i = Math.max(1, Math.floor(Number(clip.segActive) || 1)) - 1;
  return String(clip.segPrompts?.[i] || "");
}

/** 把当前编辑框里的文本写回当前段（未分段写 clip.prompt）。 */
function setActivePrompt(clip, text) {
  if (!clip?.segmented) { clip.prompt = String(text || ""); return; }
  const i = Math.max(1, Math.floor(Number(clip.segActive) || 1)) - 1;
  clip.segPrompts = clip.segPrompts || [];
  while (clip.segPrompts.length <= i) clip.segPrompts.push("");
  clip.segPrompts[i] = String(text || "");
}

/**
 * 提示词上方的时间轴：一整条原片轨道，每段按自己的起始帧铺上去，
 * 相邻段错开 (单段-5) 帧、段块自身宽 单段帧，所以视觉上重叠 5 帧。
 * 单击一段 = 切到那段编辑提示词；双击 = 预览原片那一段。
 */
function segmentTimeline(node, clip) {
  const total = segmentCountOf(node, clip);
  const box = mk("div", "jp2-segtl");
  if (!total) {
    box.appendChild(mk("span", "jp2-segtl-hint", "正在读原片帧数，稍后显示分段…"));
    return box;
  }
  const per = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
  const join = joinFramesOf(node, clip);
  const srcFrames = Math.max(per, Math.floor(Number(clip.frames) || per));
  const origin = Number(clip.startFrame) || 0;

  const head = mk("div", "jp2-segtl-head");
  head.appendChild(mk("span", null,
    `原片分段 · ${total} 段 × ${per} 帧 · 相邻重叠 ${join} 帧`));
  const active = Math.max(1, Math.min(total, Math.floor(Number(clip.segActive) || 1)));
  const activeStart = Math.max(0, segmentStartFrame(node, clip, active) - origin);
  head.appendChild(mk("span", "jp2-segtl-hint",
    `第 ${active} 段 · 原片 ${activeStart}–${Math.min(srcFrames, activeStart + per)} 帧`));

  const prev = mk("button", "jp2-dry jp2-segtl-prev", "预览本段");
  prev.type = "button";
  prev.title = "预览当前选中这一段原片（从该段起始帧开始播）";
  prev.addEventListener("click", () => previewSegment(node, clip, clip.segActive));
  head.appendChild(prev);

  const unsplit = mk("button", "jp2-dry jp2-segtl-off", "取消分段");
  unsplit.type = "button";
  unsplit.title = "回到整条原片共用一个提示词；分段提示词保留，再点分段还能用";
  unsplit.addEventListener("click", () => {
    if (!window.confirm("取消分段？整条原片会改用一个提示词（现有分段提示词会保留，重新点分段可恢复）。")) return;
    clip.segmented = false;
    saveProject(node, clip, { now: true });
    renderBoard(node);
  });
  head.appendChild(unsplit);
  box.appendChild(head);

  const track = mk("div", "jp2-segtrack");
  track.title = `整条原片轨道：每段按起始帧铺开，左端斜纹是与上一段重合的 ${join} 帧；单击选段编辑，双击预览原片`;
  const done = new Set((clip.results?.first || []).map((r) => Number(r.segment) || 0));
  // 单击选段会重画整块编辑区，元素当场被换掉，原生 dblclick 凑不齐两次点击。
  // 所以自己按点击间隔识别双击：单击延迟一小会儿再切段，双击则取消定时器直接预览。
  let clickTimer = null;
  let lastSeg = 0;
  let lastAt = 0;
  for (let i = 1; i <= total; i += 1) {
    const start = Math.max(0, segmentStartFrame(node, clip, i) - origin);
    const left = Math.min(100, start / srcFrames * 100);
    const width = Math.max(0, Math.min(100 - left, per / srcFrames * 100));
    const cell = mk("button", "jp2-segcell"
      + (i === clip.segActive ? " jp2-on" : "")
      + (done.has(i) ? " jp2-done" : ""), String(i));
    cell.type = "button";
    cell.style.left = `${left}%`;
    cell.style.width = `${width}%`;
    cell.style.zIndex = String(i);        // 后一段压在前一段上，交叠那截看得见
    cell.style.setProperty("--ov", `${(join / per * 100).toFixed(2)}%`);
    cell.title = `第 ${i} 段（原片第 ${start}–${Math.min(srcFrames, start + per)} 帧）· 单击编辑提示词 · 双击预览原片`;
    cell.addEventListener("click", () => {
      const now = Date.now();
      if (lastSeg === i && now - lastAt < 320) {
        if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
        lastSeg = 0;
        if (clip.segActive !== i) {
          clip.segActive = i;
          saveProject(node, clip);
          renderBoard(node);
        }
        previewSegment(node, clip, i);
        return;
      }
      lastSeg = i;
      lastAt = now;
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        if (clip.segActive === i) return;
        clip.segActive = i;
        saveProject(node, clip);
        renderBoard(node);                 // 只重画编辑区：换编辑目标，轨道/结果不动
      }, 320);
    });
    track.appendChild(cell);
  }
  box.appendChild(track);
  return box;
}

/** 预览原片某一段：复用全屏播放器，只播这一段，到段末就停、不往后放。 */
function previewSegment(node, clip, seg) {
  if (!clip.file) return;
  const start = segmentMadeStartFrame(node, clip, seg);
  const per = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
  const join = joinFramesOf(node, clip);
  // 成片长度：段 1 是整段 per，后面各段砍掉开头 join 帧接续，只剩 per-join。
  const madeLen = Math.max(1, seg > 1 ? per - join : per);
  const endAt = (start + madeLen) / VIDEO_FPS;   // 本段成片结束：到这儿就暂停，后面不播
  // openPreview 返回遮罩 DOM；在里面找 <video>，元数据好了就跳到起始帧。
  const mask = openPreview(clip.file, "video", `原片 · 第 ${seg} 段（第 ${start} 帧起）`);
  const video = mask?.querySelector("video.jp2-viewer-media");
  if (!video) return;
  video.loop = false;                        // 播放器默认是整条循环，分段预览不要循环
  const seek = () => {
    try { video.currentTime = start / VIDEO_FPS; } catch (error) { /* 还没元数据 */ }
  };
  // 播到本段最后一帧就停住；手动往后拖也拉回本段，不会看到下一段的画面。
  video.addEventListener("timeupdate", () => {
    if (Number(video.currentTime) >= endAt) {
      video.pause();
      try { video.currentTime = (start + madeLen - 0.5) / VIDEO_FPS; } catch (error) { /* 忽略 */ }
    }
  });
  video.addEventListener("loadedmetadata", seek, { once: true });
  seek();
}

/** 提示词标签旁的「分段」按钮：按当前配置把原片切成 N 段，每段提示词先复制当前这条。 */
function segmentButton(node, clip) {
  const button = mk("button", "jp2-histsave jp2-segbtn", "分段");
  button.type = "button";
  button.title = "按当前单段帧数 + 接续帧数把原片分段，每段单独写提示词";
  button.addEventListener("click", () => {
    if (clip.segmented) {
      toast("已经分段了：点时间轴上的段号切换编辑", "info");
      return;
    }
    if (!clip.frames) {
      toast("还在读原片帧数，稍等一下再点分段", "bad");
      return;
    }
    // 锁存这次分段用的接续帧：之后改高级设置也不影响这张卡的分段口径。
    // 取消分段后重新点分段，会在这里重新取当前值。
    clip.joinFrames = Number(ensureState(node).advanced?.joinFrames) || ADV_DEFAULTS.joinFrames;
    const total = segmentCountOf(node, clip);
    if (!total) { toast("读不到原片帧数，没法分段", "bad"); return; }
    const seed = String(clip.prompt || "");
    clip.segPrompts = Array.from({ length: total }, () => seed);
    clip.segActive = 1;
    clip.segmented = true;
    saveProject(node, clip, { now: true });
    renderBoard(node);
    toast(`已按 ${snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT))} 帧 / 接续 ${clip.joinFrames} 帧分成 ${total} 段`, "ok");
  });
  return button;
}

function editorFor(node, clip) {
  const state = ensureState(node);
  const index = state.clips.indexOf(clip);
  const box = mk("div", "jp2-fields");
  // 第 2 路槽位的显示名跟玩法走：动作迁移=深度视频，人物替换=遮罩视频。
  // 只是显示，数据字段（depthVideo / maskBlack）和检测逻辑都不变。
  const secondLabel = modeOf(node) === "人物替换" ? "遮罩视频" : "深度视频";

  // 头部只放原片名。原来这里还有个「第 N 段」步进器，其实改它没有任何作用：
  // 整段运行时模板永远从第 1 段起跑（段号由循环给），单段重采用的是结果卡片上那一段，
  // 都不读这个值 —— 2026-12-01 去掉。
  const head = mk("div", "jp2-head");
  head.append(mk("span", null, clip.file?.name || "未命名原片"));
  box.appendChild(head);

  // 素材：上面参考视频，下面参考图（最多 9 张）。
  // 参考视频按顺序往后排：1 原片 → 2 深度 → 3 遮罩（黑）→ 4 遮罩（绿）。
  // 删掉前面的那格，后面的自然往前顶（所以「把遮罩放到第 2 路」就是删掉深度）。
  // 人物替换固定三格：1 原片 → 2 遮罩 → 3 附加参考（可空着不填）。
  // 绿色的叠加预览只给人看，永远不喂给 H3；每一格都能单独忽略或删除。
  const assets = mk("div", "jp2-assets");
  const replaceMode = modeOf(node) === "人物替换";

  const refs = [];
  if (clip.depthVideo) {
    refs.push({ key: "depthVideo", human: secondLabel, busyKey: "depthBusy", noteKey: "depthNote" });
  }
  if (clip.maskBlack) {
    refs.push({ key: "maskBlack", human: "遮罩（黑）", busyKey: "maskBusy", noteKey: "maskNote" });
  }

  const vidHead = mk("div", "jp2-sechead");
  // 计数按「已占的参考位」算：原片 1 格 + 后面几格（绿的叠加预览是给人看的，不占位）
  const usedVideos = 1 + refs.length + (replaceMode && clip.extraVideo ? 1 : 0);
  vidHead.append(mk("span", null, "参考视频"),
    mk("span", "jp2-seccount",
      `${usedVideos}/3 路` + (clip.maskGreen ? " + 1 预览" : "")));

  const vids = mk("div", "jp2-vids");
  vids.appendChild(sourceSlot(node, clip));

  refs.forEach((item, index) => {
    // 动作迁移里只有紧挨着原片的那一路会真的进 H3（模板里接的是 ref_video_1），
    // 第 3 格起只是留在面板上备查；人物替换的遮罩走遮罩节点、不是参考视频，不挂忽略开关
    vids.appendChild(videoSlot(node, clip, item.key, String(index + 2), "video/*", {
      generate: true,
      refIndex: index === 0 && !replaceMode ? 1 : -1,
      human: item.human,
      busyKey: item.busyKey,
      noteKey: item.noteKey,
    }));
  });

  if (clip.maskGreen) {
    vids.appendChild(videoSlot(node, clip, "maskGreen",
      replaceMode ? "绿" : String(refs.length + 2), "video/*", {
        generate: true,
        refIndex: -1,
        previewOnly: true,
        human: "遮罩（绿）",
        busyKey: "maskBusy",
        noteKey: "maskNote",
      }));
  }

  // 遮罩还没有就留一个空框，让人导入或生成（深度有了就补第 3 格，两样都没有就是第 2 格）。
  // 只按「缺哪格补哪格」判断，不能按 refs.length：只有遮罩、没有深度时 refs.length 也是 1，
  // 会拿已经填好的 maskBlack 再渲染一格，同一个文件在面板上显示成两格。
  // 遮罩已经在、只是深度被删掉时故意不补框：深度是用户删的，硬塞回去反而乱序。
  if (!clip.maskBlack) {
    // 人物替换模式：第 2 路走遮罩，空槽按 maskBlack 登记（busyKey/noteKey 也跟_mask），
    // 这样 startMaskGenerate/pollMaskJob 写的 maskBusy/maskNote 能显示在这一格上。
    // 动作迁移模式维持原样：没深度时第 2 格是 depthVideo，有深度时补 maskBlack 第 3 格。
    const nextKey = replaceMode ? "maskBlack" : (clip.depthVideo ? "maskBlack" : "depthVideo");
    vids.appendChild(videoSlot(node, clip, nextKey, String(refs.length + 2), "video/*", {
      generate: true,
      refIndex: replaceMode ? -1 : (clip.depthVideo ? -1 : 1),
      human: replaceMode ? secondLabel : (nextKey === "depthVideo" ? secondLabel : "遮罩（黑）"),
      busyKey: nextKey === "depthVideo" ? "depthBusy" : "maskBusy",
      noteKey: nextKey === "depthVideo" ? "depthNote" : "maskNote",
    }));
  }

  // 人物替换第 3 格：附加参考视频（空着是「+」导入框，填了运行时接 H3 的 ref_video_1）
  if (replaceMode) {
    vids.appendChild(videoSlot(node, clip, "extraVideo", "3", "video/*", {
      generate: false,
      refIndex: -1,
      ignoreKey: "extraIgnore",
      human: "附加参考",
    }));
  }

  const imgHead = mk("div", "jp2-sechead");
  imgHead.append(mk("span", null, "参考图"),
    mk("span", "jp2-seccount", `${clip.refImages.length}/${MAX_REFS}`));

  assets.append(vidHead, vids, imgHead, refStrip(node, clip));
  box.appendChild(assets);

  // 分段时间轴放在提示词上方：点段选提示词，双击预览该段原片
  if (clip.segmented) box.appendChild(segmentTimeline(node, clip));

  const label1 = mk("div", "jp2-label");
  label1.appendChild(mk("span", null, clip.segmented
    ? `第 ${clip.segActive} 段 · 一采提示词` : "一采提示词"));
  label1.appendChild(mk("span", "jp2-req", "必填"));

  const prompt = mk("textarea", "jp2-prompt");
  prompt.placeholder = "这一段要替换成什么：人物、动作、镜头、光线";
  prompt.value = activePrompt(clip);
  prompt.addEventListener("input", () => {
    setActivePrompt(clip, prompt.value);
    // 提示词是这一版最要紧要留下的东西：停手 800ms 就写进项目 project.json
    saveProject(node, clip);
  });
  label1.appendChild(zoomButton("一采提示词", prompt, prompt.placeholder,
    () => activePrompt(clip), (text) => { setActivePrompt(clip, text); }));
  // 保存 / 历史：保存是手动存一版；恢复是直接赋值，不触发 textarea 的 input，要显式存盘
  label1.appendChild(saveHistoryButton(node, clip, prompt, clip.segmented ? clip.segActive : undefined));
  label1.appendChild(historyButton(node, clip, prompt, (text) => {
    setActivePrompt(clip, text);
    saveProject(node, clip);
  }));
  // 分段按钮：未分段时点它生成 N 段提示词；已分段时时间轴上已有「取消分段」
  if (!clip.segmented) label1.appendChild(segmentButton(node, clip));

  box.append(label1, prompt);
  return box;
}

// ---------- 结果：跑完直接把成片摊在导演台上 ----------

function videoRef(item) {
  return { name: item.filename, subfolder: item.subfolder || "", type: item.type || "output", mtime: item.mtime };
}

// ---------- 实时预览：采样过程中的画面直接落到「一采」第一格 ----------

let previewHooked = false;
//: 已经挂上面板的节点。不依赖 graph 内部字段（不同版本叫法不一样）
const liveNodes = new Set();

/**
 * 运行状态跨「切换工作流」存活（2026-12-10）。
 *
 * ComfyUI 切走再切回来，会把节点实例整个换掉，挂在 node._jp2 上的 running /
 * status / 实时预览 / 定时器全丢，面板显示「未运行」；而正在跑的循环握着旧节点，
 * 消息写进已脱离文档的旧 DOM，界面上看不见。
 *
 * 这里按节点 id 存一份运行态，buildUI 时**复用同一对象**、只把 DOM 引用换成新的：
 *   - 运行数据（running / promptId / liveStage / 预览缓冲 / 计时器…）原样保留；
 *   - 旧循环里的 setStatus / paintNow 读 node._jp2.status —— 那已经是新面板的元素，
 *     所以消息会自然落到切回来的新面板上，不用改几十处调用点。
 * 同一 id 的旧节点在重建时从 liveNodes 摘掉，避免事件重复推给新旧两份。
 */
const runStates = new Map();   // node.id -> 运行态对象（含 DOM 引用，每次 buildUI 覆盖）

function runtimeOf(node) {
  const key = "n:" + String(node?.id ?? "anon");
  let st = runStates.get(key);
  if (!st) runStates.set(key, st = {});
  return st;
}

function runtimeKey(node) {
  return "n:" + String(node?.id ?? "anon");
}

/** 节点还在不在当前画布上（切走工作流后旧图被换掉/清空，就不在了）。 */
function nodeAlive(node) {
  const own = node?.graph;
  if (!own || !Array.isArray(own._nodes) || !own._nodes.includes(node)) return false;
  const shown = app?.graph;
  if (!shown) return true;
  const root = own.rootGraph || own;
  return root === shown || (Array.isArray(shown._nodes) && shown._nodes.includes(node));
}

/**
 * 节点被移除（切工作流 / 删节点）时释放它占着的东西。
 *
 * 以前只有建、没有拆：liveNodes / runStates 一直攥着旧节点和它的整棵 DOM，
 * liveTimer 还在 42ms 一次给 <img> 换预览帧，每张卡片的 <video> 解码器也一直开着。
 * 切一次工作流就多一份 —— 浏览器内存和 GPU 纹理（video / img 的显存）越积越多。
 *
 * 只释放重资源，不清 ui 里的 DOM 引用：运行中的循环（watchRun / renderBoard）
 * 收尾时还会碰这些字段，等节点自然 GC 或同 id 重建覆盖即可。
 */
function cleanupNode(node) {
  if (!node) return;
  liveNodes.delete(node);
  const ui = node._jp2;
  if (!ui) return;

  stopLiveCycle(node);
  if (ui.tickTimer) { clearInterval(ui.tickTimer); ui.tickTimer = null; }

  // 预览帧是 blob URL：不 revoke 就一直占着内存
  for (const buf of Object.values(ui.liveBuf || {})) {
    for (const url of buf || []) {
      try { URL.revokeObjectURL(url); } catch (error) { /* 已释放过就算了 */ }
    }
  }
  ui.liveBuf = {};
  if (ui.live) {
    for (const item of Object.values(ui.live)) {
      if (item?.url) {
        try { URL.revokeObjectURL(item.url); } catch (error) { /* 已释放过就算了 */ }
      }
    }
    ui.live = {};
  }
  for (const img of Object.values(ui.liveImgs || {})) {
    try { img?.removeAttribute?.("src"); } catch (error) { /* 已脱离文档就算了 */ }
  }

  // <video> 先 pause 再清 src，浏览器才会释放解码器和 GPU 纹理
  const dropVideos = (scope) => {
    for (const video of scope?.querySelectorAll?.("video") || []) {
      try { video.pause(); } catch (error) { /* 没在播就算了 */ }
      video.removeAttribute("src");
      try { video.load(); } catch (error) { /* 已卸载就算了 */ }
    }
  };
  dropVideos(ui.root);
  // 预览/对比浮层挂在 body 上，不跟着节点走：关掉它，连带把 Esc 监听也摘掉
  if (document.querySelector(".jp2-viewer")) closePreview();

  // 没在跑就整份丢掉；正在跑的留到切回来复用（watchRun 结束时见 setRunning）
  if (!ui.running) runStates.delete(runtimeKey(node));
}

/** 扫一遍 liveNodes，把已经不在画布上的旧节点清掉（onRemoved 没触发时的兜底）。 */
function pruneLiveNodes() {
  for (const old of [...liveNodes]) {
    if (!nodeAlive(old)) cleanupNode(old);
  }
}

function installPreviewBridge() {
  if (previewHooked) return;
  previewHooked = true;
  // ComfyUI 采样时会把 latent 预览图以二进制消息推下来，事件名随版本略有差异，都接上
  //   b_preview                    → detail 直接是 Blob
  //   b_preview_with_metadata      → detail 是 { blob, nodeId, displayNodeId, ... }
  const onPreview = (event) => {
    const detail = event?.detail;
    const blob = detail?.blob instanceof Blob ? detail.blob : detail;
    if (!blob || typeof blob !== "object" || !blob.size) return;
    // 预览自带的元数据里有「这条预览是哪个节点推的」= 采样器，用它可以精确对步号
    const meta = (detail && typeof detail === "object" && detail.blob) ? detail : null;
    const samplerId = meta ? (meta.node_id ?? meta.real_node_id) : null;
    for (const node of liveNodes) {
      if (!node?._jp2?.running) continue;
      // 只认采样器推的预览：预览也可能是别的节点推的（裁帧、拼图、预览节点），
      // 拿它的 id 当采样器，就会把「帧数进度 73/73」当成采样步号，一直不动。
      if (samplerId != null && isSamplerNode(samplerId)) {
        node._jp2.liveSamplerId = String(samplerId);
      }
      pushLive(node, blob);
    }
  };
  if (typeof api.addEventListener !== "function") return;
  for (const name of ["b_preview", "b_preview_with_metadata", "preview"]) {
    api.addEventListener(name, onPreview);
  }

  // 后端在推图之前先声明这一批：整段几帧、第几步。角标和换版都认它 ——
  // 不去数「收到了几张图」，那会把上一步/上一段的帧混进来（曾显示成 48 帧那种假数）。
  api.addEventListener("jp2_batch", (event) => {
    const info = event?.detail;
    if (!info || typeof info !== "object") return;
    for (const node of liveNodes) {
      const ui = node?._jp2;
      if (!ui?.running) continue;
      if (info.prompt_id && ui.promptId && String(info.prompt_id) !== String(ui.promptId)) continue;
      applyBatch(node, info);
    }
  });

  // 采样步：同一个采样步里后端会连着推「整段的那一串帧」，换步就是换一版画面。
  api.addEventListener("progress_state", (event) => {
    const detail = event?.detail;
    const nodes = detail?.nodes;
    if (!nodes || typeof nodes !== "object") return;
    for (const node of liveNodes) {
      const ui = node?._jp2;
      if (!ui?.running) continue;
      if (ui.promptId && detail.prompt_id && String(detail.prompt_id) !== String(ui.promptId)) continue;
      // 已经有后端声明就不看这条：progress_state 里混着「输入-原片」那个 VHS_LoadVideo
      // 的读帧进度（上限 = 单次替换长度，73），拿来当采样步就会一直显示「第 73/73 步」。
      if (ui.liveBatchSeen) continue;
      const best = pickStepNode(nodes, ui);
      if (!best) {
        // 现在跑的不是采样器（读素材 / 裁帧 / 解码 / 存片）：把上一次的步号清掉，
        // 免得采样结束以后一直挂着「第 5/5 步」不动，看着像卡死。
        if (!isSamplerNode(ui.currentNode)) {
          ui.liveProgress = null;
          refreshLiveBadges(node);
          paintNow(node);
        }
        continue;
      }
      ui.liveProgress = { value: Number(best.value) || 0, max: Number(best.max) || 0 };
      refreshLiveBadges(node);
      paintNow(node);            // 状态栏大字跟着「第 x/y 步」走
    }
  });

  // 分段进度：模板的 For循环-结束 每转一圈就执行一次，数它就知道跑到第几段了
  api.addEventListener("executing", (event) => {
    const detail = event?.detail;
    if (!detail) return;
    // 节点表的 key 是模板里的完整 id（含子图内部节点如 851:850）；
    // display_node 是子图父节点（851），拿它查表永远查不到，优先认 node。
    const ids = typeof detail === "object"
      ? [detail.node, detail.display_node] : [detail];
    const id = ids.find((v) => v != null && NODE_INFO?.[String(v)])
      ?? ids.find((v) => v != null);
    const promptId = typeof detail === "object" ? detail.prompt_id : null;
    if (!id) return;
    for (const node of liveNodes) {
      const ui = node?._jp2;
      if (!ui?.running) continue;
      if (ui.promptId && promptId && String(promptId) !== String(ui.promptId)) continue;
      ui.currentNode = String(id);   // 记下正在跑哪个节点，进度匹配时优先用它
      ui.activeNode = String(id);    // 状态栏大字：这个节点对应「读取素材 / 采样画面…」
      // 段号不在这里数：模板的「For循环-结束」(#934) 一次循环里会被服务端展开执行好几遍，
      // 数它会把「第 4 段」写成「第 11 段」。段数一律以磁盘上真正落下来的成片为准（见 watchRun）。
      paintNow(node);
    }
  });
}

/**
 * 每个采样步后端会推来「整段的那一串帧」（TAEHV int8 小 VAE 解出来的，
 * 帧数和原片逐帧一致）。同一步里的帧凑成一版完整画面，按 24fps 循环播放；
 * 换到下一步就整版替换成新的那一版 —— 所以看到的一直是「整段的动」，不是几张残片。
 */
const LIVE_FPS_MS = 42;   // 24fps（1000/24 ≈ 42）：预览帧是逐帧画面，24fps 与原片同速
//: 一版画面最多留多少帧（单段最长按 300 帧留够，不会截断）
const LIVE_BUF_MAX = 300;

/** 当前这一版画面对应的采样步；步数变了就把上一版丢掉。 */
function burstKey(ui) {
  const step = ui?.liveProgress;
  return step ? `${step.value}/${step.max}` : "";
}

/**
 * 从 progress_state 里挑出「采样器」那一条。
 *
 * 只认采样器（SamplerCustomAdvanced / KSampler…）报的进度：
 * 「输入-原片」那个 VHS_LoadVideo 也在报进度，上限是它读的帧数（单次替换长度，73），
 * 以前按「上限最小的那个」去猜，猜中它就一直显示「采样画面 第 73/73 步」不动。
 * 优先级：预览元数据指名的节点 → 当前正在执行的节点 → 上限最小的采样器；
 * 一个采样器都对不上就不给步号（宁可只写「采样画面」，也不写错的数）。
 */
function pickStepNode(nodes, ui) {
  for (const id of [ui?.liveSamplerId, ui?.currentNode]) {
    if (!id) continue;
    if (!isSamplerNode(id)) continue;      // 不是采样器报的进度，不当步号
    const state = nodes[id] || nodes[String(id)];
    if (state && Number(state.max) > 1) return state;
  }
  // 谁在采样还不知道时，也只在上限像采样步数的那几个节点里挑；
  // 载入视频 / 裁帧 / 拼图报的是帧数（73 这种），挑中就会一直显示「第 73/73 步」。
  let best = null;
  for (const key of Object.keys(nodes)) {
    const max = Number(nodes[key]?.max) || 0;
    if (max <= 1 || max > SAMPLER_MAX_STEPS) continue;
    if (!isSamplerNode(key)) continue;
    if (!best || max < Number(best.max)) best = nodes[key];
  }
  return best;
}

/** 丢掉上一版画面。正在显示的那张延后释放，避免新帧到齐前画面闪黑。 */
function dropBurst(node, stageKey) {
  const ui = node._jp2;
  if (!ui) return;
  const old = ui.liveBuf?.[stageKey] || [];
  ui.liveBuf = ui.liveBuf || {};
  ui.liveBuf[stageKey] = [];
  ui.liveFrames = ui.liveFrames || {};
  ui.liveFrames[stageKey] = 0;
  ui.liveCursor = ui.liveCursor || {};
  ui.liveCursor[stageKey] = 0;
  const showing = ui.live?.[stageKey]?.url || null;
  for (const url of old) {
    if (url === showing) {
      const timer = setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch (error) { /* 已释放过就算了 */ }
      }, 1500);
      timer?.unref?.();
      continue;
    }
    try { URL.revokeObjectURL(url); } catch (error) { /* 已释放过就算了 */ }
  }
}

/**
 * 后端声明了一批画面：整段 N 帧、第 k/total 步。
 * 一批 = 一个换版边界（seq 自增），所以上一段、上一步的帧绝不会混进来，
 * 角标上的帧数也直接取声明值，不靠数收到了几张图。
 */
function applyBatch(node, info) {
  const ui = node._jp2;
  if (!ui) return;
  const stage = ui.liveStage || "first";
  const seq = Number(info.seq) || 0;
  ui.liveSeq = ui.liveSeq || {};
  if (seq && ui.liveSeq[stage] === seq) return;
  ui.liveSeq[stage] = seq;
  ui.liveBatchSeen = true;
  ui.liveDeclared = ui.liveDeclared || {};
  ui.liveDeclared[stage] = Math.max(0, Number(info.frames) || 0);
  ui.liveStepBy = ui.liveStepBy || {};
  if (Number(info.total) > 0) {
    const step = { value: Number(info.step) || 0, max: Number(info.total) || 0 };
    ui.liveStepBy[stage] = step;
    ui.liveProgress = step;   // 状态栏的大字也按这个走（有声明时 progress_state 就不看了）
  }
  if (info.mode === "rgb") ui.liveDegraded = true;
  // 记下这一版的模式：tiny（旧 2D 小 VAE，几十张、每张代表数帧）按约 6fps 播，
  // cpu/gpu（TAEHV 逐帧 24fps）按 24fps 播
  ui.liveModeBy = ui.liveModeBy || {};
  ui.liveModeBy[stage] = String(info.mode || "");
  dropBurst(node, stage);
  refreshLiveBadges(node);
  paintNow(node);
  refreshStepPreviewTile(node);
}

function pushLive(node, blob) {
  const ui = node._jp2;
  if (!ui) return;
  const stage = ui.liveStage || "first";
  const key = burstKey(ui);
  ui.burstKey = ui.burstKey || {};
  if (ui.burstKey[stage] !== key) {
    ui.burstKey[stage] = key;
    dropBurst(node, stage);
  }

  let url;
  try {
    url = URL.createObjectURL(blob);
  } catch (error) {
    return;
  }
  ui.liveBuf = ui.liveBuf || {};
  const buf = ui.liveBuf[stage] = ui.liveBuf[stage] || [];
  buf.push(url);
  while (buf.length > LIVE_BUF_MAX) {
    const old = buf.shift();
    try { URL.revokeObjectURL(old); } catch (error) { /* 已释放过就算了 */ }
  }
  ui.live = ui.live || {};
  ui.live[stage] = { url, at: Date.now() };
  ui.liveFrames = ui.liveFrames || {};
  ui.liveFrames[stage] = buf.length;
  if (buf.length === 1) console.log("[H3俭朴2] 收到新版预览的第一帧（按 24fps 循环播放整段）");

  // 只点亮面板，画面交给 24fps 定时器从缓冲按顺序取帧。
  // 以前这里每帧都 img.src = url：后端一个采样步内瞬间推完整批帧，src 被连续覆盖，
  // 浏览器只渲染最后几帧，还把定时器刚设好的 src 冲掉 —— 看着就是「只有末尾几帧 / 加速」。
  // 现在推帧只入缓冲，播放节奏全由定时器掌握。
  const img = ui.liveImgs?.[stage];
  if (img) {
    const holder = img.parentElement || img.parentNode;
    if (holder) holder.dataset.on = "1";
  }
  refreshLiveBadges(node);
  startLiveCycle(node, stage);
}

/**
 * 采样步号的显示值。
 *
 * 口径统一成「已经跑完几步」：还没跑完第一步就是 0/N，不是 1/N —— 采样刚开始时
 * 画面还是空的，写 1/N 等于谎报进度。后端 `jp2_batch` 里 0 就是「这一遍采样刚起来」，
 * progress_state 的 value 本来也是已跑完的步数，两边都是 0 起，不再硬夹到 1。
 */
function stepShown(step) {
  const max = Math.max(0, Math.round(Number(step?.max) || 0));
  if (!max) return null;
  const raw = Math.round(Number(step?.value) || 0);
  return { value: Math.min(Math.max(0, raw), max), max };
}

/**
 * 角标文案：只留「实时/上段」和「采样第几步」。
 *
 * 左下角那条「第 N 段 · 整段 M 张 · 第 k/步」已经去掉 —— 帧数（张数）是 latent 格子数，
 * 对使用者没有判断价值，段号和步号在别处也能看到，留着只会让人以为视频只有十几帧。
 * 声明值照旧记在 ui.liveDeclared 里，只是不再显示。
 */
function refreshLiveBadges(node) {
  const ui = node?._jp2;
  if (!ui) return;
  for (const [stageKey, stepEl] of Object.entries(ui.liveSteps || {})) {
    const step = stepShown(ui.liveStepBy?.[stageKey] || ui.liveProgress);
    stepEl.textContent = step ? `采样 ${step.value}/${step.max}` : "";
  }
  for (const [stageKey, badge] of Object.entries(ui.liveBadges || {})) {
    badge.textContent = ui.running && ui.liveStage === stageKey ? "实时" : "上段";
  }
}

/** 24fps 循环播放当前这一版画面（逐帧画面，与原片同速）；停跑后停在最后一帧，不清空。 */
function startLiveCycle(node, stageKey) {
  const ui = node._jp2;
  if (!ui || ui.liveTimer) return;
  ui.liveCursor = ui.liveCursor || {};
  ui.liveCursor[stageKey] = ui.liveCursor[stageKey] || 0;
  ui.liveTimer = setInterval(() => {
    const stage = ui.liveStage || "first";
    const buf = ui.liveBuf?.[stage] || [];
    const img = ui.liveImgs?.[stage];
    if (!img || buf.length < 2) return;
    // 旧 TinyVAE 一帧代表原片数帧（约 3 帧），按 24fps 播会快 3 倍多：每 4 个 tick 才进一帧（约 6fps）
    if (ui.liveModeBy?.[stage] === "tiny") {
      ui.liveTick = ui.liveTick || {};
      const tick = ui.liveTick[stage] || 0;
      ui.liveTick[stage] = tick + 1;
      if (tick % 4 !== 0) return;
    }
    let cursor = ui.liveCursor[stage] || 0;
    cursor = cursor % buf.length;
    img.src = buf[cursor];
    ui.liveCursor[stage] = cursor + 1;
  }, LIVE_FPS_MS);
  // 浏览器里是数字没有 unref；node 里跑离线测试时别让这个定时器把进程吊住
  ui.liveTimer?.unref?.();
}

function stopLiveCycle(node) {
  const ui = node._jp2;
  if (!ui?.liveTimer) return;
  clearInterval(ui.liveTimer);
  ui.liveTimer = null;
}

/** 大预览位：整段画面按原始比例完整显示，比例不合的地方由黑底填满。 */
function livePanel(node, stageKey) {
  const stage = STAGES[stageKey] || STAGES.first;
  const panel = mk("div", "jp2-livepanel");
  panel.title = `${stage.label}采样过程中的实时预览（整段解码，按比例完整显示）`;
  const img = mk("img");
  img.alt = "实时预览";
  panel.appendChild(img);
  const ui = node._jp2;
  const live = ui?.live?.[stage.key];
  // 只有「正在跑的这个阶段」才亮「实时」角标，跑完就降级成「上段」
  const badge = mk("span", "jp2-livebadge", ui?.running && ui?.liveStage === stage.key ? "实时" : "上段");
  panel.appendChild(badge);
  const step = mk("span", "jp2-livestep", "");
  panel.appendChild(step);
  const cap = mk("span", "jp2-livecap", "等待采样预览…");
  panel.appendChild(cap);
  if (live?.url) {
    img.src = live.url;
    panel.dataset.on = "1";
  }
  if (ui) {
    ui.liveImgs = ui.liveImgs || {};
    ui.liveImgs[stage.key] = img;
    ui.liveBadges = ui.liveBadges || {};
    ui.liveBadges[stage.key] = badge;
    ui.liveSteps = ui.liveSteps || {};
    ui.liveSteps[stage.key] = step;
    ui.liveCaps = ui.liveCaps || {};
    ui.liveCaps[stage.key] = cap;
    ui.livePanels = ui.livePanels || {};
    ui.livePanels[stage.key] = panel;
    refreshLiveBadges(node);
  }
  return panel;
}


/** 开跑前把上一轮的预览帧清掉，这样「0 帧」就是真的没收到，不会拿旧画面骗人。 */
function clearLive(node, stageKey) {
  const ui = node._jp2;
  if (!ui) return;
  stopLiveCycle(node);
  const buffered = ui.liveBuf?.[stageKey] || [];
  for (const url of buffered) {
    try { URL.revokeObjectURL(url); } catch (error) { /* 已释放过就算了 */ }
  }
  if (ui.liveBuf) ui.liveBuf[stageKey] = [];
  const old = ui.live?.[stageKey];
  if (old?.url) {
    try { URL.revokeObjectURL(old.url); } catch (error) { /* 已释放过就算了 */ }
    delete ui.live[stageKey];
  }
  const img = ui.liveImgs?.[stageKey];
  if (img) {
    img.removeAttribute("src");
    const holder = img.parentElement || img.parentNode;
    if (holder) holder.removeAttribute("data-on");
  }
  const cap = ui.liveCaps?.[stageKey];
  if (cap) cap.textContent = "等待采样预览…";
  // 步号 / 这一版的标记都清掉，下一次采样第一帧就是新的一版
  ui.liveProgress = null;
  ui.liveFrames = ui.liveFrames || {};
  ui.liveFrames[stageKey] = 0;
  // 后端声明的批次也一起清：否则上一段的「整段 56 帧」会留在角标上
  ui.liveBatchSeen = false;
  ui.liveDegraded = false;
  if (ui.liveDeclared) delete ui.liveDeclared[stageKey];
  if (ui.liveSeq) delete ui.liveSeq[stageKey];
  if (ui.liveStepBy) delete ui.liveStepBy[stageKey];
  if (ui.liveModeBy) delete ui.liveModeBy[stageKey];
  if (ui.liveTick) delete ui.liveTick[stageKey];
  if (ui.burstKey) delete ui.burstKey[stageKey];
  if (ui.liveCursor) ui.liveCursor[stageKey] = 0;
  // 角标上的「采样 4/4」也得跟着清，不然新的一段刚开始还挂着上一段的步号
  refreshLiveBadges(node);
}

/**
 * 合并记录还算不算「当前这条轨道的合并片」。
 *
 * 合并片是那一刻那几张卡拼出来的；之后再跑新段、删掉旧卡片，轨道已经不是原来那几条了。
 * 这时还挂着旧合并片，看起来就像「没点合并却自己冒出来一条」。所以对不上就不显示
 * （文件仍在 output 里，重新点合并会覆盖这条记录）。
 */
function mergeStillMatches(merged, list) {
  if (!merged) return false;
  const names = Array.isArray(merged.sources) ? merged.sources : null;
  if (names && names.length) {
    return names.every((name) => list.some((ref) => ref.name === name));
  }
  // 老记录没存名单，只能按段数比
  return Number(merged.count) === list.length;
}

/** 成片卡片「保存」：输入文件名，复制到 <项目>/<本段>/保存文件/，原成片不动。 */
async function saveResult(node, clip, ref) {
  const state = ensureState(node);
  const project = String(state.project?.name || "");
  const dir = String(clip?.dir || "");
  if (!project || !dir) {
    toast("当前项目或原片目录未确定，无法另存", "bad");
    return;
  }
  const filename = await askSaveName(ref, project, dir);
  if (!filename) return;
  try {
    const data = await postJSON("/h3jianpu2/save-result", withScope(node, clip, {
      name: ref.name,
      subfolder: ref.subfolder || "",
      type: ref.type || "output",
      filename,
    }));
    if (!data?.ok) { toast(`保存失败：${data?.error || "未知错误"}`, "bad"); return; }
    toast(`已保存到 保存文件/${data.name}`, "ok");
  } catch (error) {
    toast(`保存失败：${error?.message || error}`, "bad");
  }
}

function resultBlock(node, clip) {
  const state = ensureState(node);
  const index = state.clips.indexOf(clip);

  // 常驻：即便还没跑过，也把大预览和两条成片轨道摆出来，避免"跑完才冒出来"的跳动
  const box = mk("div", "jp2-res");
  const head = mk("div", "jp2-reshead");
  head.appendChild(mk("span", null, "生成结果"));
  const headTools = mk("div", "jp2-reshead-tools");
  // 「对比」方向摆在一采上面：点卡片上的对比就在这一排选左右/上下，不用回参数行找
  headTools.appendChild(compareDirPicker(node, true));
  // 手动重扫磁盘：磁盘上换了片/落盘时间晚于任务结束那次点名时，靠它把轨道的
  // 落盘时间（/view 的 URL 版本号）刷新到最新，缩略图和对比才不会吃旧缓存。
  const rescan = mk("button", "jp2-resclear", "⟳ 刷新成片");
  rescan.type = "button";
  rescan.title = "重新扫一遍磁盘，用最新落盘时间刷新成片轨道（缩略图/对比显示旧片时用）";
  rescan.addEventListener("click", async () => {
    const old = rescan.textContent;
    rescan.disabled = true;
    rescan.textContent = "扫描中…";
    try {
      const changed = await hydrateResults(node, { force: true });
      rescan.textContent = changed ? `已刷新 ${changed}` : "无变化";
    } catch (error) {
      console.warn("[H3俭朴2] 刷新成片失败:", error);
      rescan.textContent = "失败";
    } finally {
      setTimeout(() => { rescan.textContent = old; rescan.disabled = false; }, 1500);
    }
  });
  headTools.appendChild(rescan);
  const clear = mk("button", "jp2-resclear", "清空");
  clear.type = "button";
  clear.title = "删掉这一段的一采 / 二采成片、合并片和缓存（接力 latent + 条件缓存），再清记录（删前会问一句）";
  clear.addEventListener("click", () => clearClipFiles(node, clip, index));
  headTools.appendChild(clear);
  head.appendChild(headTools);
  box.appendChild(head);

  // 大预览占据原来一采 + 二采两格的位置：整段画面按比例完整显示，两侧留黑。
  // 只有一采需要（二采是精修，直接看成片轨道就够）。
  box.appendChild(livePanel(node, "first"));

  // 一采 / 二采各自一条轨道，横向滚动，互不挤占
  for (const stage of Object.values(STAGES)) {
    const list = clip.results?.[stage.key] || [];

    const row = mk("div", "jp2-outrow");
    const tag = mk("div", "jp2-outtag");
    tag.appendChild(mk("span", null, stage.label));
    tag.appendChild(mk("span", "jp2-outcount", list.length ? `${list.length} 个` : "未生成"));
    row.appendChild(tag);

    const strip = mk("div", "jp2-outstrip");
    // 一采轨道里的「步预览」卡片：指向 cache/步预览/latest.mp4，
    // 不进 clip.results、不占 clip_ 段号，也不参与重采/保存/删除/合并。
    // 磁盘上真有 latest.mp4 才显示成一张卡片；没有就什么都不显示（免得给一张能点的空卡）。
    const previewRef = stage.key === "first" && ensureState(node).advanced?.stepPreview !== false
      ? latestPreviewRefOf(node, clip) : null;
    if (previewRef) {
      const ui = node._jp2 || (node._jp2 = {});
      ui.stepPreviewRef = previewRef;
      const st = stepPreviewState(node, `${previewRef.subfolder}/${previewRef.name}`);
      if (st.exists) {
        const tile = mk("div", "jp2-resitem jp2-steppreview");
        tile.dataset.role = "step-preview";
        tile.title = "cache/步预览/latest.mp4（最近一次采样落盘的整段预览，每步覆盖；点开对比可选原片第几段）";
        const thumb = mk("div", "jp2-prevthumb");
        tile.appendChild(thumb);
        const label = mk("span", null, "步预览");
        tile.appendChild(label);
        const acts = mk("div", "jp2-resacts");
        const cmp = mk("button", "jp2-mini", "对比");
        cmp.type = "button";
        cmp.title = "和原片指定段并排对比（第 2 段起跳过开头接续帧，按成片起点对齐）";
        cmp.addEventListener("click", (event) => {
          event.stopPropagation();
          openPreviewCompare(node, clip, previewRef);
        });
        acts.appendChild(cmp);
        tile.appendChild(acts);
        tile.addEventListener("click", () => openPreview(previewRef, "video", "步预览"));
        strip.appendChild(tile);
        ui.stepPreviewThumb = thumb;
        ui.stepPreviewLabel = label;
        ui.stepPreviewDrawn = null;
        refreshStepPreviewLabel(node);
        refreshStepPreviewThumb(node, st);
      } else {
        ui.stepPreviewThumb = null;
        ui.stepPreviewLabel = null;
      }
      // 首次渲染 / 换片后问一次磁盘（近期问过就不重复问）；文件在就重画出卡片
      syncStepPreview(node, clip, previewRef, false);
    } else if (stage.key === "first") {
      // 还没分配原片目录（没有可指向的 latest.mp4）：清掉上一张原片留下的引用
      const ui = node._jp2 || (node._jp2 = {});
      ui.stepPreviewRef = null;
      ui.stepPreviewThumb = null;
      ui.stepPreviewLabel = null;
    }
    if (!list.length) {
      strip.appendChild(mk("div", "jp2-outempty", `跑完${stage.label}后会出现在这里`));
    }
    list.forEach((ref) => {
      const seg = Number(ref.segment) || 1;
      const item = mk("div", "jp2-resitem");
      item.dataset.seg = String(seg);
      item.dataset.stage = stage.key;
      // 重采中红圈 / 重采完成绿圈：眼睛能直接跟上「换的是这一张」
      const regen = node._jp2?.regen;
      if (regen && regen.stage === stage.key && Number(regen.segment) === seg) {
        item.classList.add("jp2-regen");
      }
      const done = node._jp2?.regenDone;
      if (done && done.stage === stage.key && Number(done.segment) === seg) {
        item.classList.add("jp2-regen-done");
      }
      item.title = `${ref.name}（点击播放）`;
      item.appendChild(firstFrame(ref));
      // 段号放最前面，文件名被省略号截掉也不影响认段
      const tail = ref.name.replace(/\.[^.]+$/, "").slice(-20);
      item.appendChild(mk("span", null, `${seg}. ${tail}`));

      // 右上角四个小按钮：重采 / 对比 / 另存 / 删掉这一张
      const acts = mk("div", "jp2-resacts");
      const redo = mk("button", "jp2-mini", "重采");
      redo.type = "button";
      redo.title = `只重跑${stage.label}第 ${seg} 段（重抽），跑完替换这一张`;
      redo.addEventListener("click", (event) => {
        event.stopPropagation();
        runStage(node, stage.key, { clip, index, scope: "one", segment: seg, replace: ref });
      });
      const cmp = mk("button", "jp2-mini", "对比");
      cmp.type = "button";
      cmp.title = `把原片第 ${seg} 段和这张放在一起看（方向看上面的「对比」参数）`;
      cmp.addEventListener("click", (event) => {
        event.stopPropagation();
        openCompare(node, clip, stage, ref);
      });
      const save = mk("button", "jp2-mini", "保存");
      save.type = "button";
      save.title = `另存这一张到 保存文件/（输入文件名，不覆盖原片）`;
      save.addEventListener("click", (event) => {
        event.stopPropagation();
        saveResult(node, clip, ref);
      });
      const del = mk("button", "jp2-mini jp2-mini-del", "\u00d7");
      del.type = "button";
      del.title = `删除这一张（记录 + output 里的文件）`;
      del.addEventListener("click", (event) => {
        event.stopPropagation();
        // 两下才删：第一下变红问一句，1.8s 内没再点就复原
        if (del.dataset.armed !== "1") {
          del.dataset.armed = "1";
          del.textContent = "删?";
          clearTimeout(del._jp2Timer);
          del._jp2Timer = setTimeout(() => {
            del.dataset.armed = "";
            del.textContent = "\u00d7";
          }, 1800);
          return;
        }
        clearTimeout(del._jp2Timer);
        removeResult(node, clip, stage, ref);
      });
      acts.append(redo, cmp, save, del);
      item.appendChild(acts);

      item.addEventListener("click", () => openPreview(ref, "video", ref.name));
      strip.appendChild(item);
    });

    // 轨道末尾：把这几个片段按段号接成一条完整视频；合并过的就多一张「合并片」卡片，点开回看
    if (list.length) {
      const mergedRef = clip.merged?.[stage.key];
      const merged = mergeStillMatches(mergedRef, list) ? mergedRef : null;
      // 对不上就顺手清掉这份记录：留着的话，以后段数凑巧又相等时它会诈尸成一条旧片
      if (mergedRef && !merged) delete clip.merged[stage.key];
      if (merged) {
        const card = mk("div", "jp2-resitem jp2-resmerged");
        card.dataset.stage = stage.key;
        card.dataset.role = "merged";
        card.title = `${merged.name}（${merged.count} 段合并，点击播放）`;
        card.appendChild(firstFrame(merged));
        card.appendChild(mk("span", null, `合并 ${merged.count} 段`));
        // 右上角小按钮：合并片整条和原片并排看 / 删掉合并片。每段在合并片里占的
        // 帧数和在原片里前进的帧数相同（段间只让 5 帧），所以两路是恒定偏移，
        // 对比直接按第 1 段的偏移走，整条时间轴都能对上。
        const macts = mk("div", "jp2-resacts");
        const mcmp = mk("button", "jp2-mini", "对比");
        mcmp.type = "button";
        mcmp.title = `把原片和这条合并片放在一起看（方向看上面的「对比」参数）`;
        mcmp.addEventListener("click", (event) => {
          event.stopPropagation();
          openCompare(node, clip, stage, merged);
        });
        const msave = mk("button", "jp2-mini", "保存");
        msave.type = "button";
        msave.title = "另存这条合并片到 保存文件/（输入文件名，不覆盖原片）";
        msave.addEventListener("click", (event) => {
          event.stopPropagation();
          saveResult(node, clip, merged);
        });
        const mdel = mk("button", "jp2-mini jp2-mini-del", "\u00d7");
        mdel.type = "button";
        mdel.title = "删除合并片（记录 + output 里的文件），分段不动";
        mdel.addEventListener("click", (event) => {
          event.stopPropagation();
          // 两下才删：第一下变红问一句，1.8s 内没再点就复原
          if (mdel.dataset.armed !== "1") {
            mdel.dataset.armed = "1";
            mdel.textContent = "删?";
            clearTimeout(mdel._jp2Timer);
            mdel._jp2Timer = setTimeout(() => {
              mdel.dataset.armed = "";
              mdel.textContent = "\u00d7";
            }, 1800);
            return;
          }
          clearTimeout(mdel._jp2Timer);
          removeMerged(node, clip, stage, merged);
        });
        macts.append(mcmp, msave, mdel);
        card.appendChild(macts);
        card.addEventListener("click", () => openPreview(
          merged, "video", `${stage.label} · 合并 ${merged.count} 段`));
        strip.appendChild(card);
        // 主动对账：文件不在磁盘就撤这条记录，轨道跟着磁盘走（渲染后问一次，
        // 带 Range 只取 1 字节几乎零开销；jp2probe 绕开媒体缓存，保证真问到服务端）。
        // 不用 video 的 error 事件——媒体缓存和请求时序会把它吞掉，靠不住。
        if (Date.now() - Number(merged._probedAt || 0) > 5000) {
          merged._probedAt = Date.now();
          const probeUrl = `${viewUrl(merged)}&jp2probe=${Date.now()}`;
          api.fetchApi(probeUrl, { headers: { Range: "bytes=0-0" } }).then((res) => {
            if (!res || res.status === 206 || res.status === 200) return;   // 文件还在
            if (res.status !== 404) return;                                 // 服务端打喷嚏别误伤
            // 404 对任何指向这个文件名的记录都成立，按名字比对（期间记录被换过也不误删新的）
            if (clip.merged?.[stage.key]?.name !== merged.name) return;
            delete clip.merged[stage.key];
            setStatus(node, `${stage.label}的合并片文件已不在磁盘，卡片记录已清掉`, "ok");
            renderBoard(node);
          }).catch(() => {});                                             // 断线时别动记录
        }
      }
      const merge = mk("button", "jp2-endmerge");
      merge.type = "button";
      merge.title = `把${stage.label}这 ${list.length} 段按段号接成一条完整视频`;
      merge.append(mk("span", "jp2-mergeicon", "\u21c9"),
        mk("span", null, list.length > 1 ? `合并 ${list.length} 段` : "合并"));
      merge.disabled = !!node._jp2?.running;
      merge.addEventListener("click", () => mergeStage(node, clip, stage));
      // 同一格下半：「继续跑」，从下一段接续跑到原片末尾，已有成片和续接缓存都保留
      const cont = mk("button", "jp2-endcont", "\u25b6 继续跑");
      cont.type = "button";
      cont.title = `${stage.label}继续跑：从下一段接续跑到原片末尾（保留已有成片和续接缓存；`
        + `中途点过「清空」会连缓存一起删，那种情况只能从头跑）`;
      cont.disabled = !!node._jp2?.running;
      cont.addEventListener("click", () => { runStage(node, stage.key, { scope: "from" }); });
      const tile = mk("div", "jp2-endtile" + (stage.key === "second" ? " jp2-endtile2" : ""));
      tile.dataset.stage = stage.key;
      tile.dataset.role = "endtile";
      tile.append(merge, cont);
      strip.appendChild(tile);
    }
    row.appendChild(strip);
    box.appendChild(row);
  }
  return box;
}

// ---------- 运行：把当前段提交给已绑定的 API 工作流 ----------
//
// 后端只认 panels 上的素材 + 参数，按 contracts/动作迁移.json 把值写进 API 工作流的
// 对应节点，然后走 /prompt 排队。这里不碰工作流结构，也不在本进程里递归执行。

const RUN_IDLE = "未运行";

function setStatus(node, text, tone = "") {
  const ui = node._jp2;
  // 存一份到共享运行态：切回工作流后新节点拿它恢复状态栏（旧 DOM 已销毁）
  if (ui) { ui.statusText = text; ui.statusTone = tone; }
  const el = ui?.status;
  if (!el) return;
  writeStatus(el, text, tone);
}

/** 把一行状态文案写进状态栏元素；paintNow 的动态大字和 setStatus 的最终结论共用。 */
function writeStatus(el, text, tone) {
  el.textContent = text;
  delete el.dataset.live;      // 正式消息压掉「正在干什么」的大字
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
  el.title = text;
}

/**
 * 切回工作流：把共享运行态里的进度/状态刷到刚重建的面板上（2026-12-10）。
 *
 * buildUI 复用共享对象后，running / segmentsDone / 预览缓冲这些都还在；但 DOM 是新的，
 * 状态栏要重写一次文案，按钮的禁用态、中断按钮、实时角标也要按 running 重新摆。
 * 正在跑的动态大字由 paintNow 负责，它读的就是共享对象，自然续上。
 */
function adoptRunningUI(node) {
  const ui = node?._jp2;
  if (!ui) return;
  const running = !!ui.running;
  for (const button of ui.stageBtns || []) button.disabled = running;
  for (const tile of ui.root?.querySelectorAll(".jp2-endtile button") || []) tile.disabled = running;
  if (ui.stopBtn) ui.stopBtn.style.display = running ? "" : "none";
  refreshLiveBadges(node);
  refreshEngineButtons(node);
  if (ui.status) {
    if (running && ui.activityOn) {
      paintNow(node);                       // 正在跑：接上「运行中 x:xx · 第 N 段」
    } else if (ui.statusText) {
      writeStatus(ui.status, ui.statusText, ui.statusTone);  // 跑完/报错：恢复最后那句结论
    }
  }
  // 预览画面：缓冲里还有帧就接到新 img 上并续播，别让画面停在「等待采样预览」
  const stage = ui.liveStage || "first";
  const live = ui.live?.[stage];
  const img = ui.liveImgs?.[stage];
  const holder = img?.parentElement;
  if (img && live?.url) {
    img.src = live.url;
    if (holder) holder.dataset.on = "1";
  }
  if (running && (ui.liveBuf?.[stage] || []).length > 1) startLiveCycle(node, stage);
  // 切走时 cleanupNode 把计时器停了；切回来还在跑就接上每秒刷新
  if (running && ui.activityOn && !ui.tickTimer) {
    ui.tickTimer = setInterval(() => paintNow(node), 1000);
  }
}

// ---------- 状态栏：现在到底在干什么 ----------
//
// 后端的事件只给节点 id（executing / progress_state），画布上没有这些模板节点，
// 拿不到标题，所以先问一次 /h3jianpu2/nodes 要 id → {class, title}，再把类型翻成
// 人话（读取素材 / 采样画面 / VAE 生成视频…）。这样长跑的时候不用只盯一个「排队中」。

let NODE_INFO = null;
let nodeInfoTask = null;

function loadNodeInfo() {
  if (NODE_INFO) return Promise.resolve(NODE_INFO);
  if (!nodeInfoTask) {
    nodeInfoTask = api.fetchApi("/h3jianpu2/nodes")
      .then((res) => res.json())
      .then((data) => {
        const map = (data && data.nodes) || null;
        // 空表（老后端没有这个路由）不缓存，下次跑还会再问一遍
        if (!map || !Object.keys(map).length) { nodeInfoTask = null; return {}; }
        NODE_INFO = map;
        return map;
      })
      .catch((error) => {
        nodeInfoTask = null;   // 失败就下次再试，状态栏先退化成通用文案
        console.warn("[H3俭朴2] 节点表没拿到（状态栏只显示通用文案）:", error);
        return {};
      });
  }
  return nodeInfoTask;
}

//: 采样器的类名。只有它才有「第几步」这个概念 —— 别的节点报的进度上限是帧数
//: （73 这种），一旦被当成步号就会一直显示「采样画面 第 73/73 步」不动。
const SAMPLER_RX = /SamplerCustomAdvanced|KSamplerAdvanced|^KSampler$/i;
//: 采样步数上限：一采 4~8 步，二采也就几十步；超过这个数的一定不是采样器
const SAMPLER_MAX_STEPS = 64;

//: 顺序有讲究：先认「具体在做什么」，再认笼统的；都认不出就用模板里的中文标题
const PHASE_RULES = [
  [/VAEDecode|VAEEncode/i, "VAE 生成视频"],
  [/SaveVideo|SaveAnimated|VHS_VideoCombine/i, "保存成片"],
  [SAMPLER_RX, "采样画面"],
  [/VHS_LoadVideo|LoadVideo|GetVideoComponents|LoadImage|LoadAudio/i, "读取素材"],
  [/CLIPTextEncode|TextEncode/i, "读取条件"],
  [/MiniMaxH3ReferenceToVideo|MiniMaxH3MotionContext|MinimaxH3LatentUpscaler|MiniMaxH3RefineBlend|MiniMaxH3JoinMatch|MiniMaxH3AV/i, "H3 生成"],
  [/(UNET|CLIP|VAE|Lora)Loader|ModelAttentionBackend|SigmaShift|Scheduler|Guider|SamplerSelect|ManualSigmas/i, "加载模型"],
  [/ComfyMathExpression|INTConstant|PrimitiveFloat|PrimitiveString|PrimitiveBoolean|ifElse/i, "整理参数"],
];

/** 这个节点是不是采样器（节点表还没到时一律按「不是」处理，宁可先不显示步号）。 */
function isSamplerNode(nodeId) {
  const info = NODE_INFO?.[String(nodeId)];
  return !!info && SAMPLER_RX.test(String(info.class || ""));
}

/** 节点 id → 一句人话（认不出就退回模板标题，再退回「运行中」）。 */
function phaseOf(nodeId) {
  if (nodeId == null) return "";
  const info = NODE_INFO?.[String(nodeId)];
  if (!info) return "";
  for (const [pattern, label] of PHASE_RULES) {
    if (pattern.test(info.class || "")) return label;
  }
  return String(info.title || "").replace(/[（(].*?[)）]/g, "").trim() || "运行中";
}

/**
 * 运行期间那行字只由这里拼、也只由这里写：`一采 · 运行中 1:28 · 第 2 段 · 采样画面 第 3/4 步`。
 *
 * 以前是两个地方抢着写同一个 span —— 事件写「第 2 段 · 采样画面 · 第 3/4 步」，
 * 轮询每 2.5 秒写「一采 运行中 1:28 · 整段 17 帧」，于是两句来回闪、步骤永远看不清。
 * 现在两边都只更新数据（activeNode / liveProgress / segmentsDone / runNote），
 * 拼句和落笔都收在这一个函数里，谁先到都不会把对方那句顶掉。
 */
function paintNow(node) {
  const ui = node?._jp2;
  const el = ui?.status;
  if (!ui || !el || !ui.activityOn) return;

  const bits = [];
  if (ui.runStageLabel) bits.push(ui.runStageLabel);
  if (ui.runStarted) {
    const secs = Math.max(0, Math.round((Date.now() - ui.runStarted) / 1000));
    bits.push(`运行中 ${formatElapsed(secs)}`);
  }
  // 跑全部段时按「现在跑第几段」标号；重采就固定标着重采的那一段
  if (ui.activityScope === "all") bits.push(`第 ${(Number(ui.segmentsDone) || 0) + 1} 段`);
  else if (ui.regen?.segment) bits.push(`第 ${ui.regen.segment} 段`);

  const phase = phaseOf(ui.activeNode);
  const step = stepShown(ui.liveProgress);
  if (phase === "采样画面") {
    bits.push(step ? `采样画面 第 ${step.value}/${step.max} 步` : phase);
  } else if (phase) {
    bits.push(phase);
  } else if (step) {
    // 节点表没认出相位、但后端已经报了采样步数，别让「排队中」盖住真实进度
    bits.push(`采样画面 第 ${step.value}/${step.max} 步`);
  } else if (ui.runNote) {
    bits.push(String(ui.runNote));
  }

  const next = bits.join(" · ");
  if (el.dataset.live === "1" && el.textContent === next) return;   // 同一句话不重复写，省重排
  el.textContent = next;
  el.dataset.tone = "run";
  el.dataset.live = "1";
  el.title = next;
}

/** 只说「现在在干什么」（提交中 / 排队中 / 读素材…），相位出来以后自动让位给相位。 */
function setActivity(node, text) {
  const ui = node?._jp2;
  if (!ui || !ui.activityOn) return;
  ui.runNote = String(text || "");
  paintNow(node);
}

/** 收尾：之后再来 executing / progress 事件就不许改文案了（免得盖掉「已完成」）。 */
function stopActivity(node) {
  const ui = node?._jp2;
  if (!ui) return;
  ui.activityOn = false;
  if (ui.tickTimer) { clearInterval(ui.tickTimer); ui.tickTimer = null; }
  if (ui.status) delete ui.status.dataset.live;
}

function runPayload(node, clip, index, stage, segment, scope, replaceRef) {
  return {
    stage,
    mode: modeOf(node),
    scope: scope || "all",
    project: projectName(node),
    clip_dir: String(clip.dir || ""),
    clip_index: index,
    clip_id: clip.id || "",
    client_id: api.clientId,
    // 单段重采时告诉后端「要替换的是哪一张」：它只删这一个文件，别的段不动
    replace: replaceRef
      ? { name: replaceRef.name, subfolder: replaceRef.subfolder || "", type: replaceRef.type || "output" }
      : null,
    preview_method: PREVIEW_METHOD,
    params: {
      first_megapixels: clampMegapixels(numberValue(node, "first_megapixels", 0.4)),
      second_megapixels: clampMegapixels(numberValue(node, "second_megapixels", 1.0)),
      aspect_ratio: String(widgetOf(node, "aspect_ratio")?.value ?? "16:9 (Widescreen)"),
      segment_frames: snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT)),
      size_step: String(widgetOf(node, "size_step")?.value ?? "32"),
      // 高级设置：后端只在工作流有对应节点时才写，没有就跳过。
      // 接续帧分段时必须和分段口径一致：已分段用这张卡锁存的值，未分段用当前高级设置值。
      join_frames: joinFramesOf(node, clip),
      ref_video_mp: Number(ensureState(node).advanced?.refVideoMP) || null,
      // 参考视频画幅跟外面参数行的「画幅」保持一致
      ref_video_ratio: currentAspect(node),
      // 末端不加噪声：分段跑把这个开关和总段数交给后端，让它只在最后一段旁路加噪。
      // 非分段提交（整批/重采/接续）后端不看这两个值，口径不受影响。
      tail_no_noise: !!ensureState(node).advanced?.tailNoNoise,
      total_segments: scope === "segment" ? segmentCountOf(node, clip) : 0,
      // 高级设置：步预览开关 / 分辨率（百万像素，与采样分辨率同口径 0.1~0.6MP）/ CPU-GPU 模式
      step_preview: {
        enabled: ensureState(node).advanced?.stepPreview !== false,
        mp: Number(ensureState(node).advanced?.stepPreviewMP) || STEP_PREVIEW_MP_DEFAULT,
        device: ensureState(node).advanced?.stepPreviewDevice === "gpu" ? "gpu" : "cpu",
      },
    },
    clip: {
      name: clip.name || clip.file?.name || "",
      file: clip.file || null,
      depthVideo: clip.depthVideo || null,
      // 第二路遮罩：人物替换把遮罩黑存在 maskBlack，必须与 depthVideo 一起带上，
      // 否则提交后后端第二路为空、沿用画布写死的「遮罩.mp4」，VHS 报 Invalid video file。
      // 绿的是预览，一并带上，保持面板数据完整（后端只取黑的那一路）。
      maskBlack: clip.maskBlack || null,
      maskGreen: clip.maskGreen || null,
      // 人物替换第 3 路参考视频：后端按契约 extra_ref_video 克隆节点挂到 ref_video_1
      extraVideo: clip.extraVideo || null,
      extraIgnore: Boolean(clip.extraIgnore),
      refImages: (clip.refImages || []).filter(Boolean),
      // 参考视频忽略开关：后端按它决定哪一路 ref_video_N 不喂给 H3
      refIgnore: Array.isArray(clip.refIgnore) ? clip.refIgnore : [],
      // 参考图逐张忽略：被忽略的图不注入，剩下的依次顶上 ref_image_0..N
      refImageIgnore: Array.isArray(clip.refImageIgnore) ? clip.refImageIgnore : [],
      // 分段跑：这一段用它自己的提示词；其余情况仍用整条的 clip.prompt
      prompt: scope === "segment"
        ? String(clip.segPrompts?.[(Number(segment) || 1) - 1] || "")
        : (clip.prompt || ""),
      // 段号以调用方给的为准（重采 = 那张卡片的段）；clip.segment 只给老工作流兜底
      segment: Number(segment) || Number(clip.segment) || 1,
      startFrame: Number(clip.startFrame) || 0,
    },
  };
}

/** 提交前先卡住：跑一半才发现没写提示词，白等二十分钟。
 *  二采不再有自己的提示词（工作流里那个节点已删），只卡一采。
 *  第二路（ref_video_1）在动作迁移里是深度、在人物替换里是遮罩，
 *  槽位谁填算谁（后端 runner 也是 depthVideo -> maskBlack 取第一个非空）。 */
function missingFields(clip, mode, scope, segment) {
  const missing = [];
  if (!clip.file) missing.push("原片");
  // 第二路标了「忽略」就不必填：提交时 ref_video_1 会断开，模板不再读它
  const depthIgnored = Array.isArray(clip.refIgnore) && Boolean(clip.refIgnore[1]);
  const second = clip.depthVideo || clip.maskBlack;
  if (!second && !depthIgnored) {
    missing.push(mode === "人物替换" ? "遮罩视频" : "深度视频");
  }
  if (scope === "segment") {
    // 分段跑只查当前这一段的提示词，别的段还没轮到，不该挡住这一段
    const i = Math.max(1, Number(segment) || 1) - 1;
    if (!String(clip.segPrompts?.[i] || "").trim()) missing.push("一采提示词");
  } else if (!String(clip.prompt || "").trim()) {
    missing.push("一采提示词");
  }
  return missing;
}

const MISSING_SELECTOR = {
  原片: null,
  深度视频: "[data-slot='depthVideo']",
  遮罩视频: "[data-slot='depthVideo'], [data-slot='maskBlack']",
  一采提示词: ".jp2-prompt",
};

function highlightMissing(node, missing) {
  const editor = node._jp2?.editor;
  if (!editor) return;
  editor.querySelectorAll(".jp2-need").forEach((el) => el.classList.remove("jp2-need"));
  for (const name of missing) {
    const selector = MISSING_SELECTOR[name];
    if (!selector) continue;
    editor.querySelector(selector)?.classList.add("jp2-need");
  }
  editor.scrollTop = 0;
}

function clearHighlight(node) {
  node._jp2?.editor?.querySelectorAll(".jp2-need")
    .forEach((el) => el.classList.remove("jp2-need"));
}

function formatElapsed(seconds) {
  const mm = Math.floor(seconds / 60);
  return `${mm}:${String(seconds % 60).padStart(2, "0")}`;
}

async function getJSON(url) {
  const response = await api.fetchApi(url);
  let data;
  try {
    data = await response.json();
  } catch (error) {
    data = { ok: false, error: `HTTP ${response.status}` };
  }
  return data;
}

async function postJSON(url, body) {
  const response = await api.fetchApi(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data;
  try {
    data = await response.json();
  } catch (error) {
    data = { ok: false, error: `HTTP ${response.status}` };
  }
  return data;
}

function activeClipOf(node) {
  const state = ensureState(node);
  const clip = state.clips.find((c) => c.id === state.activeId);
  if (!clip) return null;
  return { clip, index: state.clips.indexOf(clip) };
}

function setRunning(node, running) {
  const ui = node._jp2;
  if (!ui) return;
  ui.running = running;
  for (const button of ui.stageBtns || []) button.disabled = running;
  refreshEngineButtons(node);
  // 轨道末尾一格两用（上合并 / 下继续跑），跟 runbar 按钮一起禁用；重绘时也会按 running 摆对
  for (const tile of ui.root?.querySelectorAll(".jp2-endtile button") || []) tile.disabled = running;
  if (ui.stopBtn) ui.stopBtn.style.display = running ? "" : "none";
  refreshLiveBadges(node);
  refreshEngineButtons(node);
  // Tela 是外部进程，没有 ComfyUI 的 executing/preview 事件，不用起实时预览轮询
  if (running && !(modeOf(node) === "动作迁移" && wfEngine?.motion === "tela")) {
    startLiveCycle(node, ui.liveStage || "first");
  }
  else {
    stopLiveCycle(node);
    // 跑完时节点若已被移除（切走工作流 / 删掉），把留着的运行态也放掉
    if (!liveNodes.has(node)) runStates.delete(runtimeKey(node));
  }
}

/** Tela 内部分窗一次出整条，二采不适用：禁用并说明，切回 ComfyUI 自动恢复。 */
function refreshEngineButtons(node) {
  const ui = node?._jp2;
  if (!ui) return;
  const tela = modeOf(node) === "动作迁移" && wfEngine?.motion === "tela";
  for (const btn of ui.stageBtns || []) {
    if (!/二采/.test(btn.textContent || "")) continue;
    btn.disabled = tela || !!ui.running;
    btn.title = tela
      ? "Tela 内部分窗一次出整条，不用跑二采（到设置里切回 ComfyUI 才能跑）"
      : STAGES.second.hint;
  }
}

/** 问后端：这段原片按当前单段帧数会被切成几段。 */
/**
 * 分段跑：按段 1..N 依次提交，每段用自己的提示词。
 *
 * 后端 scope=segment 钉死段号、沿用 clip_0000N 命名、只在第 1 段清场；
 * 每段读取「当前分段-1」的 latent，所以必须按顺序、中间不能停缓存。
 * 用户按「中断」后：当前段会中断，已出的段保留，后面的段不再提交。
 */
async function runSegmented(node, stageKey) {
  if (modeOf(node) === "动作迁移" && wfEngine?.motion === "tela") {
    return runStage(node, stageKey);
  }
  const picked = activeClipOf(node);
  if (!picked || !picked.clip) {
    setStatus(node, "先点一个原片", "err");
    return { ok: false };
  }
  const clip = picked.clip;
  const total = segmentCountOf(node, clip);
  if (!total) {
    setStatus(node, "读不到原片帧数，没法分段跑", "err");
    return { ok: false };
  }
  // 开跑前把所有段的提示词查一遍：跑一半才发现第 7 段空着，白等太久
  const empty = [];
  for (let i = 1; i <= total; i += 1) {
    if (!String(clip.segPrompts?.[i - 1] || "").trim()) empty.push(i);
  }
  if (empty.length) {
    setStatus(node, `第 ${empty.join("、")} 段还没写提示词`, "err");
    return { ok: false, error: "分段提示词没写完" };
  }

  // 第 1 段会清掉这一阶段的所有旧成片，先统一问一次（段内不再逐段问）
  if (!(await confirmWipe(node, clip, picked.index, stageKey))) {
    setStatus(node, "分段跑已取消，没删文件也没提交");
    return { ok: false, error: "已取消" };
  }

  const ui = node._jp2;
  if (ui) ui.stopRequested = false;
  let done = 0;
  let stopped = false;
  const started = Date.now();
  for (let seg = 1; seg <= total; seg += 1) {
    if (ui?.stopRequested) { stopped = true; break; }
    setStatus(node, `分段跑：第 ${seg}/${total} 段 · 已用 ${formatElapsed(Date.now() - started)}`, "run");
    const r = await runStage(node, stageKey, {
      clip, index: picked.index, scope: "segment", segment: seg,
      batch: true, keepStop: true,
    });
    if (!r.ok) {
      stopped = Boolean(ui?.stopRequested);
      setStatus(node, `分段跑：第 ${seg} 段失败 · 保留前 ${done} 段`, "err");
      renderBoard(node);
      return { ok: false, done, stopped, error: r.error };
    }
    done += 1;
    renderBoard(node);     // 时间轴点亮已完成的那一段
    if (ui?.stopRequested) { stopped = true; break; }
  }

  if (stopped) {
    setStatus(node, `分段跑已中断 · 保留已出的 ${done}/${total} 段`, "err");
  } else {
    setStatus(node, `分段跑完成 · ${done} 段 · ${formatElapsed(Date.now() - started)} · 点缩略图播放 / 对比`, "ok");
  }
  if (ui) ui.stopRequested = false;
  renderBoard(node);
  return { ok: !stopped, done, stopped };
}

/**
 * 提交一次运行。
 *
 * `opts` 用来跑「结果区那张小卡片上的重采」：{clip, index, scope:"one", segment}，
 * 这样重采指定段时不用去动编辑器里选中的原片和顶部的「全部段/仅本段」。
 */
/**
 * 整批重跑前先问一句：这一阶段的旧成片会被后端清场删掉，删了不进回收站。
 *
 * 数的是磁盘上的文件（/h3jianpu2/stage-info），不是面板记录 —— 重新载入工作流、
 * 换台机器、或者手动清过记录之后，面板上可能是空的，但目录里的片子还在。
 * 面板记录只当兜底（后端没重启拿不到接口时）。
 */
async function confirmWipe(node, clip, index, stageKey) {
  const stage = STAGES[stageKey];
  // 面板记录和磁盘文件分开数：目录里有片子 = 重跑会删文件（强提示）；
  // 目录空但面板还挂着旧记录（文件早没了）= 只清记录（轻提示），别吓唬人。
  let panelCount = (clip.results?.[stageKey] || []).length;
  let dirCount = -1;   // -1 = 接口没通，口径未知
  let dir = "";
  let name = `${stage.label}结果`;
  try {
    const data = await postJSON("/h3jianpu2/stage-info", withScope(node, clip, {
      stage: stageKey,
      clip_index: index,
      clip_seq: Number(clip.seq) > 0 ? clampSeq(clip.seq) : index + 1,
      clip_id: clip.id || "",
      clip: { name: clip.name || clip.file?.name || "", file: clip.file || null },
    }));
    if (data?.ok) {
      dirCount = Number(data.count) || 0;
      dir = data.dir || "";
      name = data.name || name;
    }
  } catch (error) {
    // 接口还没生效（改完没重启）：退回面板记录，该问还是要问
  }
  if (dirCount > 0) {
    const lines = [
      `${name}里已经有 ${dirCount} 个成片，重新生成会先把它们删掉。`,
      "",
      "删的是磁盘上的文件，不进回收站；要留就先取消，把文件拷出去。",
    ];
    if (dir) lines.push(`目录：output/${dir}`);
    lines.push("", "确定删掉重跑？");
    return window.confirm(lines.join("\n"));
  }
  if (dirCount === 0 && panelCount > 0) {
    return window.confirm(
      `面板上还挂着 ${panelCount} 条${name}的旧记录（对应的文件已经不在了）。` +
      `\n这次会清掉这些记录从头跑，不动磁盘上的任何文件。\n\n继续？`);
  }
  // 目录有文件但接口没通（dirCount=-1）：面板有记录就按老口径问一句
  if (dirCount < 0 && panelCount > 0) {
    return window.confirm(`${name}可能已有成片，重新生成会先清空这一阶段的目录。确定重跑？`);
  }
  return true;
}

/** Tela 预览：把后端从 Kitty 图形协议解出来的 JPEG 放进大预览位（只显示最新一帧）。 */
function showTelaPreview(node, blob) {
  const ui = node?._jp2;
  if (!ui) return;
  const stage = ui.liveStage || "first";
  let url;
  try { url = URL.createObjectURL(blob); } catch (error) { return; }
  const old = ui.live?.[stage]?.url || null;
  ui.live = ui.live || {};
  ui.live[stage] = { url, at: Date.now() };
  ui.liveFrames = ui.liveFrames || {};
  ui.liveFrames[stage] = 1;
  let img = ui.liveImgs?.[stage];
  // 预览位若被重绘过（旧 img 已脱离文档），改用当前面板里的 img，别把画面画到孤儿节点上
  if (!img?.isConnected) {
    img = ui.livePanels?.[stage]?.querySelector("img") || null;
    if (img) {
      ui.liveImgs = ui.liveImgs || {};
      ui.liveImgs[stage] = img;
    }
  }
  if (img) {
    img.src = url;
    const holder = img.parentElement || img.parentNode;
    if (holder) holder.dataset.on = "1";
  } else {
    console.warn("[H3俭朴2] Tela 预览收到帧，但预览位还没建好");
  }
  if (old && old !== url) {
    try { URL.revokeObjectURL(old); } catch (error) { /* 已释放过就算了 */ }
  }
  refreshLiveBadges(node);
}

/**
 * 轮询 Tela 最新预览帧（后端已把 tela 的 Kitty 协议转成 JPEG）。
 * 250ms 左右拉一次；seq 没变时后端回 204，不重复传图。
 */
function startTelaPreview(node, jobId) {
  const state = { stopped: false, seq: 0, timer: null, busy: false, got: false };
  const pull = async () => {
    if (state.busy) return;
    state.busy = true;
    try {
      const res = await api.fetchApi(
        `/h3jianpu2/tela-preview?job_id=${encodeURIComponent(jobId)}&seq=${state.seq}`);
      if (res.status === 200) {
        const seq = Number(res.headers.get("X-Tela-Preview-Seq") || 0);
        if (seq !== state.seq) {
          const blob = await res.blob();
          if (blob.size) {
            state.seq = seq || state.seq + 1;
            if (!state.got) {
              state.got = true;
              console.info("[H3俭朴2] Tela 预览已接通，seq=" + state.seq);
            }
            showTelaPreview(node, blob);
          }
        }
      } else if (res.status !== 204 && res.status !== 404 && !state.warned) {
        state.warned = true;
        console.warn("[H3俭朴2] Tela 预览请求返回", res.status, "（不影响主流程）");
      }
    } catch (error) {
      // 预览还没出来 / 取不到不影响主流程，下一轮再试
      if (!state.warned) {
        state.warned = true;
        console.warn("[H3俭朴2] Tela 预览轮询失败：", error);
      }
    } finally {
      state.busy = false;
    }
  };
  const tick = async () => {
    if (state.stopped) return;
    await pull();
    if (!state.stopped) state.timer = setTimeout(tick, 250);
  };
  tick();
  return {
    pull,
    stop() {
      state.stopped = true;
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    },
  };
}

/** 动作迁移 · Tela 引擎：内部分窗一次出整条，直调 tela.exe render。 */
async function runTela(node, opts = {}) {
  let clip = opts.clip || null;
  let index = Number.isFinite(Number(opts.index)) ? Number(opts.index) : -1;
  if (!clip) {
    const picked = activeClipOf(node);
    if (!picked) {
      setStatus(node, "先点一个原片", "err");
      return { ok: false, error: "先点一个原片" };
    }
    clip = picked.clip;
    index = picked.index;
  }
  if (index < 0) index = Math.max(0, ensureState(node).clips.indexOf(clip));
  if (node._jp2?.running) {
    setStatus(node, "正在跑，等这次跑完再重采", "err");
    return { ok: false, error: "正在跑" };
  }
  if (!api.clientId) {
    setStatus(node, "还没连上后端，等一秒再点", "err");
    return { ok: false, error: "还没连上后端" };
  }

  const started = Date.now();
  const ui = node._jp2;
  let jobId = null;
  let previewPoll = null;
  let claimed = false;
  // 点下就立刻占住运行态：后端补帧 / 启动 Tela 可能要几秒，
  // 这期间按钮必须禁用、状态栏必须动起来，避免连点把状态打坏
  if (ui) {
    if (!opts.keepStop) ui.stopRequested = false;
    if (ui.tickTimer) { clearInterval(ui.tickTimer); ui.tickTimer = null; }
    ui.liveStage = "first";
    ui.activityScope = "all";
    ui.activityOn = true;
    ui.runStageLabel = "Tela 一采";
    ui.runStarted = started;
    ui.runNote = "准备参考帧…";
    ui.activeNode = null;      // Tela 没有 ComfyUI 的 executing 事件：清掉上一轮残留的节点，别让「预览任意」盖住 Tela 渲染进度
    ui.liveProgress = null;
    ui.tickTimer = setInterval(() => paintNow(node), 1000);
    claimed = true;
  }
  setRunning(node, true);
  setActivity(node, "准备参考帧…");
  try {
    // Tela 全片只有一条提示词：没分段直接用 clip.prompt；分段有多条时，
    // 只在运行一采时提示一次将用第 1 条，不打断其它流程。
    const prompts = clip.segmented
      ? (clip.segPrompts || []).map((s) => String(s || "").trim()).filter(Boolean)
      : [String(clip.prompt || "").trim()].filter(Boolean);
    if (prompts.length > 1 && !opts.telaConfirmed) {
      if (!window.confirm(
        `Tela 内部分窗全片只用一条提示词，将使用第 1 条：\n\n${prompts[0].slice(0, 160)}\n\n继续？`)) {
        setStatus(node, "Tela 一采：已取消");
        return { ok: false, error: "已取消" };
      }
    }
    const prompt = prompts[0] || "";
    if (!prompt) {
      setStatus(node, "先填一采提示词", "err");
      return { ok: false, error: "先填一采提示词" };
    }
    if (!(await confirmWipe(node, clip, index, "first"))) {
      setStatus(node, "Tela 一采：已取消，没有删除也没有提交");
      return { ok: false, error: "已取消" };
    }
    const plan = collectPlan(node);
    const payload = {
      ...runPayload(node, clip, index, "first", 1, "all", null),
      prompt,
    };
    // 分辨率/总帧数跟导演台走：宽高取一采分辨率，帧数取原片 24fps 总帧数
    // 和 segment_frames / join_frames 一起放在 params 里，后端从 params 统一读取
    payload.params.tela_width = plan.first.width;
    payload.params.tela_height = plan.first.height;
    payload.params.tela_frames = Math.max(plan.segmentFrames, Math.round(Number(clip.frames) || 0) || plan.segmentFrames);
    const data = await postJSON("/h3jianpu2/tela-run", payload);
    if (!data.ok) {
      const err = new Error(data.error || "启动失败");
      err.alert = Boolean(data.alert);
      throw err;
    }
    jobId = data.job_id;
    if (ui) {
      clearLive(node, "first");
      ui.liveFrames = { first: 0 };
      ui.segmentsDone = 0;
      ui.runNote = "启动 Tela…";
    }
    setActivity(node, "启动 Tela…");
    loadNodeInfo();
    // 跑前清掉这一阶段旧卡片（后端也会清同一目录）
    clip.results = clip.results || {};
    clip.results.first = [];
    if (clip.merged) delete clip.merged.first;
    renderBoard(node);
    previewPoll = startTelaPreview(node, jobId);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const res = await api.fetchApi("/h3jianpu2/tela-status?job_id=" + encodeURIComponent(jobId));
      const st = await res.json();
      if (!st?.ok) throw new Error(st?.error || "查询状态失败");
      const job = st.job;
      if (ui?.stopRequested) {
        ui.stopRequested = false;
        try { await postJSON("/h3jianpu2/tela-stop", { job_id: jobId }); } catch {}
        throw new Error("已中断");
      }
      if (ui) {
        const pct = job.progress != null ? ` ${job.progress}%` : "";
        setActivity(node, "Tela 渲染" + pct);
      }
      if (job.status === "done") {
        stopActivity(node);
        if (previewPoll) await previewPoll.pull();   // 补拉最后一帧
        const ref = {
          name: "clip_00001.mp4",
          subfolder: String(job.rel || "").replace(/^output\//, ""),
          type: "output",
          mtime: Date.now() / 1000,
        };
        rememberResults(node, clip, "first", [ref], { scope: "all", segment: 1 });
        saveProject(node, clip, { now: true });
        const elapsed = Math.round((Date.now() - started) / 1000);
        setStatus(node, `Tela 一采完成 · ${formatElapsed(elapsed)} · 已换成原片音轨 · 点缩略图播放 / 对比`, "ok");
        return { ok: true, done: 1, elapsed };
      }
      if (job.status === "error") throw new Error(job.error || "Tela 报错");
      if (job.status === "stopped") throw new Error("已中断");
    }
  } catch (error) {
    if (jobId) {
      try { await postJSON("/h3jianpu2/tela-stop", { job_id: jobId }); } catch {}
    }
    // 只清本轮占住的运行态，别把别的运行中的任务状态一起清掉
    if (claimed) stopActivity(node);
    // 找不到 tela / 模型：复用 ComfyUI 原生弹窗告知怎么装，不写状态栏
    if (error?.alert) window.alert(error.message);
    else setStatus(node, `Tela 一采出错：${error?.message || error}`, "err");
    console.error("[H3俭朴2] Tela 运行出错:", error);
    return { ok: false, error: String(error) };
  } finally {
    if (claimed) {
      previewPoll?.stop();
      stopActivity(node);
      if (node._jp2) node._jp2.promptId = null;
      setRunning(node, false);
    }
  }
}

async function runStage(node, stageKey, opts = {}) {
  const stage = STAGES[stageKey];
  // 动作迁移切到 Tela 引擎：一采直调 tela.exe（内部分窗一次出整条），
  // 不进 ComfyUI 的分段/接续帧链路；二采在 Tela 下不适用。
  if (modeOf(node) === "动作迁移" && wfEngine?.motion === "tela") {
    if (stageKey !== "first") {
      setStatus(node, "Tela 引擎一次出整条，不用跑二采（切回 ComfyUI 才能跑二采）", "err");
      return { ok: false, error: "Tela 不分二采" };
    }
    return runTela(node, opts);
  }
  let clip = opts.clip || null;
  let index = Number.isFinite(Number(opts.index)) ? Number(opts.index) : -1;
  if (!clip) {
    const picked = activeClipOf(node);
    if (!picked) {
      setStatus(node, "先点一个原片", "err");
      return { ok: false, error: "先点一个原片" };
    }
    clip = picked.clip;
    index = picked.index;
  }
  if (index < 0) index = Math.max(0, ensureState(node).clips.indexOf(clip));
  // 一次只能跑一单（预览和结果都按本轮认领），要重采就等这次跑完
  if (node._jp2?.running) {
    setStatus(node, "正在跑，等这次跑完再重采", "err");
    return { ok: false, error: "正在跑" };
  }

  const scope = opts.scope === "one" ? "one" : opts.scope === "from" ? "from"
    : opts.scope === "segment" ? "segment" : "all";
  let segment = Math.max(1, Number(opts.segment) || (scope === "one" ? Number(clip.segment) || 1 : 1));
  if (scope === "from" && !Number.isFinite(Number(opts.segment))) {
    // 从「已有最后一段」的下一格接着跑到原片末尾：后端靠「跳过分段」偏移段号和圈数，
    // 已有成片和续接缓存都保留。一段都没有就没有「下一段」，提示先从头跑。
    const done = (clip.results?.[stageKey] || [])
      .map((r) => Number(r.segment) || segmentFromName(r.name))
      .filter((n) => n > 0);
    if (!done.length) {
      setStatus(node, `${stage.label}还没有成片，先点 ▶ ${stage.label} 从头跑`, "err");
      return { ok: false, error: `${stage.label}还没有成片` };
    }
    segment = Math.max(...done) + 1;
  }

  const missing = missingFields(clip, modeOf(node), scope, segment);
  if (missing.length) {
    highlightMissing(node, missing);
    setStatus(node, `第 ${index + 1} 段还缺：${missing.join("、")}`, "err");
    return { ok: false, error: `第 ${index + 1} 段还缺：${missing.join("、")}` };
  }
  clearHighlight(node);
  // 预览帧和循环进度都是按 client_id 定向推给这个页面的；没连上就提交会白跑
  if (!api.clientId) {
    setStatus(node, "还没连上后端，等一秒再点（预览要靠这个连接送达）", "err");
    return { ok: false, error: "还没连上后端" };
  }

  // 整批重跑会先清空这一阶段的目录：里面已经有成片就先问一句。
  // 点「取消」等于没点过 —— 不删文件、不提交、不动面板记录。
  // 批量二采在入口已经统一确认过，这里不再逐张打断。
  // 分段跑只在第 1 段清一次场，确认也只弹这一次
  const wipeRun = scope === "all" || (scope === "segment" && segment === 1);
  if (wipeRun && !opts.batch && !(await confirmWipe(node, clip, index, stageKey))) {
    setStatus(node, `${stage.label}：已取消，没有删除也没有提交`);
    return { ok: false, error: "已取消" };
  }

  const ui = node._jp2;
  if (ui) {
    // 新一轮提交，清掉上一次留下的中断请求（批量循环里每段提交前也会查这个标志）。
    // 分段跑的连续提交里不清：用户按了「中断」，下一段就不该再开跑。
    if (!opts.keepStop) ui.stopRequested = false;
    if (ui.tickTimer) { clearInterval(ui.tickTimer); ui.tickTimer = null; }
    ui.segmentsDone = 0;
    ui.liveStage = stageKey;   // 预览画面只进这一阶段的格子
    ui.liveFrames = ui.liveFrames || {};
    ui.liveFrames[stageKey] = 0;
    ui.currentNode = null;     // 每次提交都是新的 prompt，节点 id 会变
    ui.liveSamplerId = null;
    ui.liveSeq = {};           // 批次序号从这一单重新认（后端重启后 seq 会回到 1）
    ui.activeNode = null;
    ui.activityScope = scope;
    ui.activityOn = true;      // 允许 executing 事件改状态栏
    ui.runStageLabel = stage.label;
    ui.runStarted = 0;         // 真正开跑（watchRun 起来）才计时，等排队的时间不算
    ui.runNote = "";
    ui.liveProgress = null;
    // 计时每 2.5 秒的轮询太糙，单独一秒一跳；只刷这一行，开销可以忽略
    ui.tickTimer = setInterval(() => paintNow(node), 1000);
    // 重采哪一张就用红圈标出来，跑完转绿圈
    ui.regen = scope === "one" ? { stage: stageKey, segment } : null;
    ui.regenDone = null;
    clearLive(node, stageKey);
  }
  loadNodeInfo();              // 不 await：状态栏先用通用文案，节点表到了自然就细了
  setRunning(node, true);
  if (ui?.regen) render(node);  // 红圈要立刻出现在那张卡片上
  // 段号由 paintNow 统一补（重采时它会固定标着那一段），这里只说这一步在做什么
  setActivity(node, "提交中…");

  try {
    const data = await postJSON("/h3jianpu2/run",
      runPayload(node, clip, index, stageKey, segment, scope, opts.replace));
    if (!data.ok) {
      // error 和 problems 都亮出来：只给一句「契约校验未通过」没法定位差在哪
      const text = [data.error, (data.problems || []).join("；")].filter(Boolean).join("｜") || "未知错误";
      stopActivity(node);
      clearRegen(node);
      setStatus(node, `提交失败：${text}`, "err");
      console.error("[H3俭朴2] 提交失败:", data);
      // 旧片被占用：必须弹窗（状态栏容易被忽略），明确告诉用户关掉播放器再跑
      if ((data.blocked || []).length) {
        window.alert(`无法开跑：旧成片被占用，清场删不掉。\n\n${data.error}`);
      }
      return { ok: false, error: `提交失败：${text}` };
    }
    if ((data.warnings || []).length) console.warn("[H3俭朴2]", data.warnings.join("；"));
    if (ui) {
      ui.promptId = data.prompt_id;
      // 这次一采提交对应的段号：分段跑 / 重采 / 接续跑就是本次提交的 segment。
      // 整批跑从第 1 段开始写 latest.mp4，先记 1，运行中由 segmentsDone+1 跟到当前段，
      // 跑完后再按盘上最后一段算（不能在这里直接写总段数，否则第 1 段会被当最后一段裁接续帧）。
      if (stageKey === "first") {
        ui.stepPreviewSeg = scope === "all"
          ? 1
          : Math.max(1, Number(segment) || 1);
      }
    }
    // 整批重跑：后端提交前已经把这一阶段的目录清空了，面板上的旧卡片也一起撤掉，
    // 免得点开是一堆 404 的旧片（重采只换那一段，不动别的）
    let hadMerged = false;
    // 分段跑第 1 段：后端已经把阶段目录清空，面板旧记录也一起撤掉；
    // 第 2 段起绝不能再清，否则前几段的成片记录会被抹掉。
    const wipeResults = scope === "all" || (scope === "segment" && segment === 1);
    if (wipeResults) {
      clip.results = clip.results || {};
      clip.results[stageKey] = [];
      if (clip.merged) delete clip.merged[stageKey];
      renderBoard(node);
      saveProject(node, clip, { now: true });
    } else {
      // 重采/接续都会改动这一阶段的分段，合并片是旧分段拼的，提交即过期：
      // 直接清记录（文件留在磁盘，重新点合并会覆盖同名结果）。
      // 不在这里清的话，重采中途 seg_ 临时命名会让渲染对账把它误删，无声无息。
      hadMerged = !!(clip.merged && clip.merged[stageKey]);
      if (hadMerged) {
        delete clip.merged[stageKey];
        renderBoard(node);
      }
    }
    console.log("[H3俭朴2] 已提交", stage.label, data.prompt_id, data.report,
      data.workspace ? `\n输出目录 output/${data.workspace}/` : "");
    // 提示词历史不随提交自动存：改没改都会跑，只有点「保存」才算一版。
    setActivity(node, "排队中…（等前面跑完 / 等显存）");

    const result = await watchRun(node, data.prompt_id, clip, stageKey, data, { scope, segment });
    // 收工：后面的 executing 事件别再改大字，把位置让给下面这句结论
    stopActivity(node);
    if (!result.ok) {
      const kept = result.videos?.length || 0;
      const why = result.interrupted
        ? `${stage.label} 已中断 · 保留已出的 ${kept} 段`
        : `${stage.label} 失败，错误见控制台`;
      clearRegen(node);
      setStatus(node, why, "err");
      return { ok: false, error: why };
    }
    const done = result.videos.length;
    // 不再自动弹播放器：跑完就停在结果轨道上，点缩略图看，或者点「对比」和原片对
    if (!done) {
      clearRegen(node);
      setStatus(node, `${stage.label} 完成，但磁盘上没找到成片（见控制台）`, "err");
      return { ok: false, error: "磁盘上没找到成片" };
    }
    if (scope === "one") {
      // 重采是「替换」：说清楚换的是哪一段，免得以为又多出一段
      await renameResampled(node, clip, stageKey, segment, result.videos);
      markRegenDone(node, stageKey, segment);
      setStatus(node, `${stage.label} 第 ${segment} 段已替换（绿圈那张）· ${formatElapsed(result.elapsed)}`
        + (hadMerged ? " · 原合并片已过期移除，重新点合并即可覆盖" : ""), "ok");
    } else if (scope === "from") {
      clearRegen(node);
      setStatus(node, `${stage.label} 第 ${segment} 段起接续完成 · 新出 ${done} 段 · ${formatElapsed(result.elapsed)} · 点缩略图播放 / 对比`
        + (hadMerged ? " · 原合并片已过期移除，重新点合并即可覆盖" : ""), "ok");
    } else if (scope === "segment") {
      clearRegen(node);
      setStatus(node, `${stage.label} 第 ${segment} 段完成 · ${formatElapsed(result.elapsed)}`, "ok");
    } else {
      clearRegen(node);
      setStatus(node, `${stage.label} 完成 · ${done} 个成片 · ${formatElapsed(result.elapsed)} · 点缩略图播放 / 对比`, "ok");
    }
    return { ok: true, done, elapsed: result.elapsed };
  } catch (error) {
    stopActivity(node);
    clearRegen(node);
    setStatus(node, `运行出错：${error}`, "err");
    console.error("[H3俭朴2] 运行出错:", error);
    return { ok: false, error: String(error) };
  } finally {
    if (node._jp2) node._jp2.promptId = null;
    setRunning(node, false);
  }
}

/** 从 /history 里挑出这一阶段保存节点产出的视频（一个提交可能出多段）。 */
function collectVideos(entry, saveId) {
  const outputs = entry?.outputs || {};
  const bucket = saveId && outputs[saveId] ? { [saveId]: outputs[saveId] } : outputs;
  const found = [];
  for (const output of Object.values(bucket)) {
    for (const key of ["images", "gifs", "videos"]) {
      for (const item of output?.[key] || []) {
        if (item?.filename && VIDEO_EXT.test(item.filename)) found.push(videoRef(item));
      }
    }
  }
  return found;
}

/**
 * 把这一批成片记到结果区，并标上「对应原片第几段」。
 *
 * 跑全部段时按落盘顺序对段号（循环从第 1 段接续往后存）；只跑一段时全算那一段。
 * 重采（scope=one）就是「替换」：这一段原来有几张旧记录都不管，整段换成新出的这张，
 * 位置还按段号排，所以看起来是原地换了一格，不会在轨道末尾多堆一张。
 */
function rememberResults(node, clip, stageKey, refs, run) {
  if (!refs.length) return 0;
  clip.results = clip.results || {};
  const list = dedupeStage(clip.results[stageKey] || []);
  const scope = run?.scope === "one" ? "one" : "all";

  if (scope === "one") {
    const segment = Math.max(1, Number(run?.segment) || 1);
    const latest = refs[refs.length - 1];   // 轮询会一批批来，最后一张才是这次的成品
    const item = normalizeRef({ ...latest, type: latest?.type || "output" });
    if (!item) return 0;
    item.segment = segment;
    const same = list.find((old) => Number(old.segment) === segment);
    if (same && same.name === item.name) {
      // 重跑前会清阶段目录，新文件可能和旧记录同名：磁盘上其实换了内容，
      // 比落盘时间决定要不要刷（URL 也要跟着换版本号，不然缩略图还是旧片首帧）。
      // /history 给的 ref 没有落盘时间，不能拿去盖磁盘点名换来的记录。
      if (!refStamp(item) || refStamp(same) === refStamp(item)) return 0;
    } else if (list.some((old) => old.name === item.name)) {
      // 这张片子已经挂在别的段上：说明重采其实没落新文件，别把它挪过来顶掉那一段
      return 0;
    }

    const rest = list.filter((old) => Number(old.segment) !== segment);
    rest.push(item);
    rest.sort((a, b) => Number(a.segment) - Number(b.segment));
    clip.results[stageKey] = rest;
    // 一采重来了，这一段之前的二采是拿旧一采精修的，按段作废（避免两张对不上）
    if (stageKey === "first" && Array.isArray(clip.results.second)) {
      clip.results.second = clip.results.second.filter((old) => Number(old.segment) !== segment);
    }
    renderBoard(node);
    saveProject(node, clip);
    return 1;
  }

  let changed = 0;
  refs.forEach((raw, i) => {
    const item = normalizeRef({ ...raw, type: raw?.type || "output" });
    if (!item) return;
    // 段号认文件名：seg_00N_ 是重采的段号，clip_000NN_ 的计数就是段号。
    // 重采完前端会把 seg_00N_ 改名回 clip_0000N_（renameResampled），
    // 文件名与段号恒一致，接续跑落盘的 clip_00003_ 本身就是第 3 段。
    item.segment = segmentFromName(item.name) || i + 1;
    // 这张片子已经在轨道上：多半是重跑没清目录，同名文件被这一轮重写了一份。
    // 磁盘点名带来的新落盘时间严格更新时刷新记录（URL 版本号跟着换，缩略图才不是
    // 旧片首帧）；history 给的 ref 没有落盘时间，不能拿去盖磁盘点名换来的记录。
    const dupeAt = list.findIndex((old) => old.name === item.name);
    if (dupeAt >= 0) {
      const newStamp = refStamp(item);
      if (!newStamp || newStamp <= refStamp(list[dupeAt])) return;
      list[dupeAt] = item;
      // 一采这段重写过了，之前拿它精修的二采按段作废（避免两张对不上）
      if (stageKey === "first" && Array.isArray(clip.results.second)) {
        clip.results.second = clip.results.second
          .filter((old) => Number(old.segment) !== item.segment);
      }
      changed += 1;
      return;
    }
    const at = list.findIndex((old) => Number(old.segment) === item.segment);
    if (at >= 0) {
      if (list[at].name === item.name) return;
      list[at] = item;
    } else {
      list.push(item);
    }
    // 一采重来了，这一段之前的二采是拿旧一采精修的，按段作废（避免两张对不上）
    if (stageKey === "first" && Array.isArray(clip.results.second)) {
      clip.results.second = clip.results.second
        .filter((old) => Number(old.segment) !== item.segment);
    }
    changed += 1;
  });
  if (!changed) return 0;
  list.sort((a, b) => Number(a.segment) - Number(b.segment));
  clip.results[stageKey] = list;
  renderBoard(node);
  saveProject(node, clip);
  return changed;
}

/**
 * 重采跑完把 seg_00N_ 改名回 clip_0000N_。
 *
 * 重采走 seg_ 前缀是为了不撞名，但目录里 clip_ 序号会断档：VHS 按 clip_
 * 计数接着排，后面的接续跑文件名就比真段号小。旧片在重采提交前已经删了，
 * 这里改名不会撞；后端发现同名目标已存在时会拒绝（409），不会静默覆盖。
 * 改完顺手把面板记录里的名字换掉，文件名 = 段号的口径不被破坏。
 */
async function renameResampled(node, clip, stageKey, segment, videos) {
  const produced = (videos || []).filter((ref) => ref && String(ref.name || "").startsWith("seg_"));
  if (!produced.length) return;
  const ref = produced[produced.length - 1];
  try {
    const data = await postJSON("/h3jianpu2/rename",
      { name: ref.name, subfolder: ref.subfolder || "", segment });
    if (!data.ok) {
      console.error("[H3俭朴2] 重采改名失败:", data);
      setStatus(node, `重采改名失败：${data.error || "未知错误"}（片子还在，叫 ${ref.name}）`, "err");
      return;
    }
    const list = clip.results?.[stageKey];
    const at = Array.isArray(list) ? list.findIndex((old) => old.name === ref.name) : -1;
    if (at >= 0) {
      list[at] = { ...list[at], name: data.name, mtime: Number(data.mtime) || 0 };
    }
    renderBoard(node);
    console.log("[H3俭朴2] 重采改名:", ref.name, "->", data.name);
  } catch (error) {
    console.error("[H3俭朴2] 重采改名请求失败:", error);
  }
}

/**
 * 结果落一格：同段只留一张（后来的替换先前的），同名直接跳过。
 * 实时反馈（rememberResults）和事后补记录（hydrateResults）用的是同一套口径，
 * 所以补回来的位置和当时跑完的位置一致。
 */
function putResult(clip, stageKey, item) {
  const ref = normalizeRef({ ...item, type: item?.type || "output" });
  if (!ref) return 0;
  ref.segment = Math.max(1, Number(item?.segment) || 1);
  clip.results = clip.results || {};
  const list = dedupeStage(clip.results[stageKey] || []);
  const at = list.findIndex((old) => Number(old.segment) === ref.segment);
  if (at >= 0 && list[at].name === ref.name) {
    // 已经是这张：同名文件会被新一轮覆盖（磁盘换了内容、记录还是旧的，缩略图就是
    // 上一次的首帧），比落盘时间决定刷不刷；回补到的没有时间就不动。
    if (!refStamp(ref) || refStamp(list[at]) === refStamp(ref)) return 0;
  } else if (list.some((old) => old.name === ref.name)) {
    // 这张已经在别的段上了：别挪过来顶掉那一段，否则同一张片子凭空多出一格
    return 0;
  }
  const rest = list.filter((old) => Number(old.segment) !== ref.segment);
  rest.push(ref);
  rest.sort((a, b) => Number(a.segment) - Number(b.segment));
  clip.results[stageKey] = rest;
  // 一采换了，这一段旧的二采是拿旧一采精修的，按段作废
  if (stageKey === "first" && Array.isArray(clip.results.second)) {
    const kept = clip.results.second.filter((old) => Number(old.segment) !== ref.segment);
    if (kept.length !== clip.results.second.length) clip.results.second = kept;
  }
  return 1;
}

/**
 * 项目文件：提示词 / 参数 / 卡片清单 / 结果索引落在 output/jianpu2/<项目名>/project.json。
 *
 * 成片和 latent 本来就在项目目录里，缺的是「当初写的什么提示词、有几张原片」。
 * 画布没存住、换台电脑、或者把项目目录拷走再拿回来，靠这份 json 把整份面板装回去。
 *
 * 写盘节奏：提示词是逐字输入的，不能每敲一下发一次请求 —— 800ms 内没有新改动才发，
 * 素材导入 / 跑完这类一次性变化用 now:true 立刻发。
 */
const projectSaves = new WeakMap();

/** 当前正在看的原片卡（参数是节点级的，记到项目文件里）。 */
function currentClip(node) {
  const picked = activeClipOf(node);
  return picked?.clip || null;
}

function projectParams(node) {
  return {
    first_megapixels: clampMegapixels(numberValue(node, "first_megapixels", 0.4)),
    second_megapixels: clampMegapixels(numberValue(node, "second_megapixels", 1.0)),
    aspect_ratio: String(widgetOf(node, "aspect_ratio")?.value ?? "16:9 (Widescreen)"),
    segment_frames: snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT)),
    size_step: String(widgetOf(node, "size_step")?.value ?? "32"),
  };
}

/** 一张卡片落盘的样子（白名单在后端，这里多给无害、少了会丢）。 */
function clipPayload(clip) {
  return {
    id: clip.id || "",
    seq: Number(clip.seq) > 0 ? clampSeq(clip.seq) : 0,
    dir: clip.dir || "",
    name: clip.name || clip.file?.name || "",
    // 素材在 input 里的原始引用照样传：后端拿它复制一份进项目 assets/
    file: clip.file || null,
    depthVideo: clip.depthVideo || null,
    maskBlack: clip.maskBlack || null,
    maskGreen: clip.maskGreen || null,
    // 人物替换第 3 路参考视频：素材引用 + 忽略开关（走独立字段，不占 refIgnore 下标）
    extraVideo: clip.extraVideo || null,
    extraIgnore: Boolean(clip.extraIgnore),
    maskParams: clip.maskParams || null,
    refImages: (clip.refImages || []).filter(Boolean),
    refIgnore: Array.isArray(clip.refIgnore) ? clip.refIgnore : [],
    refImageIgnore: Array.isArray(clip.refImageIgnore) ? clip.refImageIgnore : [],
    prompt: clip.prompt || "",
    segmented: Boolean(clip.segmented),
    joinFrames: JOIN_FRAME_CHOICES.includes(Number(clip.joinFrames)) ? Number(clip.joinFrames) : null,
    segPrompts: Array.isArray(clip.segPrompts) ? clip.segPrompts.slice() : [],
    segActive: Math.max(1, Math.floor(Number(clip.segActive) || 1)),
    frames: Number(clip.frames) || null,
    startFrame: Number(clip.startFrame) || 0,
    segment: Number(clip.segment) || 1,
    results: clip.results || {},
    merged: clip.merged || {},
  };
}

function saveProject(node, clip, options = {}) {
  const name = projectName(node);
  if (!name) return;              // 还没建项目：第一次加原片时会自动建，见 ensureProject
  const state = ensureState(node);
  if (clip && state.clips.indexOf(clip) < 0) return;
  clearTimeout(projectSaves.get(node));
  const send = async () => {
    try {
      const data = await postJSON("/h3jianpu2/project", {
        action: "save",
        name,
        active: state.activeId || "",
        params: projectParams(node),
        // 下一个可用编号：后端只增不减，认领回来之后删片也不会把旧号发出去
        seq_next: Number(state.seqNext) || 0,
        clips: state.clips.map(clipPayload),
        archive: Boolean(options.archive),
      });
      // 第一次落盘时后端才给每张卡分配目录名，认领回来之后一直用它
      if (data?.ok && Array.isArray(data.dirs)) {
        for (const item of data.dirs) {
          const hit = state.clips.find((one) => one.id === item.id);
          if (hit && item.dir && hit.dir !== item.dir) hit.dir = item.dir;
        }
      }
      if (data?.ok && Number(data.seq_next) > 0) {
        state.seqNext = Math.max(Number(state.seqNext) || 1, Number(data.seq_next));
      }
    } catch (error) {
      // 项目文件写失败不该弹窗打断创作：下一次改动会再试一遍
      console.warn("[H3俭朴2] project.json 保存失败:", error);
    }
  };
  if (options.now) {
    send();
    return;
  }
  projectSaves.set(node, setTimeout(send, 800));
}

/**
 * 还没有项目就自动建一个。
 *
 * 直接拖原片进节点是最常见的用法，不该先逼用户去点「新建项目」。名字取原片名，
 * 撞了就加时间后缀 —— 绝不覆盖已有项目目录（后端 create 也会拒）。
 */
async function ensureProject(node, hint) {
  const state = ensureState(node);
  if (state.project?.name) return state.project.name;
  const base = String(hint || "项目").replace(/\.[^.]+$/, "") || "项目";
  const tried = [base, `${base}-${new Date().toISOString().slice(0, 10)}`];
  for (const name of tried) {
    try {
      const data = await postJSON("/h3jianpu2/project", { action: "create", name });
      if (data?.ok) {
        state.project = { name: data.project?.name || name, dir: data.project?.dir || "" };
        // 新项目的编号从 000001 起：别把上一个项目的 seqNext 带过来。
        state.seqNext = 1;
        return state.project.name;
      }
    } catch (error) {
      console.warn("[H3俭朴2] 自动建项目失败:", error);
      return "";
    }
  }
  toast("自动建项目失败：同名目录已经存在，请用「项目」页新建一个", "bad");
  return "";
}

/**
 * 扫磁盘把成片补回轨道：阶段目录里有什么文件就上什么。
 *
 * 口径就一条：磁盘是唯一事实。段号认文件名（clip_000NN_ / seg_00N_），
 * 认不出段号的文件不上轨道；同名已挂的按落盘时间决定刷不刷（putResult 的口径）。
 * 刷新（onNodeCreated / onConfigure）、切换原视频时各扫一遍，不做后台轮询。
 */
async function hydrateResults(node, options = {}) {
  const ui = node._jp2;
  if (!ui || typeof api.fetchApi !== "function") return 0;
  if (ui.promptId) return 0;                       // 正在跑：实时写入优先，别打架
  const now = Date.now();
  if (!options.force && now - (ui.hydratedAt || 0) < 4000) return 0;
  ui.hydratedAt = now;

  const state = ensureState(node);
  const targets = options.clip
    ? [options.clip]
    : state.clips.map((clip) => ({ clip, index: state.clips.indexOf(clip) }));
  let changed = 0;
  for (const { clip, index } of targets) {
    for (const stageKey of Object.keys(STAGES)) {
      let data = null;
      try {
        data = await postJSON("/h3jianpu2/stage-info", withScope(node, clip, {
          stage: stageKey,
          clip_index: index,
          clip_seq: Number(clip.seq) > 0 ? clampSeq(clip.seq) : index + 1,
          clip_id: clip.id || "",
          clip: { name: clip.name || clip.file?.name || "", file: clip.file || null },
        }));
      } catch (error) {
        continue;                                  // 后端还没重启 / 断线：跳过，下次再试
      }
      if (!data?.ok) continue;
      // 磁盘是唯一事实：这条轨道上「磁盘列表里没有的」记录一律撤掉，再补现有的。
      // 不按 subfolder 比对 —— 早期版本留下的记录指向 video/ 之类早就废弃的目录，
      // 卡上那张片子反正已经不在了，留着只会是一格 404 的黑卡。
      // 只有后端没给出目录（路径算不出来）时才不对账，免得异常回包把整条轨道清空。
      const dir = String(data.dir || "");
      if (dir) {
        const have = new Set((data.files || []).map((file) => String(file.name || "")));
        const before = clip.results[stageKey] || [];
        const kept = before.filter((old) => have.has(String(old.name || "")));
        if (kept.length !== before.length) {
          clip.results[stageKey] = kept;
          changed += 1;
        }
      }
      for (const file of data.files || []) {
        const segment = segmentFromName(file.name);
        if (!segment) continue;                    // 文件名认不出段号的不上轨道
        changed += putResult(clip, stageKey, {
          name: file.name,
          subfolder: data.dir || "",
          type: "output",
          mtime: Number(file.mtime) || 0,
          segment,
        });
      }
      // 合并片也按磁盘对账：合并结果/ 里的 merge_<stage>_<片名>.mp4。
      // 文件在、且比轨道上所有分段都新（= 合并之后没再动过任何一段）才上轨道；
      // 有分段比它新说明这条合并片内容过期，不恢复（重采后它保持消失，不用删文件）。
      const list = clip.results?.[stageKey] || [];
      if (data.merged?.name && list.length) {
        const newestSeg = Math.max(0, ...list.map((ref) => Number(ref.mtime) || 0));
        const cur = clip.merged?.[stageKey];
        if ((!cur || cur.name !== data.merged.name)
            && (Number(data.merged.mtime) || 0) >= newestSeg) {
          clip.merged = clip.merged || {};
          clip.merged[stageKey] = {
            name: data.merged.name,
            subfolder: data.merged.dir || "",
            type: "output",
            mtime: Number(data.merged.mtime) || 0,
            count: list.length,
            sources: list.map((ref) => ref.name),
          };
          changed += 1;
        }
      }
    }
  }
  if (changed) render(node);
  return changed;
}

/** 结果区里「某一阶段的第几段」那张卡片（重采定位、闪边、滚进视野都用它）。 */
function findCard(node, stageKey, segment) {
  const host = node._jp2?.results;
  if (!host) return null;
  return Array.from(host.querySelectorAll(".jp2-resitem"))
    .find((el) => el.dataset?.stage === stageKey && el.dataset?.seg === String(segment)) || null;
}

/**
 * 重采完成：那张卡片的红圈换成绿圈，5 秒后自己淡掉。
 *
 * 红/绿圈只在「重采」这一条路上用（跑全部段时没有具体指向哪一张）。
 * 圈是画在卡片边框上的，不挡画面也不改布局。
 */
function markRegenDone(node, stageKey, segment) {
  const ui = node?._jp2;
  if (!ui) return;
  ui.regen = null;
  ui.regenDone = { stage: stageKey, segment: Number(segment) || 1 };
  renderBoard(node);
  const card = findCard(node, stageKey, segment);
  try { card?.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (error) { /* 忽略 */ }
  clearTimeout(ui.regenTimer);
  ui.regenTimer = setTimeout(() => {
    if (node._jp2 !== ui) return;   // 节点被重建了就别去动新面板
    ui.regenDone = null;
    renderBoard(node);
  }, 5000);
}

/** 重采没成（失败/中断/提交被拒）：把红圈撤掉，别一直亮着像还在跑。 */
function clearRegen(node) {
  const ui = node?._jp2;
  if (!ui) return;
  clearTimeout(ui.regenTimer);
  if (!ui.regen && !ui.regenDone) return;
  ui.regen = null;
  ui.regenDone = null;
  renderBoard(node);
}

/**
 * 删掉结果轨道上的一张：先从记录里抹掉，再请后端把 output 里的文件也清掉。
 *
 * 只删眼前这一张，不动别的段、也不连带删二采 —— 那是「作废」的语义，
 * 和手动清理不是一回事。删除是本地动作，不需要弹窗确认（按钮本身要按两下）。
 */
/**
 * 清空这一段：把一采、二采的成片和合并片真从磁盘删掉，再清面板记录。
 *
 * 名单以磁盘为准（stage-info 点一次目录），再并上面板记录和合并片记录，按目录 + 文件名
 * 去重 —— 面板记录漏掉的孤儿文件也能一起清掉。原片、参考图、深度视频、提示词一律不动。
 * 删之前把数量和目录列出来问一句：这是真删，不进回收站。没东西可删时只清记录，不弹窗。
 */
async function clearClipFiles(node, clip, index) {
  if (node._jp2?.running || node._jp2?.promptId) {
    return setStatus(node, "正在跑，等这次跑完再清空", "err");
  }

  const files = new Map();
  const add = (name, subfolder) => {
    if (!name) return;
    const dir = subfolder || "";
    files.set(`${dir}/${name}`, { name, subfolder: dir });
  };
  const counts = [];
  const dirs = [];
  for (const stage of Object.values(STAGES)) {
    const panel = clip.results?.[stage.key] || [];
    let onDisk = null;
    let dir = "";
    try {
      const data = await postJSON("/h3jianpu2/stage-info", withScope(node, clip, {
        stage: stage.key,
        clip_index: index,
        clip_seq: Number(clip.seq) > 0 ? clampSeq(clip.seq) : index + 1,
        clip_id: clip.id || "",
        clip: { name: clip.name || clip.file?.name || "", file: clip.file || null },
      }));
      if (data?.ok && Array.isArray(data.files)) {
        onDisk = data.files;
        dir = String(data.dir || "");
      }
    } catch (error) {
      // 接口还没生效（改完没重启）：退回面板记录，该删的照样删
    }
    const count = onDisk ? onDisk.length : panel.length;
    if (count) counts.push(`${stage.label} ${count} 个`);
    if (dir) dirs.push(`output/${dir}`);
    (onDisk || []).forEach((item) => add(item.name, dir));
    panel.forEach((ref) => add(ref.name, ref.subfolder || dir));
  }
  for (const stage of Object.values(STAGES)) {
    const merged = clip.merged?.[stage.key];
    if (!merged) continue;
    counts.push(`${stage.label}合并片（${Number(merged.count) || 0} 段）`);
    add(merged.name, merged.subfolder || "");
    if (merged.subfolder) dirs.push(`output/${merged.subfolder}`);
  }

  // 缓存（接力 latent + 条件缓存）也在清空范围里：先问后端有多少，拼进确认框；
  // 接口还没生效（改完没重启）就按老样子只清成片，缓存等下次。
  let cacheCount = null;
  try {
    const data = await postJSON("/h3jianpu2/cache-clear", withScope(node, clip, {
      dry: true, clip_index: index, clip_id: clip.id || "",
      clip: { name: clip.name || clip.file?.name || "", file: clip.file || null },
    }));
    if (data?.ok) cacheCount = (Number(data.latent) || 0) + (Number(data.condition) || 0);
  } catch (error) { /* 接口还没生效 */ }
  if (cacheCount) counts.push(`缓存 ${cacheCount} 个`);

  if (!counts.length) {
    clip.results = {};
    delete clip.merged;
    node._jp2?.render?.();
    return setStatus(node, `第 ${index + 1} 段还没有结果，记录已清空`, "ok");
  }

  const lines = [
    `第 ${index + 1} 段「${clip.name || clip.file?.name || "原片"}」有：${counts.join("、")}。`,
    "",
    "清空会把这些文件连同这张原片的缓存（接力 latent、条件缓存）从磁盘删掉，不进回收站；原片、参考图、提示词都保留。",
  ];
  [...new Set(dirs)].forEach((dir) => lines.push(`目录：${dir}`));
  lines.push("", "确定清空？");
  if (!window.confirm(lines.join("\n"))) {
    return setStatus(node, "已取消，没有删任何文件", "ok");
  }

  let removed = 0;
  const failed = [];
  for (const ref of files.values()) {
    try {
      const data = await postJSON("/h3jianpu2/delete", {
        name: ref.name, subfolder: ref.subfolder, type: "output",
      });
      if (!data?.ok) failed.push(`${ref.name}：${data?.error || "未知原因"}`);
      else if (data.removed) removed += 1;
    } catch (error) {
      failed.push(`${ref.name}：${error?.message || error}`);
    }
  }

  // 缓存一起清：接力 latent + 条件缓存
  try {
    const data = await postJSON("/h3jianpu2/cache-clear", withScope(node, clip, {
      clip_index: index, clip_id: clip.id || "",
      clip: { name: clip.name || clip.file?.name || "", file: clip.file || null },
    }));
    if (!data?.ok) failed.push(`缓存：${data?.error || "未知原因"}`);
    else removed += (Number(data.removed) || 0) + (Number(data.condition) || 0);
  } catch (error) {
    failed.push(`缓存：${error?.message || error}`);
  }

  clip.results = {};
  delete clip.merged;
  node._jp2?.render?.();
  if (failed.length) {
    console.warn("[H3俭朴2] 清空时没删掉的文件:", failed);
    return setStatus(node, `第 ${index + 1} 段记录已清空，但有 ${failed.length} 个文件没删掉（见控制台）`, "err");
  }
  setStatus(node, `第 ${index + 1} 段已清空，删了 ${removed} 个文件`, "ok");
}

async function removeResult(node, clip, stage, ref) {
  const seg = Number(ref.segment) || 1;
  clip.results = clip.results || {};
  clip.results[stage.key] = (clip.results[stage.key] || [])
    .filter((item) => item.name !== ref.name);
  renderBoard(node);
  saveProject(node, clip, { now: true });

  const running = Boolean(node._jp2?.promptId);
  setStatus(node, running
    ? `${stage.label} 第 ${seg} 段已从轨道移除（正在跑，跑完可能又出现）`
    : `${stage.label} 第 ${seg} 段已删除`, "ok");

  try {
    const data = await postJSON("/h3jianpu2/delete", {
      name: ref.name, subfolder: ref.subfolder || "", type: ref.type || "output",
    });
    if (!data.ok) {
      console.warn("[H3俭朴2] 文件没删掉:", data);
      setStatus(node, `${stage.label} 第 ${seg} 段记录已删除，但文件没删掉：${data.error || "未知原因"}`, "err");
    } else if (!data.removed) {
      setStatus(node, `${stage.label} 第 ${seg} 段记录已删除（文件本来就不在了）`, "ok");
    }
  } catch (error) {
    console.warn("[H3俭朴2] 删除文件失败（记录已删除）:", error);
    setStatus(node, `${stage.label} 第 ${seg} 段记录已删除，文件删除请求失败（见控制台）`, "err");
  }
}

/** 删合并片：只动 clip.merged 的记录和合并结果目录里的文件，分段成片一概不碰。 */
async function removeMerged(node, clip, stage, ref) {
  if (clip.merged?.[stage.key]?.name === ref.name) delete clip.merged[stage.key];
  renderBoard(node);
  saveProject(node, clip, { now: true });
  setStatus(node, `${stage.label}的合并片已删除（分段不受影响）`, "ok");
  try {
    const data = await postJSON("/h3jianpu2/delete", {
      name: ref.name, subfolder: ref.subfolder || "", type: ref.type || "output",
    });
    if (!data?.ok) {
      console.warn("[H3俭朴2] 合并片文件没删掉:", data);
      setStatus(node, `${stage.label}合并片记录已删除，但文件没删掉：${data?.error || "未知原因"}`, "err");
    }
  } catch (error) {
    console.warn("[H3俭朴2] 删除合并片文件失败（记录已删除）:", error);
    setStatus(node, `${stage.label}合并片记录已删除，文件删除请求失败（见控制台）`, "err");
  }
}

/**
 * 把这一阶段轨道上的片段按段号接成一条完整视频（后端 ffmpeg concat）。
 *
 * 结果落在 output 里（同一阶段固定一个文件名，重合并覆盖同名文件），
 * 合并片记在 clip.merged[stage] 上：关掉面板再打开，点那颗「合并片」还能回看。
 */
async function mergeStage(node, clip, stage, opts = {}) {
  const quiet = !!opts.quiet;   // 批量自动合并：不弹预览、不刷 DOM、不各自存盘
  const ui = node._jp2;
  if (!quiet && (ui?.running || ui?.promptId)) return setStatus(node, "正在跑，跑完再合并", "err");
  const list = (clip.results?.[stage.key] || []).slice()
    .sort((a, b) => (Number(a.segment) || 0) - (Number(b.segment) || 0));
  if (list.length < 1) {
    if (!quiet) setStatus(node, "没有可合并的片段", "err");
    return { ok: false, error: "没有可合并的片段" };
  }
  if (ui?.merging) return { ok: false, error: "正在合并" };
  if (ui) ui.merging = stage.key;
  if (!quiet) setStatus(node, list.length === 1
    ? `${stage.label} 合并 1 段中…（拷贝+改名）`
    : `${stage.label} 合并 ${list.length} 段中…（ffmpeg 直拷，通常一两秒）`, "run");

  try {
    // 原声起点：取合并列表里最小段号在原片里的起始帧。中间缺段不管，起点只看最小段；
    // list 已按 segment 排好序，所以 list[0] 就是最小段。用现成的分段公式，不另造口径。
    const minSeg = Math.max(1, Math.floor(Number(list[0]?.segment) || 1));
    const audioStartFrame = segmentStartFrame(node, clip, minSeg);
    const _tFetch = performance.now();
    console.log("[H3俭朴2][merge] 前端发出合并请求 段数=%d source=%o audioStartFrame=%d",
      list.length, clip.file, audioStartFrame);
    const data = await postJSON("/h3jianpu2/merge", withScope(node, clip, {
      stage: stage.key,
      clip_id: clip.id,
      clip_name: clip.file?.name || clip.name || "",
      // 合并片开头的序号用稳定编号 seq（删片不变）；和 stage-info 对账同一口径
      clip_seq: Number(clip.seq) > 0
        ? clampSeq(clip.seq)
        : clampSeq((ensureState(node).clips || []).indexOf(clip) + 1),
      items: list.map((ref) => ({ name: ref.name, subfolder: ref.subfolder || "" })),
      // 原声替换：源用原片 input ref，起点用最小段起始帧；后端据此取一条连续原声
      source: clip.file || null,
      audio_start_frame: audioStartFrame,
    }));
    console.log("[H3俭朴2][merge] 前端收到响应 耗时=%dms ok=%o", Math.round(performance.now() - _tFetch), data.ok);
    if (!data.ok) {
      console.error("[H3俭朴2] 合并失败:", data);
      if (!quiet) setStatus(node, `合并失败：${data.error || "未知错误"}`, "err");
      return { ok: false, error: data.error || "未知错误" };
    }
    clip.merged = clip.merged || {};
    // 记住拼的是哪几张（文件名）和各段段号：以后轨道变了，这条合并片就对不上，不显示
    // 老后端不回 mtime 就拿当前时间顶上：同名合并片被覆盖过，URL 必须换版本号
    clip.merged[stage.key] = {
      ...data.video,
      mtime: Number(data.video?.mtime) || Date.now() / 1000,
      count: Number(data.count) || list.length,
      sources: list.map((ref) => ref.name),
      segments: list.map((ref) => Number(ref.segment) || 0),
    };
    if (!quiet) {
      setStatus(node, `${stage.label} 合并完成 · ${data.count} 段 · 已打开成片`, "ok");
      renderBoard(node);
      saveProject(node, clip, { now: true });
      openPreview(clip.merged[stage.key], "video", `${stage.label} · 合并 ${data.count} 段`);
    }
    return { ok: true, count: Number(data.count) || list.length, video: clip.merged[stage.key] };
  } catch (error) {
    console.error("[H3俭朴2][merge] 前端合并异常 耗时=%dms error=%o",
      Math.round(performance.now() - _tFetch), error);
    if (!quiet) setStatus(node, `合并出错：${error}`, "err");
    console.error("[H3俭朴2] 合并出错:", error);
    return { ok: false, error: String(error) };
  } finally {
    if (ui) ui.merging = null;
  }
}

/**
 * 等这次提交跑完。
 *
 * 工作流的循环是服务端递归展开的：一次提交会连着跑好几段，每段落盘一个文件。
 * 所以进度不能等 /history（它只在整条 prompt 结束后才有条目，而且只留最后一次的
 * ui 结果），要在运行期间就按保存前缀反复回磁盘点名 —— 每多出一个文件就立刻摊到
 * 结果区，不用等全部段跑完。
 */
async function watchRun(node, promptId, clip, stageKey, data, run) {
  const stage = STAGES[stageKey];
  const saveId = (data.outs || {})[stageKey];
  const prefix = (data.prefixes || {})[stageKey];
  const started = Date.now();
  if (node._jp2) {
    // 队列已经放行，从这里开始计时；状态栏那句由 paintNow 统一拼
    node._jp2.runStageLabel = stage.label;
    node._jp2.runStarted = started;
    paintNow(node);
  }
  let shown = 0;
  // 提交前就躺在同一前缀下的旧成片不算这一轮的。重采时最容易踩到：上一轮刚出的文件
  // 还在 1 秒宽容窗口里，会被当成「这次重采的这一段」，替换就换错了格。
  // 后端在提交那一瞬间把基线名字给了（老后端没有就退回只看时间）。
  // 例外：基线里同名、但落盘时间晚于提交时刻的，是这一轮重写出来的新文件（重跑
  // 没清目录的场景），要算数——不然最后一段撞上轮询缝隙时连兜底都捞不回来。
  const baseline = new Set(((data.baseline || {})[stageKey] || []).map((name) => String(name)));
  const freshOnly = (items) => (baseline.size
    ? items.filter((item) => !baseline.has(item.name)
      || (Number(item.mtime) || 0) > started / 1000 + 1)
    : items);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const elapsed = Math.round((Date.now() - started) / 1000);

    // 先点名：循环里已经存下来的段，边跑边显示
    const fromDisk = freshOnly(await listOutputs(prefix, started / 1000));
    if (fromDisk.length !== shown) {
      shown = fromDisk.length;
      rememberResults(node, clip, stageKey, fromDisk, run);
    }
    // 「现在跑到第几段」也以磁盘为准：落下来 N 个文件 = 前 N 段已经跑完，
    // 正在跑的是第 N+1 段。数循环节点的执行次数会翻好几倍（见 executing 回调里的注释）。
    // 接续跑目录里还压着前面的段，按起点段号把偏移补上，状态栏才能说出真段号。
    if (node._jp2) {
      const fromBase = run?.scope === "from" ? Math.max(0, Number(run.segment) - 1) : 0;
      node._jp2.segmentsDone = fromBase + fromDisk.length;
    }
    // 步预览落盘由独立 CPU 进程做，可能晚于采样帧推送；轮询顺手刷一次缩略图
    refreshStepPreviewTile(node);

    let entry = null;
    try {
      const response = await api.fetchApi(`/history/${promptId}`);
      if (response.status === 200) entry = (await response.json())?.[promptId] || null;
    } catch (error) {
      /* 单次轮询失败不算失败，下一轮再看 */
    }

    if (entry) {
      if ((entry.status || {}).status_str === "error") {
        // 点「中断」也会走到这里：已经存下来的段照样算数，别当失败清掉
        const cut = /interrupt/i.test(JSON.stringify(entry.status?.messages || ""));
        console.error("[H3俭朴2] 运行" + (cut ? "被中断" : "失败") + ":", entry);
        return { ok: false, interrupted: cut, videos: fromDisk, elapsed };
      }
      // 跑完了，最后强制点名一次：末段可能刚好在上一轮点名的 2 秒守卫窗口里落盘，
      // 而它在 prompt 里就是最后一步——history 一出现循环就到头了，不补这一枪会丢段。
      const final = freshOnly(await listOutputs(prefix, started / 1000, true));
      const videos = mergeVideos(final, fromDisk, collectVideos(entry, saveId));
      rememberResults(node, clip, stageKey, videos, run);
      console.log(`[H3俭朴2] ${stage.label} 完成，${videos.length} 个成片，用时 ${elapsed}s`, videos);
      return { ok: true, videos, elapsed };
    }

    // 这一轮轮询只负责「计时跟着走」，不写文案：文案统一由 paintNow 拼，
    // 否则每 2.5 秒就会把「采样画面 第 3/4 步」盖掉一次，看着像在闪。
    paintNow(node);
  }
}

/** 按保存前缀回磁盘点名：循环里每段都会存一个文件，同前缀自动加 _00001_ 计数。
 *  force=true 用于跑批结束后的最终点名：prompt 已结束，文件必定写完，后端会
 *  绕过「落盘不足 2 秒」守卫，把最后一段捞回来。 */
async function listOutputs(prefix, since, force) {
  if (!prefix) return [];
  try {
    const data = await postJSON("/h3jianpu2/outputs", {
      prefix,
      since: Number(since) || 0,
      ...(force ? { force: 1 } : {}),
    });
    return (data.files?.all || []).map((item) => videoRef({ ...item, filename: item.name }));
  } catch (error) {
    console.warn("[H3俭朴2] 清点成片失败:", error);
    return [];
  }
}

function mergeVideos(...groups) {
  const seen = new Set();
  const out = [];
  for (const group of groups) {
    for (const item of group || []) {
      if (!item?.name || seen.has(item.name)) continue;
      seen.add(item.name);
      out.push(item);
    }
  }
  return out;
}

function runBar(node) {
  const bar = mk("div", "jp2-runbar");

  const buttons = [];
  for (const stage of Object.values(STAGES)) {
    const button = mk("button", "jp2-run" + (stage.key === "second" ? " jp2-run2" : ""),
      `\u25b6 ${stage.label}`);
    button.type = "button";
    button.title = `${stage.label}：${stage.hint}`;
    button.addEventListener("click", () => {
      // Tela 模式统一走 runStage（内部再分一采 / 二采拦截），不走分段循环
      if (modeOf(node) === "动作迁移" && wfEngine?.motion === "tela") {
        runStage(node, stage.key);
        return;
      }
      // 分段模式下一采按段依次跑（每段自己的提示词）；二采仍是工作流内部循环
      const active = activeClipOf(node)?.clip;
      if (stage.key === "first" && active?.segmented) {
        runSegmented(node, stage.key);
      } else {
        runStage(node, stage.key);
      }
    });
    buttons.push(button);
  }

  // 「继续跑」搬到了成片轨道右端（一采/二采各一格）；「试算」没用，删了。

  // 循环一次提交跑到底，要停只能真中断（已经存下的段不会丢）
  const stop = mk("button", "jp2-dry jp2-stop", "\u25a0 中断");
  stop.type = "button";
  stop.title = "中断这次运行；已经存下来的分段成片会留在结果区";
  stop.style.display = "none";
  stop.addEventListener("click", async () => {
    // 中断请求写到共享运行态：切走工作流后循环握着旧节点、按钮却在新节点上，
    // 只有放进共享对象，循环才读得到「用户要停」。这是全部二采能被中途叫停的关键。
    const ui = node._jp2;
    if (ui) ui.stopRequested = true;
    setStatus(node, "正在中断…", "err");
    try {
      await api.fetchApi("/interrupt", { method: "POST" });
    } catch (error) {
      console.error("[H3俭朴2] 中断失败:", error);
    }
  });

  // 状态区只有一行：一采 · 运行中 1:28 · 第 2 段 · 采样画面 第 3/4 步
  // （原来上面还挂着一颗「大字」空 div，从来没人写它，2026-12-01 去掉）
  const statusBox = mk("div", "jp2-statusbox");
  const status = mk("span", "jp2-status", RUN_IDLE);
  statusBox.append(status);

  bar.append(...buttons, stop, statusBox);
  node._jp2Parts = { bar, run: buttons[0], stageBtns: buttons, status, stop };
  return bar;
}

/** 参数行：玩法独占一行 + 高级设置按钮；一采 / 二采 / 画幅 / 单段帧数两列排在下面。 */
function paramsRow(node) {
  const row = mk("div", "jp2-params");

  // 玩法切换（动作迁移 / 人物替换）：值存在 node 的 mode widget 里，随工作流保存。
  // 切换只换「跑哪套约束 + 哪套底层工作流」，一采/二采按钮和其余参数都不变。
  const modeLine = mk("div", "jp2-modeline");
  const modeWrap = mk("label", "jp2-param");
  modeWrap.appendChild(mk("span", null, "玩法"));
  const modeSelect = mk("select");
  modeSelect.dataset.param = "mode";
  modeSelect.title = "选玩法：动作迁移 / 人物替换。各自有独立的一采/二采约束与底层工作流";
  for (const mode of GAME_MODES) {
    const option = mk("option", null, mode);
    option.value = mode;
    modeSelect.appendChild(option);
  }
  modeSelect.value = modeOf(node);
  modeSelect.addEventListener("change", () => {
    setWidgetValue(node, "mode", modeSelect.value);
    // 玩法变了：第 2 路槽位的显示名（深度视频 / 遮罩视频）要跟着换，重画编辑区
    renderBoard(node);
    const cur = currentClip(node);
    if (cur) saveProject(node, cur);
  });
  modeWrap.appendChild(modeSelect);
  modeLine.appendChild(modeWrap);

  const advBtn = mk("button", "jp2-advbtn", "高级设置");
  advBtn.type = "button";
  advBtn.dataset.act = "advanced";
  advBtn.title = "接续帧数量 / 参考视频分辨率 / 末端不加噪声（工作流有对应参数时才写入 API）";
  advBtn.addEventListener("pointerdown", (event) => event.stopPropagation());
  advBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openAdvanced(node);
  });
  modeLine.appendChild(advBtn);
  row.appendChild(modeLine);

  // 剩下 4 个参数：两列排布
  const grid = mk("div", "jp2-paramgrid");

  const num = (label, name, unit, step, min, max) => {
    const wrap = mk("label", "jp2-param");
    wrap.appendChild(mk("span", null, label));
    const input = mk("input");
    input.type = "number";
    input.step = String(step);
    input.min = String(min);
    input.max = String(max);
    input.dataset.param = name;
    input.value = formatParam(name, numberValue(node, name, 0));
    // 分辨率有硬上限：填超了会被夹回 2.00，先说明一句，别让人以为输入没生效
    if (name.endsWith("_megapixels")) {
      input.title = `分辨率 ${min.toFixed(2)} ~ ${max.toFixed(2)}MP，超过 ${max.toFixed(2)}MP 按上限计`;
    }
    input.addEventListener("change", () => {
      const raw = Number(input.value);
      if (!Number.isFinite(raw)) { input.value = formatParam(name, numberValue(node, name, 0)); return; }
      const clamped = Math.min(max, Math.max(min, raw));
      const rounded = name === "segment_frames"
        ? Math.round(clamped) : Math.round(clamped * 100) / 100;
      setWidgetValue(node, name, rounded);
      input.value = formatParam(name, rounded);
      refreshSummary(node);
      const cur = currentClip(node);
      if (cur) saveProject(node, cur);
    });
    wrap.appendChild(input);
    if (unit) wrap.appendChild(mk("span", "jp2-unit", unit));
    return wrap;
  };

  grid.appendChild(num("一采", "first_megapixels", "MP", 0.05, MP_MIN, MP_MAX));
  grid.appendChild(num("二采", "second_megapixels", "MP", 0.05, MP_MIN, MP_MAX));

  const ratioWrap = mk("label", "jp2-param");
  ratioWrap.appendChild(mk("span", null, "画幅"));
  const select = mk("select");
  select.dataset.param = "aspect_ratio";
  for (const ratio of ASPECT_RATIOS) {
    const option = mk("option", null, ratio);
    option.value = ratio;
    select.appendChild(option);
  }
  // 画布上可能存着旧版的短比值（如 "9:16"），按数值就近落到原生 8 个里
  select.value = currentAspect(node);
  select.addEventListener("change", () => {
    setWidgetValue(node, "aspect_ratio", select.value);
    refreshSummary(node);
    const cur = currentClip(node);
    if (cur) saveProject(node, cur);
  });
  ratioWrap.appendChild(select);
  grid.appendChild(ratioWrap);

  grid.appendChild(framesStepper(node));
  row.appendChild(grid);
  return row;
}

/**
 * 高级设置面板：三个参数，值存 node state.advanced，随工作流保存。
 * 这里只做 UI 与取值；「工作流里有对应参数才写进 API」的注入逻辑等约束定义后再接。
 * 复用预览的遮罩层，点空白 / Esc / 完成都关掉（和 chooseDialog 一套）。
 */
function openAdvanced(node) {
  const state = ensureState(node);
  const mask = mk("div", "jp2-viewer");
  const box = mk("div", "jp2-choice-box jp2-advbox");

  let done = false;
  const spBefore = state.advanced.stepPreview;
  const finish = () => {
    if (done) return;
    done = true;
    document.removeEventListener("keydown", onKey);
    mask.remove();
    // 步预览开关变了要重画成片栏：关掉后旧 latest.mp4 卡片立刻隐藏，开回来再探测
    if (state.advanced.stepPreview !== spBefore) render(node);
  };
  function onKey(event) { if (event.key === "Escape") finish(); }

  box.appendChild(mk("div", "jp2-choice-title", "高级设置"));
  box.appendChild(mk("div", "jp2-advhint",
    "工作流里有对应参数时才写入，没有就跳过、照常运行。"));

  // 接续帧数量：离散档位下拉
  const joinWrap = mk("label", "jp2-field");
  joinWrap.appendChild(mk("span", "jp2-field-label", "接续帧数量"));
  const joinSel = mk("select", "jp2-input");
  for (const value of JOIN_FRAME_CHOICES) {
    const option = mk("option", null, String(value));
    option.value = String(value);
    joinSel.appendChild(option);
  }
  joinSel.value = String(state.advanced.joinFrames);
  joinSel.addEventListener("change", () => {
    state.advanced.joinFrames = Number(joinSel.value) || ADV_DEFAULTS.joinFrames;
  });
  joinWrap.appendChild(joinSel);
  box.appendChild(joinWrap);

  // 参考视频分辨率：0.1~2.0
  const mpWrap = mk("label", "jp2-field");
  mpWrap.appendChild(mk("span", "jp2-field-label", "参考视频分辨率（MP）"));
  const mpInput = mk("input", "jp2-input");
  mpInput.type = "number";
  mpInput.step = "0.1";
  mpInput.min = String(REF_VIDEO_MP_MIN);
  mpInput.max = String(REF_VIDEO_MP_MAX);
  mpInput.value = state.advanced.refVideoMP.toFixed(2);
  const commitMp = () => {
    const raw = Number(mpInput.value);
    const value = Number.isFinite(raw)
      ? Math.min(REF_VIDEO_MP_MAX, Math.max(REF_VIDEO_MP_MIN, Math.round(raw * 100) / 100))
      : state.advanced.refVideoMP;
    state.advanced.refVideoMP = value;
    mpInput.value = value.toFixed(2);
  };
  mpInput.addEventListener("change", commitMp);
  mpInput.addEventListener("blur", commitMp);
  mpWrap.appendChild(mpInput);
  box.appendChild(mpWrap);

  // 末端不加噪声：分段跑最后一段旁路加噪节点，默认开启。
  // 只影响分段跑；整批/重采/接续保持原样。
  const tailWrap = mk("label", "jp2-field jp2-advcheck");
  const tailLabel = mk("span", "jp2-field-label", "末端不加噪声");
  const tailBox = mk("input", "jp2-checkbox");
  tailBox.type = "checkbox";
  tailBox.checked = state.advanced.tailNoNoise !== false;
  tailBox.addEventListener("change", () => {
    state.advanced.tailNoNoise = tailBox.checked;
  });
  tailWrap.appendChild(tailBox);
  tailWrap.appendChild(tailLabel);
  box.appendChild(tailWrap);

  // 步预览开关：开 = 现在这套（TAEHV int8 解整段并落盘 latest.mp4，卡片可对比）；
  // 关 = 回到原来的 taeh3.safetensors（2D TinyVAE）即时预览，不落盘也不出卡片。
  const spWrap = mk("label", "jp2-field jp2-advcheck");
  spWrap.title = "开启：每步解出精确帧数并落盘 cache/步预览/latest.mp4；关闭：回到旧版 taeh3.safetensors 即时预览";
  const spLabel = mk("span", "jp2-field-label", "开启步预览");
  const spBox = mk("input", "jp2-checkbox");
  spBox.type = "checkbox";
  spBox.checked = state.advanced.stepPreview !== false;
  spBox.addEventListener("change", () => {
    state.advanced.stepPreview = spBox.checked;
  });
  spWrap.appendChild(spBox);
  spWrap.appendChild(spLabel);
  box.appendChild(spWrap);

  // 步预览分辨率：百万像素（MP），和采样分辨率（参考视频分辨率 MP）同口径，范围 0.1~0.6、默认 0.4；
  // 帧数不变，只是输出画面按目标 MP 缩小
  const spMpWrap = mk("label", "jp2-field");
  spMpWrap.appendChild(mk("span", "jp2-field-label", "步预览分辨率（MP）"));
  const spMpInput = mk("input", "jp2-input");
  spMpInput.type = "number";
  spMpInput.step = "0.05";
  spMpInput.min = String(STEP_PREVIEW_MP_MIN);
  spMpInput.max = String(STEP_PREVIEW_MP_MAX);
  spMpInput.title = "步预览的百万像素，和采样分辨率同口径（0.1~0.6MP）。越小解码越快，帧数不变；默认 0.4";
  spMpInput.value = state.advanced.stepPreviewMP.toFixed(2);
  const commitSpMp = () => {
    const raw = Number(spMpInput.value);
    const value = Number.isFinite(raw)
      ? Math.min(STEP_PREVIEW_MP_MAX,
        Math.max(STEP_PREVIEW_MP_MIN, Math.round(raw * 100) / 100))
      : state.advanced.stepPreviewMP;
    state.advanced.stepPreviewMP = value;
    spMpInput.value = value.toFixed(2);
  };
  spMpInput.addEventListener("change", commitSpMp);
  spMpInput.addEventListener("blur", commitSpMp);
  spMpWrap.appendChild(spMpInput);
  box.appendChild(spMpWrap);

  // 步预览模式：CPU（独立进程，默认） / GPU（主进程内解码，不单独起进程，占显存）
  const spDevWrap = mk("label", "jp2-field");
  spDevWrap.appendChild(mk("span", "jp2-field-label", "步预览模式"));
  const spDevSel = mk("select", "jp2-input");
  for (const [value, label] of STEP_PREVIEW_DEVICES) {
    const option = mk("option", null, label);
    option.value = value;
    spDevSel.appendChild(option);
  }
  spDevSel.value = state.advanced.stepPreviewDevice === "gpu" ? "gpu" : "cpu";
  spDevSel.addEventListener("change", () => {
    state.advanced.stepPreviewDevice = spDevSel.value === "gpu" ? "gpu" : "cpu";
  });
  spDevWrap.appendChild(spDevSel);
  box.appendChild(spDevWrap);

  const doneBtn = mk("button", "jp2-choice-btn", "完成");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", finish);
  box.appendChild(doneBtn);

  mask.appendChild(box);
  // 点遮罩空白处不关闭：这个面板是「填完点完成」的确认式弹窗，不是随手取消的浮层。
  // 只有「完成」按钮（和 Esc）能关，避免误点到旁边把填了一半的设置丢掉。
  document.body.appendChild(mask);
  document.addEventListener("keydown", onKey);
}

/**
 * 「对比」摆法：结果卡片上点对比时，原片和替换片怎么摆。
 *
 * 放在结果区最上面（一采上面），而不是参数行 —— 要用它的是结果区那排卡片，
 * 就近选，不用再回头看上面的参数。选择记在节点属性里，重开工作流还在。
 */
function compareDirPicker(node, compact) {
  const wrap = mk("label", "jp2-param" + (compact ? " jp2-param-sm" : ""));
  wrap.appendChild(mk("span", null, "对比"));
  const select = mk("select");
  select.dataset.param = "compare_dir";
  select.title = "点结果卡片上的「对比」时，原片和替换片怎么摆（左右并排 / 上下叠放）";
  for (const [value, text] of COMPARE_DIRS) {
    const option = mk("option", null, text);
    option.value = value;
    select.appendChild(option);
  }
  select.value = ensureState(node).compareDir;
  select.addEventListener("change", () => {
    ensureState(node).compareDir = select.value === "tb" ? "tb" : "lr";
  });
  wrap.appendChild(select);
  return wrap;
}

/** 浮层里 ⇄ 切换后，把结果区那个下拉的显示同步过来（避免两处显示不一致）。 */
function syncCompareDir(node) {
  const host = node._jp2?.results;
  if (!host || typeof host.querySelectorAll !== "function") return;
  const dir = ensureState(node).compareDir === "tb" ? "tb" : "lr";
  for (const el of host.querySelectorAll("[data-param='compare_dir']") || []) {
    el.value = dir;
  }
}

/** 每个节点的帧数步进「重绘」函数，避免为了改三个元素去查 DOM。 */
const framePainters = new WeakMap();

function paintFrames(node) {
  framePainters.get(node)?.();
}

/**
 * 单段帧数：档位只能是 17n+5，加减各走 17 帧（90 ↔ 107 ↔ 73）。
 * 数值同时写回隐藏的 segment_frames widget，后端拿到的就是它。
 */
function framesStepper(node) {
  const wrap = mk("div", "jp2-param");
  wrap.appendChild(mk("span", null, "单段"));

  const group = mk("div", "jp2-stepper");
  const minus = mk("button", "jp2-step", "\u2212");
  minus.type = "button";
  minus.title = `减 ${FRAME_STEP} 帧`;
  const value = mk("span", "jp2-stepval");
  value.dataset.param = "segment_frames";
  const plus = mk("button", "jp2-step", "+");
  plus.type = "button";
  plus.title = `加 ${FRAME_STEP} 帧`;

  const paint = () => {
    const frames = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
    value.textContent = String(frames);
    minus.disabled = frames <= FRAME_MIN;
    plus.disabled = frames >= FRAME_MAX;
  };

  const step = (delta) => {
    const base = snapFrames(numberValue(node, "segment_frames", FRAME_DEFAULT));
    const next = Math.min(FRAME_MAX, Math.max(FRAME_MIN, base + delta * FRAME_STEP));
    setWidgetValue(node, "segment_frames", next);
    paint();
    refreshSummary(node);
    const cur = currentClip(node);
    if (cur) saveProject(node, cur);
  };
  minus.addEventListener("click", (event) => { event.preventDefault(); step(-1); });
  plus.addEventListener("click", (event) => { event.preventDefault(); step(1); });

  group.append(minus, value, plus);
  wrap.appendChild(group);
  wrap.appendChild(mk("span", "jp2-unit", "帧"));

  framePainters.set(node, paint);
  paint();
  return wrap;
}

/** 面板显示格式：分辨率两位小数，帧数整数。 */
function formatParam(name, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0";
  return name === "segment_frames" ? String(Math.round(num)) : num.toFixed(2);
}

function syncParams(node) {
  const ui = node._jp2;
  if (!ui) return;
  // 老工作流里可能存着 81 这种非 17n+5 的值，载入时顺手归一
  const frames = numberValue(node, "segment_frames", FRAME_DEFAULT);
  const snapped = snapFrames(frames);
  if (snapped !== frames) setWidgetValue(node, "segment_frames", snapped);
  // 分辨率同理：以前上限是 4MP / 8MP，存下来的大值载入时夹回 2.0MP
  for (const name of ["first_megapixels", "second_megapixels"]) {
    const value = numberValue(node, name, null);
    if (value === null) continue;
    const clamped = clampMegapixels(value);
    if (clamped !== value) setWidgetValue(node, name, Math.round(clamped * 100) / 100);
  }
  // 归一之后再刷 DOM，输入框里显示的就是夹过之后的值
  for (const input of ui.root.querySelectorAll("[data-param]")) {
    const widget = widgetOf(node, input.dataset.param);
    if (!widget) continue;
    if (input.tagName === "SELECT") input.value = String(widget.value);
    else if (input.tagName === "INPUT") input.value = formatParam(input.dataset.param, widget.value);
  }
  paintFrames(node);
}

/** 中间编辑区按内容长高，不给自己留滚动条。
 *
 * 面板总高是固定的，轨道 / 参数 / 结果区（含 300px 大预览）/ 运行条都是定高，
 * 留给编辑区的就是剩下的那点地方。一采、二采两个提示词框放进来常常差几十像素，
 * 编辑区就自己滚起来了 —— 看起来就是「二采被切掉一半，右边一条滚动条」。
 *
 * 这里量一下差多少，把面板（连同节点）长这么多，别的块一动不动。只长不缩，
 * 免得切换段时面板一伸一缩地跳。
 */
function fitEditor(node) {
  const ui = node?._jp2;
  const editor = ui?.editor;
  const fields = editor?.firstElementChild;
  if (!editor || !fields || !ui.root) return;
  // 量字段那一叠：它被压扁时，提示词框（min-height 70）会溢出，差值就是要补的高度
  const over = fields.scrollHeight - fields.clientHeight;
  if (!(over > 1)) return;
  const now = Number(node._jp2Height) || UI_HEIGHT;
  // 上次长过了、差值一点没变，说明高度没生效（widget 没跟着长）—— 再往上堆就是死循环
  const last = node._jp2Fit;
  if (last && last.over === over && last.h === now) return;
  const next = Math.min(MAX_UI_HEIGHT, now + Math.ceil(over) + EDITOR_SLACK);
  if (next <= now + 1) return;      // 已经到上限，再长也没用
  node._jp2Fit = { over, h: next };
  node._jp2Height = next;
  ui.root.style.height = next + "px";
  node.setSize([node.size?.[0] || MIN_WIDTH, Math.max(node.size?.[1] || 0, next + 40)]);
}

function render(node) {
  const ui = node._jp2;
  if (!ui) return;
  const state = ensureState(node);

  // 只要轨道上有原片，就一定保持一张是选中的（载入老工作流 / 删掉最后一张后也不会留空）。
  // 没选中时编辑器只剩一句提示 + 一大片空白，看着像面板塌了。
  if (state.clips.length && !state.clips.some((c) => c.id === state.activeId)) {
    state.activeId = state.clips[0].id;
  }

  ui.scroller.replaceChildren();
  state.clips.forEach((clip, i) => ui.scroller.appendChild(clipCard(node, clip, i)));
  ui.scroller.appendChild(addCard(node));

  renderBoard(node);
}

/**
 * 只重画「当前这一段」的编辑区 + 结果区 + 顶部摘要，轨道上的卡片一张都不动。
 *
 * 忽略开关、换深度 / 遮罩视频、加删参考图这类只影响这一段的操作走这里：
 * 原来一律 render()，28 段的项目点一下忽略就要重建 28 张卡（每张还要取一帧缩略图），
 * 滚动位置、hover 状态、正在输入的光标全跟着闪。
 */
function renderBoard(node) {
  const ui = node._jp2;
  if (!ui) return;
  const state = ensureState(node);
  const active = state.clips.find((c) => c.id === state.activeId);

  refreshProjectBar(node);
  ui.summary.textContent = summaryText(node, active);
  ensureClipFrames(node, active);

  ui.editor.replaceChildren();
  if (active) {
    ui.editor.appendChild(editorFor(node, active));
  } else {
    ui.editor.appendChild(mk("div", "jp2-hint", state.clips.length
      ? "点击上方任意原片，设置它的深度视频、参考图和提示词"
      : "先点「添加原片」把要替换的视频放上轨道"));
  }

  // 结果区固定在编辑器外面，一采 / 二采各一块，不跟输入挤在同一滚动区里
  if (ui.results) {
    ui.results.replaceChildren();
    if (active) {
      ui.results.appendChild(resultBlock(node, active));
    } else {
      ui.results.appendChild(mk("div", "jp2-hint", "点上方原片后，一采 / 二采的结果会摆在这里"));
    }
  }
  // 换段 / 换字体后高度都会变，量一次把编辑区撑开（它一有滚动条就不对）
  requestAnimationFrame(() => fitEditor(node));
  app.graph?.setDirtyCanvas?.(true, true);
}

/**
 * 新加的卡片只接到轨道末尾（「＋ 添加原片」前面），已有卡片不重建。
 * 批量导入 20 段时，前面那些段的缩略图、滚动位置、正在编辑的选区都不该动。
 */
function appendClipCards(node, clips, from) {
  const ui = node._jp2;
  if (!ui || !Array.isArray(clips) || !clips.length) return;
  const tail = ui.scroller.querySelector(".jp2-add");
  clips.forEach((clip, i) => {
    const card = clipCard(node, clip, Number(from || 0) + i);
    if (tail) ui.scroller.insertBefore(card, tail);
    else ui.scroller.appendChild(card);
  });
}

function refreshSummary(node) {
  if (!node._jp2) return;
  const state = ensureState(node);
  const active = state.clips.find((c) => c.id === state.activeId);
  refreshProjectBar(node);
  node._jp2.summary.textContent = summaryText(node, active);
  ensureClipFrames(node, active);
}

// ---------- 设置页（整页，不折叠） ----------
//
// 三件事：看有哪些工作流、切换用哪一个、把画布 json 导进来变成 API + 契约。
// 画布 → API 走 ComfyUI 自己的 graphToPrompt（传临时图，不动当前画布），
// 所以不用我们手写节点翻译，也不怕旁路 / Reroute / Primitive。

const WF_ROOT = "/h3jianpu2/wf";

const CFG_PAGES = [
  { key: "projects", label: "项目", hint: "新建 / 打开 / 已存" },
  { key: "workflows", label: "工作流", hint: "导入 / 切换 / 体检" },
  { key: "about", label: "关于", hint: "契约怎么认节点" },
];

let cfgRoot = null;
let cfgPage = "workflows";
/** 打开设置的那个节点：项目页要拿它改面板状态（clips / project / 参数）。 */
let cfgNode = null;
let wfData = { items: [], active: "", version: 0 };
let wfNote = null;
let wfError = "";
let wfLoading = false;
let wfLoaded = false;
// 动作迁移的引擎选择（ComfyUI / Tela），随 settings.json 走，
// 和「使用中」的工作流互不影响：切到 Tela 不改动 ComfyUI 的 active 记录。
let wfEngine = { motion: "comfyui" };
const WF_FOLD_KEY = "jp2.wfFold";
let wfFold = { motion: true, replace: true, aux: false };
try { Object.assign(wfFold, JSON.parse(localStorage.getItem(WF_FOLD_KEY) || "{}")); } catch {}

function cfgEscape(event) {
  if (event.key === "Escape") closeSettings();
}

function closeSettings() {
  document.removeEventListener("keydown", cfgEscape);
  if (cfgRoot) cfgRoot.remove();
  cfgRoot = null;
}

/** 齿轮入口：打开后停在工作流页。 */
function openSettings(page, node) {
  closeSettings();
  if (page) cfgPage = page;
  if (node) cfgNode = node;
  wfNote = null;         // 每次打开看当前状态，别把上次的提示（可能是旧报错）带进来
  projNote = null;
  projScan = null;

  const mask = mk("div", "jp2-cfg-mask");
  const panel = mk("div", "jp2-cfg");
  const top = mk("div", "jp2-cfg-top");
  const heading = mk("div");
  heading.append(
    mk("div", "jp2-cfg-title", "H3 俭朴2 · 设置"),
    mk("div", "jp2-cfg-sub", "项目管「做哪一支片子」，工作流管「用哪套模型」"),
  );
  const close = mk("button", "jp2-cfg-x", "\u00d7");
  close.type = "button";
  close.title = "关闭（Esc）";
  close.addEventListener("click", closeSettings);
  top.append(heading, close);

  const main = mk("div", "jp2-cfg-main");
  main.append(mk("nav", "jp2-cfg-nav"), mk("section", "jp2-cfg-page"));
  panel.append(top, main);
  mask.append(panel);
  // 只有点在遮罩空白处才关；面板内部的点击不该顺手关掉
  mask.addEventListener("pointerdown", (event) => {
    if (event.target === mask) closeSettings();
  });
  document.addEventListener("keydown", cfgEscape);
  document.body.appendChild(mask);
  cfgRoot = mask;

  paintNav();
  wfLoading = true;      // 先占个「正在读取」，别闪一下「没有工作流」
  paintPage();
  if (cfgPage === "projects") loadProjects();
  else loadWorkflows();
}

function paintNav() {
  const nav = cfgRoot?.querySelector(".jp2-cfg-nav");
  if (!nav) return;
  nav.replaceChildren();
  for (const page of CFG_PAGES) {
    const item = mk("div", "jp2-cfg-navitem" + (page.key === cfgPage ? " jp2-on" : ""));
    item.append(mk("span", null, page.label), mk("small", null, page.hint));
    item.addEventListener("click", () => {
      if (cfgPage === page.key) return;
      cfgPage = page.key;
      paintNav();
      paintPage();
      // 每次切进来都重新读一次：项目列表是跟着磁盘走的，别的窗口刚建完这边要能看到
      if (cfgPage === "projects") loadProjects();
      else if (cfgPage === "workflows") loadWorkflows();
    });
    nav.appendChild(item);
  }
}

function paintPage() {
  const page = cfgRoot?.querySelector(".jp2-cfg-page");
  if (!page) return;
  if (cfgPage === "projects") paintProjectsPage(page);
  else if (cfgPage === "about") paintAboutPage(page);
  else paintWorkflowsPage(page);
}

// ---------- 项目页 ----------
//
// 三块，就是用户要的三件事：
//   新建项目 —— 起个名字，在 output/jianpu2 下建一个空目录；
//   打开项目 —— 从本机别处（U 盘 / 另一个盘 / 网盘下下来的）整个复制进来再打开；
//   已存项目 —— 列出 output/jianpu2 里已有的，点一行就装回面板。

let projData = { projects: [] };
let projLoading = false;
let projError = "";
let projNote = null;
let projScan = null;          // 导入扫描结果：{path, items}
let projNewName = "";         // 「新建项目」输入框里的字：重绘一次不能把它擦掉
let projBusy = false;

/**
 * 把 404 / 405 翻成人话。
 *
 * 项目接口是这次新加的后端路由，ComfyUI 没重启的话请求会落到静态文件那层，
 * aiohttp 回 405（POST 打在只能 GET 的静态资源上），前端只看到一句 "HTTP 405"，
 * 看着像功能坏了。这里直接点明：后端还没加载新路由。
 */
function routeHint(text) {
  return /HTTP (404|405)/.test(String(text || ""))
    ? "项目接口还没注册：把 ComfyUI 完全退出再启动一次（只刷新网页不够，后端代码要重新加载）"
    : "";
}

async function loadProjects() {
  projLoading = true;
  projError = "";
  if (cfgPage === "projects") paintPage();
  try {
    const data = await postJSON("/h3jianpu2/project", { action: "list" });
    if (!data?.ok) throw new Error(data?.error || "读不到项目列表");
    projData = { projects: data.projects || [] };
  } catch (error) {
    projError = String(error?.message || error);
  }
  projLoading = false;
  if (cfgPage === "projects") paintPage();
}

/** 项目文件里的 clip -> 面板里的 clip（字段口径与 ensureState 一致）。 */
function clipFromProject(item, index) {
  // 字段必须和 clipPayload 一一对应：这里漏读一个，打开项目后第一次自动保存
  // 就会把它清掉。忽略开关 / 遮罩槽都吃过这个亏（2026-12-10）。
  const imgs = Array.isArray(item?.refImages) ? item.refImages : [];
  const imgIgnore = Array.isArray(item?.refImageIgnore) ? item.refImageIgnore : [];
  const vidIgnore = Array.isArray(item?.refIgnore) ? item.refIgnore : [];
  const clip = {
    id: String(item?.id || `clip-${Date.now().toString(36)}-${index}`),
    // 老项目没有 seq：按当时位置补一个（打开后存盘就固化，之后删片不再变）。
    seq: Number(item?.seq) > 0 ? clampSeq(item.seq) : clampSeq(index + 1),
    dir: String(item?.dir || ""),
    name: String(item?.name || ""),
    file: item?.file || null,
    depthVideo: item?.depthVideo || null,
    maskBlack: item?.maskBlack || null,
    maskGreen: item?.maskGreen || null,
    extraVideo: item?.extraVideo || null,
    extraIgnore: Boolean(item?.extraIgnore),
    maskParams: item?.maskParams || null,
    refImages: imgs,
    refIgnore: [0, 1].map((i) => Boolean(vidIgnore[i])),
    refImageIgnore: imgs.map((_, i) => Boolean(imgIgnore[i])),
    prompt: String(item?.prompt || ""),
    segmented: Boolean(item?.segmented),
    joinFrames: JOIN_FRAME_CHOICES.includes(Number(item?.joinFrames)) ? Number(item.joinFrames) : null,
    segPrompts: (Array.isArray(item?.segPrompts) ? item.segPrompts : [])
      .map((text) => (typeof text === "string" ? text : "")),
    segActive: Math.max(1, Math.floor(Number(item?.segActive) || 1)),
    frames: Number(item?.frames) || null,
    startFrame: Number(item?.startFrame) || 0,
    segment: Math.max(1, Number(item?.segment) || 1),
    results: item?.results && typeof item.results === "object" ? item.results : {},
    merged: item?.merged && typeof item.merged === "object" ? item.merged : {},
  };
  return clip;
}

/** 把参数装回 widget（项目里存的是上次用的那套，换机器后不用重新调）。 */
function applyParams(node, params) {
  if (!params || typeof params !== "object") return;
  for (const key of ["first_megapixels", "second_megapixels", "segment_frames", "aspect_ratio", "size_step"]) {
    if (params[key] === undefined || params[key] === null) continue;
    setWidgetValue(node, key, params[key]);
  }
  syncParams(node);
  refreshSummary(node);
}

/**
 * 整份项目装回面板：卡片、提示词、参数、结果索引一次换掉。
 *
 * 原片槽按文件引用还原（file/depthVideo/refImages 都在 input 里，换机器时要做的是
 * 把这些文件放回 ComfyUI 的 input 目录；assets/ 里那份副本是给这一步用的）。
 */
/**
 * 打开工作流后跟磁盘上的 project.json 对一遍账。
 *
 * 画布里的 properties.h3jianpu2 是这份面板状态的一份**复印件**：段目录批量改名、
 * 后端换过命名规则、或者在别的面板删过卡片，复印件就会过期。过期不会报错，只会
 * 悄悄出四种事：卡片显示旧编号、删片按旧路径删不到（卡片没了目录还在）、新片
 * 把已经发过的号再发一次、成片引用指着改名前的旧路径（预览一片空白）。
 *
 * 所以加载时只补「磁盘上定的东西」——每张卡的 dir / seq、项目游标 seq_next、
 * 以及成片引用里嵌着的段目录，按 clip.id 对齐；提示词、参数、卡片顺序、面板上
 * 还没落盘的改动一律不碰。
 * 老目录（没有 project.json）和读不懂的档直接跳过：这里的「打开」只是为了读，
 * 不能在用户刷个页面的时候顺手升级目录。
 */
async function reconcileProject(node) {
  const state = ensureState(node);
  const name = String(state.project?.name || "");
  if (!name) return false;
  const listed = await postJSON("/h3jianpu2/project", { action: "list" });
  const row = (listed?.projects || []).find((item) => item.name === name);
  if (!listed?.ok || !row || row.legacy || row.broken) return false;
  const data = await postJSON("/h3jianpu2/project", { action: "open", name });
  const project = data?.project;
  if (!data?.ok || !project) return false;

  // 成片引用（results / merged）的 subfolder 里嵌着段目录名，快照过期时那一截
  // 还是改名前的样子（01_xxx / 29_xxx），文件明明在，预览却是空的。
  // 只认「去掉数字前缀后完全同一个目录」和「就是改名前的那个目录」两种，
  // 别的路径（合并结果、别的项目）一概不碰。
  const root = `jianpu2/${name}/`;
  const stripSeq = (text) => String(text || "").replace(/^\d{1,6}_/, "");
  const retarget = (clip, oldDir) => {
    const sub = (ref) => String(ref?.subfolder || "").replace(/\\/g, "/");
    let hit = false;
    const fix = (ref) => {
      if (!ref || typeof ref !== "object") return;
      const path = sub(ref);
      if (!path.startsWith(root) || !clip.dir) return;
      const parts = path.slice(root.length).split("/");
      const seg = parts[0];
      if (!seg || seg === clip.dir) return;
      const sameDir = oldDir && seg === oldDir;
      if (!sameDir && stripSeq(seg) !== stripSeq(clip.dir)) return;
      ref.subfolder = root + [clip.dir, ...parts.slice(1)].join("/");
      hit = true;
    };
    for (const list of Object.values(clip.results || {})) (list || []).forEach(fix);
    for (const ref of Object.values(clip.merged || {})) fix(ref);
    return hit;
  };

  const disk = new Map();
  for (const item of project.clips || []) {
    if (item && item.id) disk.set(String(item.id), item);
  }
  let touched = false;
  for (const clip of state.clips) {
    const before = String(clip.dir || "");
    const ref = disk.get(String(clip.id || ""));
    if (ref) {
      if (ref.dir && clip.dir !== ref.dir) {
        clip.dir = String(ref.dir);
        touched = true;
      }
      const seq = clampSeq(ref.seq);
      if (seq && clip.seq !== seq) {
        clip.seq = seq;
        touched = true;
      }
    }
    if (retarget(clip, before && before !== clip.dir ? before : "")) touched = true;
  }
  const next = clampSeq(project.seq_next);
  if (next > (Number(state.seqNext) || 0)) {
    state.seqNext = Math.min(MAX_SEQ + 1, next);
    touched = true;
  }
  // 项目身份也以磁盘为准（整目录复制出来的副本靠这个纠正）
  const pdir = String(project.dir || "");
  if (pdir && state.project.dir !== pdir) {
    state.project.dir = pdir;
    touched = true;
  }
  if (!touched) return false;
  console.info("[H3俭朴2] 面板已按 project.json 校正（编号 / 段目录 / 成片路径）：", name);
  render(node);
  return true;
}

function applyProject(node, project) {
  const state = ensureState(node);
  state.project = {
    name: String(project?.name || ""),
    dir: String(project?.dir || ""),
  };
  const clips = Array.isArray(project?.clips) ? project.clips : [];
  state.clips = clips.map(clipFromProject);
  // 项目里存的游标：删过片之后它比 max(seq) 大，新片才不会用回旧号
  state.seqNext = Math.min(MAX_SEQ + 1,
    Math.max(1, Number(project?.seq_next) || 0, maxUsedSeq(state) + 1));
  const want = String(project?.active || "");
  state.activeId = state.clips.some((clip) => clip.id === want)
    ? want
    : (state.clips[0]?.id || null);
  applyParams(node, project?.params);
  render(node);
  hydrateResults(node, { force: true }).catch(() => {});
}

function projectRow(item) {
  const node = cfgNode;
  const active = Boolean(node) && projectName(node) === item.name;
  const row = mk("div", "jp2-wf-row" + (active ? " jp2-on" : ""));

  const info = mk("div", "jp2-wf-info");
  const nameLine = mk("div", "jp2-wf-name");
  nameLine.appendChild(mk("span", null, item.name));
  if (active) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-on", "当前"));
  if (item.broken) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-off", "读不懂"));
  else if (item.legacy) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-off", "旧目录"));
  info.appendChild(nameLine);

  const meta = mk("div", "jp2-wf-meta");
  const clips = item.clips || [];
  const when = Number(item.updated) ? new Date(item.updated * 1000).toLocaleString() : "时间未知";
  meta.textContent = `${clips.length} 张原片 · ${when} · output/${item.dir}`;
  info.appendChild(meta);

  if (clips.length) {
    const names = clips.map((clip) => clip.name || "(未命名)").slice(0, 6).join("、");
    info.appendChild(mk("div", "jp2-wf-meta", names + (clips.length > 6 ? " …" : "")));
  }
  if (item.broken) {
    info.appendChild(mk("div", "jp2-wf-prob",
      "project.json 读不懂（版本比插件新，或者文件坏了）。目录和成片都还在，"
      + "先把插件更到同版本再打开，别删。"));
  } else if (item.legacy) {
    info.appendChild(mk("div", "jp2-wf-prob",
      "加项目层之前的老目录。打开会原地升级成「项目/原片」两层，产物和缓存一起搬过去；原片要重新选一次。"));
  }

  const ops = mk("div", "jp2-wf-ops");
  ops.appendChild(rowButton(active ? "已打开" : "打开", () => openProjectByName(node, item.name),
    null,
    item.broken ? "这个项目的 project.json 读不懂，打不开" :
      (active ? "这个项目已经在面板上了" : "把这个项目装回面板"),
    active || item.broken));
  row.append(mk("span", "jp2-dot " + (item.legacy ? "none" : "ok")), info, ops);
  return row;
}

function paintProjectsPage(page) {
  const node = cfgNode;
  page.replaceChildren();

  const head = mk("div", "jp2-wf-head");
  const intro = mk("div");
  intro.append(
    mk("h3", null, "项目"),
    mk("p", "jp2-cfg-muted",
      "一个项目 = output/jianpu2 下的一个文件夹，里面装着这个项目所有原片、提示词、"
      + "成片、缓存和素材副本。整个文件夹拷到别的机器上，导入回来就能接着做。"),
  );
  head.append(intro);
  page.appendChild(head);

  if (projError) {
    const hint = routeHint(projError);
    page.appendChild(noteBlock({
      tone: "bad", text: "读不到项目列表", lines: hint ? [projError, hint] : [projError],
    }));
  } else if (projLoading) page.appendChild(noteBlock({ tone: "info", text: "正在读取…" }));
  if (projNote) page.appendChild(noteBlock(projNote));

  // ---- 1. 当前 / 新建 ----
  const createBox = mk("div", "jp2-wf-section");
  const createHead = mk("div", "jp2-wf-sec-head");
  createHead.appendChild(mk("b", null, "新建项目"));
  const now = node ? projectName(node) : "";
  createHead.appendChild(mk("span", null, now ? `当前：${now}` : "面板上还没有项目"));
  createBox.appendChild(createHead);

  // 输入框 + 按钮，不用 window.prompt：Electron / 内嵌浏览器里 prompt() 直接返回 null，
  // 点了「新建」什么都不会发生（用户看到的就是「没反应」）。
  const createRow = mk("div", "jp2-wf-row");
  const createInfo = mk("div", "jp2-wf-info");
  const newInput = mk("input", "jp2-proj-path");
  newInput.type = "text";
  newInput.placeholder = "新项目名字，例如 我的短片 01";
  newInput.value = projNewName;
  newInput.addEventListener("input", () => { projNewName = newInput.value; });
  newInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitNewProject(node);
    }
  });
  const addBtn = mk("button", "jp2-btn jp2-btn-sm", "新建");
  addBtn.type = "button";
  addBtn.disabled = projBusy;
  addBtn.addEventListener("click", () => submitNewProject(node));
  const createOps = mk("div", "jp2-wf-ops");
  createOps.append(addBtn);
  createInfo.append(newInput, mk("div", "jp2-wf-meta",
    "起一个名字，就会在 output/jianpu2 下建同名文件夹。新建会清空当前面板上的原片卡片"
    + "（已经落盘的项目记录不受影响，随时能再打开）。"));
  createRow.append(mk("span", "jp2-dot none"), createInfo, createOps);
  createBox.appendChild(createRow);
  page.appendChild(createBox);

  // ---- 2. 打开项目（从别处导入）----
  const openBox = mk("div", "jp2-wf-section");
  const openHead = mk("div", "jp2-wf-sec-head");
  openHead.appendChild(mk("b", null, "打开项目"));
  openHead.appendChild(mk("span", null, "从本机别的文件夹导入"));
  openBox.appendChild(openHead);

  const scanRow = mk("div", "jp2-wf-row");
  const scanInfo = mk("div", "jp2-wf-info");
  const input = mk("input", "jp2-proj-path");
  input.type = "text";
  input.placeholder = "粘贴项目文件夹的路径，例如 D:\\备份\\我的短片 或 U 盘里的项目目录";
  input.value = projScan?.path || "";
  const pick = mk("button", "jp2-btn jp2-btn-sm", "查找");
  pick.type = "button";
  pick.disabled = projBusy;
  pick.addEventListener("click", () => scanImportPath(node, input.value));
  const ops = mk("div", "jp2-wf-ops");
  ops.append(pick);
  scanInfo.append(input, mk("div", "jp2-wf-meta",
    "可以填项目文件夹本身，也可以填它的上一层（比如桌面上放了几个项目），会把里面像项目的都列出来。"));
  scanRow.append(mk("span", "jp2-dot none"), scanInfo, ops);
  openBox.appendChild(scanRow);

  if (projScan?.items?.length) {
    const list = mk("div", "jp2-wf-list");
    for (const item of projScan.items) {
      const row = mk("div", "jp2-wf-row");
      const info = mk("div", "jp2-wf-info");
      const nameLine = mk("div", "jp2-wf-name");
      nameLine.appendChild(mk("span", null, item.name));
      if (item.legacy) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-off", "旧目录"));
      info.append(nameLine, mk("div", "jp2-wf-meta", item.path));
      const rowOps = mk("div", "jp2-wf-ops");
      rowOps.appendChild(rowButton("导入", () => importProjectPath(node, item.path, item.name),
        null, "复制进 output/jianpu2 并立即打开（源文件夹不动）", projBusy));
      row.append(mk("span", "jp2-dot ok"), info, rowOps);
      list.appendChild(row);
    }
    openBox.appendChild(list);
  } else if (projScan && !projScan.items.length) {
    openBox.appendChild(mk("div", "jp2-wf-empty",
      "这个路径下没找到俭朴2 的项目（要能看见 project.json，或者一采结果 / 二采结果 文件夹）。"));
  }
  page.appendChild(openBox);

  // ---- 3. 已存项目 ----
  const listBox = mk("div", "jp2-wf-section");
  const listHead = mk("div", "jp2-wf-sec-head");
  listHead.appendChild(mk("b", null, "已存项目"));
  const items = projData?.projects || [];
  listHead.appendChild(mk("span", null, items.length ? `${items.length} 个`
    : (projError ? "项目列表没读到" : "output/jianpu2 里还没有项目")));
  const refresh = mk("button", "jp2-btn jp2-btn-sm", "刷新");
  refresh.type = "button";
  refresh.disabled = projLoading;
  refresh.addEventListener("click", () => loadProjects());
  listHead.appendChild(refresh);
  listBox.appendChild(listHead);

  if (!items.length) {
    listBox.appendChild(mk("div", "jp2-wf-empty", projError
      ? "列表读不到，先把上面那条报错处理掉。"
      : "还没有项目。在上面填个名字点「新建」起一个，或者从别处导入一个。"));
  } else {
    const list = mk("div", "jp2-wf-list");
    for (const item of items) list.appendChild(projectRow(item));
    listBox.appendChild(list);
  }
  page.appendChild(listBox);
}

/** 「新建项目」按钮 / 回车：只把名字交出去，输入框内容留着，失败了好改。 */
function submitNewProject(node) {
  const name = String(projNewName || "").trim();
  if (!name) {
    projNote = { tone: "bad", text: "先给项目起个名字" };
    if (cfgPage === "projects") paintPage();
    return;
  }
  createProject(node, name);
}

async function createProject(node, name) {
  if (projBusy) return;
  if (!name) return;
  projBusy = true;
  try {
    const data = await postJSON("/h3jianpu2/project", { action: "create", name });
    if (!data?.ok) {
      const text = String(data?.error || "未知原因");
      projNote = { tone: "bad", text: "新建失败", lines: [text, routeHint(text)].filter(Boolean) };
      if (cfgPage === "projects") paintPage();
      return;
    }
    const state = ensureState(node);
    state.clips = [];
    state.activeId = null;
    state.project = {
      name: String(data.project?.name || name),
      dir: String(data.project?.dir || ""),
    };
    // 每个项目自己一套全局编号：新建就从 000001 开始，不继承上一个项目的游标。
    state.seqNext = 1;
    projNewName = "";
    render(node);
    projNote = { tone: "ok", text: `已新建项目「${state.project.name}」，现在可以添加原片了` };
    await loadProjects();
  } catch (error) {
    const text = String(error?.message || error);
    projNote = { tone: "bad", text: "新建失败", lines: [text, routeHint(text)].filter(Boolean) };
    if (cfgPage === "projects") paintPage();
  } finally {
    projBusy = false;
  }
}

async function openProjectByName(node, name) {
  if (!node || !name) return;
  projBusy = true;
  try {
    const data = await postJSON("/h3jianpu2/project", { action: "open", name });
    if (!data?.ok) {
      projNote = { tone: "bad", text: "打不开这个项目", lines: [data?.error || "未知原因"] };
      if (cfgPage === "projects") paintPage();
      return;
    }
    applyProject(node, data.project);
    closeSettings();
    const count = (data.project?.clips || []).length;
    toast(`已打开「${data.project?.name || name}」· ${count} 张原片`, "ok");
    const missing = (data.project?.clips || []).filter((clip) => !clip.file).length;
    if (missing) {
      toast(`有 ${missing} 张原片的文件不在 input 里（旧项目），重新选一下原片就能继续跑`, "bad");
    }
  } catch (error) {
    const text = String(error?.message || error);
    projNote = { tone: "bad", text: "打不开这个项目", lines: [text, routeHint(text)].filter(Boolean) };
    if (cfgPage === "projects") paintPage();
  } finally {
    projBusy = false;
  }
}

async function scanImportPath(node, path) {
  const text = String(path || "").trim();
  if (!text) {
    projNote = { tone: "bad", text: "先填一个路径" };
    if (cfgPage === "projects") paintPage();
    return;
  }
  projBusy = true;
  try {
    const data = await postJSON("/h3jianpu2/project", { action: "scan", path: text });
    if (!data?.ok) {
      projScan = { path: text, items: [] };
      const text = String(data?.error || "未知原因");
      projNote = { tone: "bad", text: "找不到这个路径", lines: [text, routeHint(text)].filter(Boolean) };
    } else {
      projScan = { path: text, items: data.items || [] };
      projNote = projScan.items.length
        ? { tone: "info", text: `找到 ${projScan.items.length} 个可导入的项目` }
        : null;
    }
  } catch (error) {
    const text = String(error?.message || error);
    projNote = { tone: "bad", text: "查找失败", lines: [text, routeHint(text)].filter(Boolean) };
  } finally {
    projBusy = false;
    if (cfgPage === "projects") paintPage();
  }
}

async function importProjectPath(node, path, name) {
  if (projBusy) return;
  projBusy = true;
  try {
    const data = await postJSON("/h3jianpu2/project", { action: "import", path, name });
    if (!data?.ok) {
      const text = String(data?.error || "未知原因");
      projNote = { tone: "bad", text: "导入失败", lines: [text, routeHint(text)].filter(Boolean) };
      if (cfgPage === "projects") paintPage();
      return;
    }
    applyProject(node, data.project);
    closeSettings();
    toast(`已导入并打开「${data.project?.name || name}」`, "ok");
  } catch (error) {
    const text = String(error?.message || error);
    projNote = { tone: "bad", text: "导入失败", lines: [text, routeHint(text)].filter(Boolean) };
    if (cfgPage === "projects") paintPage();
  } finally {
    projBusy = false;
  }
}

// ---------- 工作流页 ----------

/** 后端没重启时路由是 404 且没有 body，别把 JSON 解析错误糊到用户脸上。 */
async function wfRead(res) {
  const text = await res.text();
  if (!text) {
    return {
      ok: false,
      error: res.status === 404
        ? "找不到 /h3jianpu2/wf 接口 —— 改完后端要完全退出重启 ComfyUI"
        : `HTTP ${res.status}，服务端没有返回内容`,
    };
  }
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `服务端返回的不是 JSON（HTTP ${res.status}）` };
  }
}

async function loadWorkflows() {
  wfLoading = true;
  wfError = "";
  try {
    const res = await api.fetchApi(`${WF_ROOT}/list`);
    const data = await wfRead(res);
    if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    wfData = data;
    if (data.engine) wfEngine = data.engine;
    wfLoaded = true;
  } catch (error) {
    wfError = String(error?.message || error);
  }
  wfLoading = false;
  if (cfgPage === "workflows") paintPage();
}

function noteBlock(note) {
  const box = mk("div", "jp2-wf-note " + (note.tone || "info"));
  if (note.text) box.appendChild(mk("b", null, note.text));
  if (note.lines?.length) {
    const list = mk("ul");
    for (const line of note.lines) list.appendChild(mk("li", null, line));
    box.appendChild(list);
  }
  return box;
}

function paintWorkflowsPage(page) {
  page.replaceChildren();

  const head = mk("div", "jp2-wf-head");
  const intro = mk("div");
  intro.append(
    mk("h3", null, "工作流仓库"),
    mk("p", "jp2-cfg-muted",
      "导入 ComfyUI 里导出的工作流 json，程序用浏览器把它转成 API、生成契约并落盘，之后导演台只按契约跑。"
      + "画布和 API 按栏分文件夹存放：深度视频 / 遮罩视频 / 动作迁移-一采 / 动作迁移-二采，文件在哪个文件夹就归哪栏。"),
  );
  head.append(intro);
  page.appendChild(head);

  if (wfError) page.appendChild(noteBlock({ tone: "bad", text: "读不到工作流仓库", lines: [wfError] }));
  else if (wfLoading) page.appendChild(noteBlock({ tone: "info", text: "正在读取…" }));

  if (wfNote) page.appendChild(noteBlock(wfNote));

  const items = wfData?.items || [];
  const labels = wfData?.labels || {};
  const of = (kind) => items.filter((item) => (item.kind || "motion_first") === kind);
  const isTela = wfEngine?.motion === "tela";

  // 三大折叠组；动作迁移内部再分 ComfyUI / Tela 两个引擎，Tela 直调 tela.exe，
  // 内部分窗一次出整条，和 ComfyUI 的工作流「使用中」互不干扰。
  page.appendChild(workflowGroup("motion", "动作迁移（一采 / 二采）", isTela ? "Tela" : "ComfyUI", (body) => {
    const bar = mk("div", "jp2-eng-bar");
    bar.appendChild(mk("span", null, "引擎："));
    for (const [eng, label] of [["comfyui", "ComfyUI"], ["tela", "Tela"]]) {
      const btn = mk("button", "jp2-eng-btn" + ((isTela ? "tela" : "comfyui") === eng ? " jp2-on" : ""), label);
      btn.type = "button";
      btn.title = eng === "tela"
        ? "用 tela.exe 内部分窗一次出整条（仅动作迁移）"
        : "用 ComfyUI 工作流分段跑一采 / 二采";
      btn.addEventListener("click", () => switchMotionEngine(eng));
      bar.appendChild(btn);
    }
    bar.appendChild(mk("span", "jp2-cfg-muted",
      isTela ? "内部分窗一次出整条，不跑二采；音轨自动换成原片原声" : "按工作流分段跑一采 / 二采"));
    body.appendChild(bar);
    if (isTela) body.appendChild(telaSection());
    else {
      body.appendChild(workflowSection("motion_first", labels.motion_first || "动作迁移·一采", of("motion_first")));
      body.appendChild(workflowSection("motion_second", labels.motion_second || "动作迁移·二采", of("motion_second")));
    }
  }));

  page.appendChild(workflowGroup("replace", "人物替换（一采 / 二采）", "ComfyUI", (body) => {
    body.appendChild(workflowSection("replace_first", labels.replace_first || "人物替换·一采", of("replace_first")));
    body.appendChild(workflowSection("replace_second", labels.replace_second || "人物替换·二采", of("replace_second")));
  }));

  page.appendChild(workflowGroup("aux", "辅助（转深度视频 / 遮罩视频）", "", (body) => {
    body.appendChild(workflowSection("depth", labels.depth || "转深度视频", of("depth")));
    body.appendChild(workflowSection("mask", labels.mask || "遮罩视频", of("mask")));
  }));

  page.appendChild(mk("div", "jp2-cfg-muted",
    "「使用中」决定导演台跑哪套 ComfyUI 工作流。契约按「类名 + 画布标题」寻址，不存节点 id；"
    + "改完在画布顶上点「保存到导演台」，校验通过就直接生效。"));
}

function workflowGroup(key, title, badge, buildBody) {
  const box = mk("div", "jp2-wf-group");
  const head = mk("div", "jp2-wf-group-head");
  head.append(mk("span", "jp2-caret", wfFold[key] ? "\u25be" : "\u25b8"), mk("b", null, title));
  if (badge) head.appendChild(mk("span", "jp2-wf-eng", badge));
  head.addEventListener("click", () => {
    wfFold[key] = !wfFold[key];
    try { localStorage.setItem(WF_FOLD_KEY, JSON.stringify(wfFold)); } catch {}
    paintPage();
  });
  const body = mk("div", "jp2-wf-group-body" + (wfFold[key] ? "" : " jp2-hidden"));
  buildBody(body);
  box.append(head, body);
  return box;
}

async function switchMotionEngine(engine) {
  try {
    const data = await postJSON("/h3jianpu2/wf/engine", { motion: engine });
    if (!data?.ok) throw new Error(data?.error || "切换失败");
    wfEngine = data.engine;
    paintPage();
    // 主面板上的引擎标记和二采按钮状态跟着刷新
    for (const n of liveNodes) {
      if (n && n._jp2) { renderBoard(n); refreshEngineButtons(n); }
    }
    toast("动作迁移引擎已切到 " + (engine === "tela" ? "Tela" : "ComfyUI"), "ok");
  } catch (error) {
    toast("引擎切换失败：" + (error?.message || error), "bad");
  }
}

// Tela 模式：和 ComfyUI 的工作流域一样按行出「使用」按钮，以后加模式在这里加一项，
// 后端 workflow_store.TELA_MODES 与 tela_runner.TELA_PRESETS 同步补对应项。
const TELA_MODES = ["tela-pika-放大"];
// 模型字段与后端 tela_runner.TELA_MODEL_FIELDS 对应
const TELA_MODEL_FIELDS = [
  ["checkpoint", "扩散模型 checkpoint", "diffusion_models"],
  ["text_encoder", "文本编码器", "text_encoders"],
  ["video_vae", "视频 VAE（编码）", "vae"],
  ["video_vae_decode", "视频 VAE（解码）", "vae"],
  ["audio_vae", "音频 VAE", "vae"],
  ["upscaler", "放大模型 upscaler", "diffusion_models"],
];
const TELA_LORA_MODES = ["fold", "branch", "ref"];
// --preview 内置关键词；VAE 预览必须选具体 VAE 模型（裸写 vae 容易搜不到）
const TELA_PREVIEW_MODES = [
  ["on", "on（默认，实时预览）"],
  ["off", "off（关闭预览）"],
  ["auto", "auto（自动）"],
  ["linear", "linear（最快，较糊）"],
];

function telaSection() {
  const box = mk("div", "jp2-wf-section");
  const head = mk("div", "jp2-wf-sec-head");
  const active = wfEngine?.tela_mode || TELA_MODES[0];
  head.appendChild(mk("b", null, "Tela 模式"));
  head.appendChild(mk("span", null, `使用中：${active}`));
  box.appendChild(head);

  const list = mk("div", "jp2-wf-list");
  for (const mode of TELA_MODES) {
    const on = mode === active;
    const row = mk("div", "jp2-wf-row" + (on ? " jp2-on" : ""));
    const info = mk("div", "jp2-wf-info");
    const nameLine = mk("div", "jp2-wf-name");
    nameLine.appendChild(mk("span", null, mode));
    if (on) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-on", "使用中"));
    info.appendChild(nameLine);
    info.appendChild(mk("div", "jp2-wf-meta",
      "内部分窗一次出整条；模型 / LoRA 在下方配置，窗口帧数 / 重叠帧数 / 分辨率跟导演台走"));
    const ops = mk("div", "jp2-wf-ops");
    ops.appendChild(rowButton("使用", () => useTelaMode(mode), null,
      on ? "导演台正在用这一套" : "让导演台改用这一套", on));
    ops.appendChild(rowButton("体检", () => checkTelaConfig(box), null,
      "检查当前配置里的模型和 LoRA 是否都在对应目录里"));
    row.append(mk("span", "jp2-dot " + (on ? "ok" : "none")), info, ops);
    list.appendChild(row);
  }
  box.appendChild(list);
  box.appendChild(mk("div", "jp2-tela-check"));
  box.appendChild(telaConfigBox());
  return box;
}

function telaConfigBox() {
  const cfg = mk("div", "jp2-tela-cfg");
  const head = mk("div", "jp2-tela-cfg-head");
  head.appendChild(mk("b", null, "模型与 LoRA 配置"));
  head.appendChild(rowButton("恢复默认", () => restoreTelaConfig(cfg), null, "恢复为插件默认模型与 LoRA"));
  head.appendChild(rowButton("保存配置", () => saveTelaConfig(cfg), null, "保存后下次跑 Tela 生效"));
  cfg.appendChild(head);

  for (const [key, label, folder] of TELA_MODEL_FIELDS) {
    const row = mk("div", "jp2-tela-row");
    const lab = mk("label", null, label);
    const wrap = mk("div", "jp2-tela-pickwrap");
    const sel = mk("select", "jp2-tela-name jp2-tela-select");
    sel.dataset.telaModel = key;
    sel.dataset.telaFolder = folder;
    wrap.append(sel, telaLocalButton(sel, cfg));
    row.append(lab, wrap);
    cfg.appendChild(row);
  }

  // 种子（--seed）与显存预算（--vram-budget）
  const seedRow = mk("div", "jp2-tela-row");
  seedRow.appendChild(mk("label", null, "种子 --seed(随机填写-1)"));
  const seedInput = mk("input", "jp2-tela-name");
  seedInput.type = "number";
  seedInput.step = "1";
  seedInput.dataset.telaField = "seed";
  seedInput.title = "-1 表示每次随机；固定数字则每次同一种子";
  seedRow.appendChild(seedInput);
  cfg.appendChild(seedRow);

  const vramRow = mk("div", "jp2-tela-row");
  vramRow.appendChild(mk("label", null, "预留显存 --vram-budget"));
  const vramInput = mk("input", "jp2-tela-name");
  vramInput.type = "text";
  vramInput.dataset.telaField = "vram_budget";
  vramInput.placeholder = "auto / 6gb / 12gb / 8192mb";
  vramInput.title = "Tela 显存预算，如 auto、6gb、8gb、12gb、8192mb";
  vramRow.appendChild(vramInput);
  cfg.appendChild(vramRow);

  // 预览模式（--preview）：内置关键词，或从 vae 目录 / 本地选一个 VAE 模型路径
  const previewRow = mk("div", "jp2-tela-row");
  previewRow.appendChild(mk("label", null, "预览 --preview"));
  const previewWrap = mk("div", "jp2-tela-pickwrap");
  const previewSel = mk("select", "jp2-tela-preview jp2-tela-select");
  previewSel.dataset.telaField = "preview";
  previewSel.dataset.telaFolder = "vae";
  previewWrap.append(previewSel, telaLocalButton(previewSel, cfg));
  previewRow.appendChild(previewWrap);
  cfg.appendChild(previewRow);

  const loraHead = mk("div", "jp2-tela-cfg-head");
  loraHead.appendChild(mk("b", null, "LoRA（可增删，顺序即命令顺序）"));
  cfg.appendChild(loraHead);
  cfg.appendChild(mk("div", "jp2-tela-loras"));
  const ops = mk("div", "jp2-tela-ops");
  ops.appendChild(rowButton("+ 添加 LoRA", () => addTelaLoraRow(cfg, {}, TELA_LORA_MODES), null, "追加一条 LoRA"));
  cfg.appendChild(ops);
  cfg.appendChild(mk("div", "jp2-tela-hint",
    "fold 在加载时折进基座，通常只给第 1 个；branch 运行时叠加，可多个；ref 只作用于参考编码器。"));

  Promise.all([getJSON("/h3jianpu2/tela/config"), getJSON("/h3jianpu2/tela-models")])
    .then(([data, models]) => {
      if (!data?.ok || !models?.ok) throw new Error(data?.error || models?.error || "读取失败");
      cfg._telaDefault = data.default;
      cfg._telaModelFiles = models.models || {};
      cfg._telaModelRoots = models.roots || {};
      cfg._telaLoraModes = data.lora_modes || TELA_LORA_MODES;
      fillTelaConfig(cfg, data.config, cfg._telaLoraModes);
    })
    .catch((error) => toast("Tela 配置读取失败：" + (error?.message || error), "bad"));
  return cfg;
}

function fillTelaSelect(sel, files, current, roots) {
  const value = String(current || "").trim();
  sel.replaceChildren();
  if (!value) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "未选择";
    sel.appendChild(opt);
  }
  for (const name of files) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  }
  if (value && !files.includes(value)) {
    const opt = document.createElement("option");
    opt.value = value;
    const isPath = /[\\/]/.test(value);
    const base = value.split(/[\\/]/).pop();
    opt.textContent = isPath ? `本地：${base}` : `${value}（不在扫描目录）`;
    opt.title = value;
    sel.appendChild(opt);
  }
  sel.value = value;
  const dirText = roots?.length ? `目录：${roots.join("；")}` : "";
  sel.title = [value, dirText].filter(Boolean).join("\n");
}

/** 浏览器是不是开在本机（云端 / 其它设备访问时，服务器那边的弹窗 / 资源管理器用户看不到）。 */
function isLocalBrowser() {
  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "127.0.0.1" || host.startsWith("127.");
}

async function pickTelaLocalFile(sel, cfg, btn) {
  // 浏览器开在云端 / 其它机器上时，文件选择框只会弹在服务器那边，直接报错
  if (!isLocalBrowser()) {
    window.alert("当前是云端 / 远程访问，不支持选择本地文件；请用下拉从模型目录里选。");
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const data = await postJSON("/h3jianpu2/tela/pick-file", {});
    if (!data?.ok) {
      const msg = data?.error || "选择本地文件失败";
      if (data?.alert) window.alert(msg);
      else toast(msg, "bad");
      return;
    }
    const path = String(data.path || "").trim();
    if (!path) return; // 用户取消
    if (sel.dataset.telaField === "preview") {
      fillTelaPreviewSelect(cfg, path);
      return;
    }
    const folder = sel.dataset.telaFolder || "";
    fillTelaSelect(sel, (cfg._telaModelFiles || {})[folder] || [], path,
      (cfg._telaModelRoots || {})[folder] || []);
  } catch (error) {
    toast("选择本地文件失败：" + (error?.message || error), "bad");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function fillTelaPreviewSelect(cfg, current) {
  const sel = cfg.querySelector('[data-tela-field="preview"]');
  if (!sel) return;
  const value = String(current || "on").trim() || "on";
  sel.replaceChildren();
  for (const [v, text] of TELA_PREVIEW_MODES) {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = text;
    sel.appendChild(opt);
  }
  const vaeFiles = (cfg._telaModelFiles || {}).vae || [];
  for (const name of vaeFiles) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = `VAE：${name}`;
    opt.title = name;
    sel.appendChild(opt);
  }
  const builtin = TELA_PREVIEW_MODES.some(([v]) => v === value);
  if (!builtin && !vaeFiles.includes(value)) {
    const opt = document.createElement("option");
    opt.value = value;
    const isPath = /[\\/]/.test(value);
    opt.textContent = isPath
      ? `本地 VAE：${value.split(/[\\/]/).pop()}`
      : `VAE：${value}`;
    opt.title = value;
    sel.appendChild(opt);
  }
  sel.value = value;
  const roots = (cfg._telaModelRoots || {}).vae || [];
  sel.title = builtin
    ? "on：默认实时预览；auto：TAE / linear 自动兜底；off：关闭预览；也可直接选一个 VAE 模型文件"
    : [value, roots.length ? `vae 目录：${roots.join("；")}` : ""].filter(Boolean).join("\n");
}

function telaLocalButton(sel, cfg) {
  const btn = mk("button", "jp2-tela-pick", "选择本地文件");
  btn.type = "button";
  btn.title = "在本机磁盘上选择任意模型文件（云端 / 远程设备不支持）";
  btn.addEventListener("click", () => pickTelaLocalFile(sel, cfg, btn));
  return btn;
}

function addTelaLoraRow(cfg, item, modes) {
  const list = cfg.querySelector(".jp2-tela-loras");
  const row = mk("div", "jp2-tela-row jp2-tela-lora-row");
  const wrap = mk("div", "jp2-tela-pickwrap");
  const name = mk("select", "jp2-tela-name jp2-tela-select");
  name.dataset.telaFolder = "loras";
  fillTelaSelect(name, (cfg._telaModelFiles || {}).loras || [], item.file || "",
    (cfg._telaModelRoots || {}).loras || []);
  wrap.append(name, telaLocalButton(name, cfg));
  const weight = mk("input", "jp2-tela-weight");
  weight.type = "number";
  weight.min = "0";
  weight.max = "2";
  weight.step = "0.1";
  weight.value = item.weight == null ? "1.0" : String(item.weight);
  weight.title = "LoRA 权重 0~2";
  const mode = mk("select", "jp2-tela-mode");
  for (const m of modes) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    mode.appendChild(opt);
  }
  mode.value = modes.includes(item.mode) ? item.mode : "branch";
  const del = mk("button", "jp2-wf-x", "×");
  del.type = "button";
  del.title = "删除这条 LoRA";
  del.addEventListener("click", () => row.remove());
  row.append(wrap, weight, mode, del);
  list.appendChild(row);
}

function fillTelaConfig(cfg, config, modes) {
  for (const [key, , folder] of TELA_MODEL_FIELDS) {
    const sel = cfg.querySelector(`[data-tela-model="${key}"]`);
    if (sel) {
      fillTelaSelect(sel, (cfg._telaModelFiles || {})[folder] || [],
        (config.models || {})[key] || "", (cfg._telaModelRoots || {})[folder] || []);
    }
  }
  const seedInput = cfg.querySelector('[data-tela-field="seed"]');
  if (seedInput) seedInput.value = config.seed == null ? "" : String(config.seed);
  const vramInput = cfg.querySelector('[data-tela-field="vram_budget"]');
  if (vramInput) vramInput.value = config.vram_budget || "";
  fillTelaPreviewSelect(cfg, config.preview || "on");
  const list = cfg.querySelector(".jp2-tela-loras");
  list.replaceChildren();
  for (const item of config.loras || []) addTelaLoraRow(cfg, item, modes);
}

function collectTelaConfig(cfg) {
  const models = {};
  cfg.querySelectorAll("[data-tela-model]").forEach((el) => {
    models[el.dataset.telaModel] = el.value.trim();
  });
  const rawSeed = (cfg.querySelector('[data-tela-field="seed"]').value || "").trim();
  const seed = Number(rawSeed);
  if (!rawSeed || !Number.isInteger(seed) || !(seed === -1 || (seed >= 0 && seed <= 2147483647))) {
    throw new Error("种子只能是 -1（随机）或 0~2147483647 的整数");
  }
  const vram_budget = (cfg.querySelector('[data-tela-field="vram_budget"]').value || "").trim().toLowerCase();
  if (!/^(auto|\d+(mb|gb))$/.test(vram_budget)) {
    throw new Error("预留显存只能填 auto、6gb、12gb、8192mb 这种格式");
  }
  const loras = [];
  let bad = false;
  cfg.querySelectorAll(".jp2-tela-lora-row").forEach((row) => {
    const file = row.querySelector(".jp2-tela-name").value.trim();
    const weight = Number(row.querySelector(".jp2-tela-weight").value);
    const mode = row.querySelector(".jp2-tela-mode").value;
    if (!file || !Number.isFinite(weight) || weight < 0 || weight > 2) { bad = true; return; }
    loras.push({ file, weight, mode });
  });
  if (bad) throw new Error("每条 LoRA 都要填文件名，权重需在 0~2 之间");
  const preview = (cfg.querySelector('[data-tela-field="preview"]')?.value || "on").trim();
  const builtinPreview = TELA_PREVIEW_MODES.some(([value]) => value === preview);
  if (!builtinPreview && !preview.toLowerCase().endsWith(".safetensors")) {
    throw new Error("预览只能选 on / off / auto / linear，或选一个 VAE 模型文件");
  }
  return { models, loras, seed, vram_budget, preview };
}

// 体检只取模型与 LoRA 当前填写的值，不管种子 / 显存是否合法
function collectTelaWeights(cfg) {
  const models = {};
  cfg.querySelectorAll("[data-tela-model]").forEach((el) => {
    models[el.dataset.telaModel] = el.value.trim();
  });
  const loras = [];
  cfg.querySelectorAll(".jp2-tela-lora-row").forEach((row) => {
    const file = row.querySelector(".jp2-tela-name").value.trim();
    if (!file) return;
    const weight = Number(row.querySelector(".jp2-tela-weight").value);
    loras.push({
      file,
      weight: Number.isFinite(weight) ? weight : 1,
      mode: row.querySelector(".jp2-tela-mode").value,
    });
  });
  return { models, loras };
}

async function checkTelaConfig(section) {
  const cfg = section.querySelector(".jp2-tela-cfg");
  const box = section.querySelector(".jp2-tela-check");
  if (!box) return;
  box.replaceChildren(noteBlock({ tone: "info", text: "正在体检 Tela 配置…" }));
  let data;
  try {
    data = await postJSON("/h3jianpu2/tela/check", cfg ? collectTelaWeights(cfg) : {});
    if (!data?.ok) throw new Error(data?.error || "体检失败");
  } catch (error) {
    box.replaceChildren(noteBlock({
      tone: "bad", text: "体检失败", lines: [String(error?.message || error)],
    }));
    return;
  }
  const s = data.summary || {};
  const exe = data.tela || {};
  const warnings = data.warnings || [];
  const healthy = Boolean(exe.ok) && !s.missing && !s.empty;
  const lines = [];
  lines.push(exe.ok
    ? `✓ tela 可执行文件：${exe.path}`
    : `✕ tela 可执行文件找不到：${exe.error || ""}`);
  for (const item of data.items || []) {
    const name = `${item.label}（${item.folder}）`;
    if (item.status === "ok") {
      const extra = (item.paths.length > 1) ? `（另有 ${item.paths.length - 1} 处同名）` : "";
      lines.push(`✓ ${name}：${item.value} → 找到 ${item.paths[0]}${extra}`);
    } else if (item.status === "empty") {
      lines.push(`! ${name}：没填，Tela 会用默认值`);
    } else {
      lines.push(`✕ ${name}：${item.value || "未填写"} 不在对应目录；已查 ${(item.roots || []).join("；")}`);
    }
  }
  for (const warning of warnings) lines.push(`! ${warning}`);
  const title = (healthy ? "体检 Tela 配置" : "体检 Tela 配置：有问题")
    + ` · 模型 ${s.ok || 0} 项在目录里`
    + (s.missing ? `，${s.missing} 项找不到` : "")
    + (s.empty ? `，${s.empty} 项没填` : "")
    + (warnings.length ? `，${warnings.length} 条提醒` : "");
  box.replaceChildren(noteBlock({
    tone: healthy ? "ok" : "bad",
    text: title,
    lines: lines.length ? lines : ["没发现问题。"],
  }));
  if (healthy) toast(warnings.length ? "Tela 体检通过（有提醒，见上方）" : "Tela 体检通过", "ok");
  else toast("Tela 体检发现问题，见上方结果", "bad");
}

async function saveTelaConfig(cfg) {
  let payload;
  try {
    payload = collectTelaConfig(cfg);
  } catch (error) {
    toast("保存失败：" + (error?.message || error), "bad");
    return;
  }
  try {
    const data = await postJSON("/h3jianpu2/tela/config", payload);
    if (!data?.ok) throw new Error(data?.error || "保存失败");
    toast("Tela 配置已保存，下次运行生效", "ok");
  } catch (error) {
    toast("保存失败：" + (error?.message || error), "bad");
  }
}

async function restoreTelaConfig(cfg) {
  if (!cfg._telaDefault) { toast("还没读到默认配置", "bad"); return; }
  try {
    const data = await postJSON("/h3jianpu2/tela/config", cfg._telaDefault);
    if (!data?.ok) throw new Error(data?.error || "恢复失败");
    fillTelaConfig(cfg, data.config, cfg._telaLoraModes || TELA_LORA_MODES);
    toast("已恢复默认配置并保存", "ok");
  } catch (error) {
    toast("恢复失败：" + (error?.message || error), "bad");
  }
}

async function useTelaMode(mode) {
  try {
    const data = await postJSON("/h3jianpu2/wf/engine", { motion: "tela", tela_mode: mode });
    if (!data?.ok) throw new Error(data?.error || "切换失败");
    wfEngine = data.engine;
    paintPage();
    toast("Tela 模式已切到 " + mode, "ok");
  } catch (error) {
    toast("切换 Tela 模式失败：" + (error?.message || error), "bad");
  }
}

function workflowSection(kind, label, items) {
  const box = mk("div", "jp2-wf-section");
  const head = mk("div", "jp2-wf-sec-head");
  head.appendChild(mk("b", null, label));

  const current = items.find((item) => item.active);
  head.appendChild(mk("span", null, current ? `使用中：${current.name}` : "还没选使用中的"));

  const add = mk("button", "jp2-btn jp2-btn-sm", "导入到这一栏…");
  add.type = "button";
  add.addEventListener("click", () => pickWorkflowFile(kind));
  head.appendChild(add);
  box.appendChild(head);

  if (!items.length) {
    const hint = kind === "depth"
      ? "这一栏还没有工作流。点右边「导入到这一栏…」选一个转深度的 json，会存进 ui/深度视频 文件夹。"
      : "这一栏还没有工作流。点右边「导入到这一栏…」选画布 json，会存进对应的分栏文件夹。";
    box.appendChild(mk("div", "jp2-wf-empty", hint));
    return box;
  }

  const list = mk("div", "jp2-wf-list");
  for (const item of items) list.appendChild(workflowRow(item));
  box.appendChild(list);
  return box;
}

function workflowRow(item) {
  const row = mk("div", "jp2-wf-row" + (item.active ? " jp2-on" : ""));

  const tone = item.ok ? "ok" : item.has_api ? "bad" : "none";
  const info = mk("div", "jp2-wf-info");
  const nameLine = mk("div", "jp2-wf-name");
  nameLine.appendChild(mk("span", null, item.name));
  if (item.source === "builtin") nameLine.appendChild(mk("span", "jp2-tag", "内置"));
  if (item.active) nameLine.appendChild(mk("span", "jp2-tag jp2-tag-on", "使用中"));
  if (item.has_api) {
    nameLine.appendChild(mk("span", "jp2-tag", "API 已生成"));
  } else {
    nameLine.appendChild(mk("span", "jp2-tag jp2-tag-off", "未生成 API"));
  }
  info.appendChild(nameLine);

  const bindings = item.bindings || {};
  const meta = mk("div", "jp2-wf-meta");
  if (item.io_text) {
    // 这一行说的是程序目录里那份接口定义：导入时拿它卡的，跑的时候也按它取输入输出
    meta.textContent = item.io_text;
  } else if (bindings.source_video && bindings.save_video) {
    meta.textContent = `输入 ${bindings.source_video.class}「${bindings.source_video.title}」`
      + ` → 输出 ${bindings.save_video.class}「${bindings.save_video.title}」`;
  } else if (item.has_api && item.bound === false) {
    meta.textContent = "已入库，未接入：输入 / 输出和这一栏的接口定义对不上，点「体检」看差在哪";
  } else {
    meta.textContent = item.has_api
      ? "还没认出输入 / 输出，点「体检」看原因"
      : "导入后自动生成 API 并检查输入 / 输出";
  }
  info.appendChild(meta);

  if (item.problems?.length) {
    info.appendChild(mk("div", "jp2-wf-prob", item.problems.join("；")));
  }

  const ops = mk("div", "jp2-wf-ops");
  // 四个位置固定：编辑 / 使用 / 体检 / 删除。导入不放在行里 ——
  // 那是「导入工作流…」「导入到这一栏…」的活，行里只表达「用哪套」。
  // 没转 API 的内置那份，「使用」会先转一次再切过去。
  ops.appendChild(rowButton("编辑", () => editWorkflow(item), null,
    "把这份画布载进来，改完点顶上「保存到导演台」"));

  const hint = item.active
    ? "导演台正在用这一套"
    : item.has_api
      ? "让导演台改用这一套"
      : "还没转成 API，点这里会先转一次再切过来";
  ops.appendChild(rowButton("使用", () => useWorkflow(item), null, hint, item.active));

  ops.appendChild(rowButton("体检", () => checkWorkflow(item.name), null,
    item.has_api ? "检查强约束（缺了跑不了）和高级配置提醒" : "先转成 API 才能体检",
    !item.has_api));

  ops.appendChild(rowButton("删除", () => deleteWorkflow(item), "jp2-danger",
    item.source === "user" ? "从仓库里删掉这份拷贝" : "内置文件在插件目录里，仓库中没有可删的拷贝",
    item.source !== "user"));

  row.append(mk("span", "jp2-dot " + tone), info, ops);
  return row;
}

/** 「使用」：没 API 就先转一次（内置那份懒加载），再切过去。 */
async function useWorkflow(item) {
  if (!item.has_api) {
    const ok = await importBuiltin(item.name, item.kind);
    if (!ok) return;   // 失败原因 importBuiltin 已经写在页面上
  }
  await activateWorkflow(item.name, item.kind);
}

function rowButton(text, onClick, extra, hint, disabled) {
  const btn = mk("button", "jp2-btn jp2-btn-sm" + (extra ? " " + extra : ""), text);
  btn.type = "button";
  if (disabled) {
    btn.disabled = true;
  } else if (typeof onClick === "function") {
    btn.addEventListener("click", onClick);
  }
  if (hint) btn.title = hint;
  return btn;
}

function looksLikeApiJson(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) return false;
  return Object.values(data).every((node) => node && typeof node === "object" && "class_type" in node);
}

/** 画布里有、本机没注册的节点类型（纯前端虚拟节点 / 子图不算）。 */
function missingNodeTypes(workflow) {
  const registry = window.LiteGraph?.registered_node_types;
  if (!registry || !Array.isArray(workflow?.nodes)) return [];
  const skip = new Set(["Reroute", "PrimitiveNode", "Note", "MarkdownNote", "Subgraph"]);
  for (const sub of workflow?.definitions?.subgraphs || []) {
    if (sub?.id) skip.add(sub.id);
  }
  const missing = new Set();
  for (const info of workflow.nodes) {
    const type = info?.type;
    if (!type || skip.has(type) || registry[type]) continue;
    missing.add(type);
  }
  return [...missing];
}

/** API 里有几个「壳条目」：占着节点位却没有 class_type（子图实例没被展开的残渣）。 */
function apiShellCount(prompt) {
  let shells = 0;
  for (const node of Object.values(prompt || {})) {
    if (!(node && typeof node === "object" && typeof node.class_type === "string" && node.class_type.trim())) {
      shells += 1;
    }
  }
  return shells;
}

/** API 里的连线指向不存在的节点 = 有节点没转出来（典型：临时图不认子图实例）。
 *  返回 ["#836.refined → #851", …] 这种一句话列表，空数组 = 干净。 */
function danglingRefs(prompt) {  const bad = [];
  for (const [nid, node] of Object.entries(prompt || {})) {
    for (const [key, value] of Object.entries(node?.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string"
          && !(value[0] in prompt)) {
        bad.push(`#${nid}.${key} → #${value[0]}`);
      }
    }
  }
  return bad;
}

/**
 * 画布 json → API。用临时 LGraph 跑 ComfyUI 自己的 graphToPrompt，
 * 旁路 / Reroute / Primitive 都由官方处理；当前画布和选中状态一点不动。
 */
async function workflowToApi(workflow, name) {
  const Ctor = window.LGraph || window.LiteGraph?.LGraph || app.graph?.constructor;
  if (typeof Ctor !== "function") {
    throw new Error("当前前端拿不到 LGraph，没法把画布转成 API（请升级 ComfyUI 前端）");
  }

  // 转换前先看节点装没装：缺插件的节点会被静默丢掉，最后只剩一句「找不到输出」
  const missing = missingNodeTypes(workflow);
  if (missing.length) {
    throw new Error(`本机没装这些节点：${missing.join("、")} —— 先把对应插件装好再导入`);
  }

  const graph = new Ctor();
  // 有些节点的 onConfigure 会顺手摸 canvas；临时图借一个，别让它因此炸掉
  if (app.canvas) graph.canvas = app.canvas;
  try {
    graph.configure(workflow);
  } catch (error) {
    throw new Error(`画布解析失败：${error?.message || error}`);
  }
  graph.extra = graph.extra || {};
  if (!graph._nodes?.length) throw new Error("画布解析后没有任何节点，确认导出的是工作流 json");

  // 一、直接转临时图（不动当前画布），多数版本到这一步就成了。
  // 但临时图 configure 认不出子图实例（type 是 UUID）——实例被转成「有条目没 class_type」
  // 的壳（2026-12-04 实测：壳条目还在，悬空检查只看引用存不存在，就放行了残次品，
  // 后端丢壳后连线悬空把导入拒了）。壳也是失败，一样改走下面画到真画布的那条路。
  let why = "";
  try {
    const prompt = pickPrompt(await app.graphToPrompt(graph));
    if (looksLikeApiJson(prompt)) {
      const shells = apiShellCount(prompt);
      if (!shells && !danglingRefs(prompt).length) return prompt;
      why = shells
        ? `临时图展开子图失败（${shells} 个壳条目），改走画布展开`
        : `临时图展开子图失败（${danglingRefs(prompt).slice(0, 3).join("、")}），改走画布展开`;
    } else {
      why = `转出来的是 ${describeShape(prompt)}`;
    }
  } catch (error) {
    why = String(error?.message || error);
  }

  // 二、转不出来就把图画到真画布上再转 —— 跟「手动载入后按 Ctrl+S」同一条路，
  // 子图和 Set/Get 全由前端自己处理；转完把原画布还原，用户看不出动过。
  if (typeof app.loadGraphData !== "function") {
    throw new Error(`转换失败：${why}`);
  }
  // 记住当前页：把导入的图画到画布会新建一页，转完必须切回原来那页（比如 abc.json），
  // 否则用户停在 ComfyUI 自动开的 unsaved workflow 上，以为工作流被顶替了。
  const home = activeTab();
  const tabs = wfTabs();
  let backup = null;
  try { backup = app.graph?.serialize?.() || null; } catch { backup = null; }
  let tmpTab = null;
  try {
    // 这一步必须确认画布真换过去了：loadGraphData 在 configure 出错时是 return false，
    // 不认返回值的话，下面 graphToPrompt() 转的是**原来那张画布**（导演台），
    // 于是「动作迁移」的 API 就变成了导演台节点 —— 2026-12-02 就这么写坏过。
    const ok = await app.loadGraphData(workflow, true, true);
    tmpTab = activeTab();     // loadGraphData 自动开的那页，转完关掉
    let shown = null;
    try { shown = app.graph?.serialize?.() || null; } catch { shown = null; }
    if (ok === false || graphOverlap(workflow, shown) < 0.8) {
      throw new Error(`没法把「${name || "这套工作流"}」画到画布上（载入被拒），已中止 —— 不会拿当前画布顶替`);
    }
    const prompt = pickPrompt(await app.graphToPrompt());
    if (!looksLikeApiJson(prompt)) {
      throw new Error(`画到画布上也转不出 API（${describeShape(prompt)}）`);
    }
    const dangling = danglingRefs(prompt);
    if (dangling.length) {
      throw new Error(`画到画布上仍转不全（悬空引用 ${dangling.slice(0, 3).join("、")}）—— 换个 ComfyUI 前端版本再试`);
    }
    return prompt;
  } finally {
    if (backup) {
      // 还原到原来的页：第 4 个参数带上 home，裸 loadGraphData 又会新开一个 unsaved 页。
      // 还原失败也别盖掉真正的错误。
      try { await app.loadGraphData(backup, true, true, home || undefined); } catch { /* ignore */ }
    }
    // 关掉转换时自动开的那页，别在页签栏留一个 unsaved workflow
    if (tmpTab && tabs && typeof tabs.closeWorkflow === "function" && !sameTab(tmpTab, home)) {
      try { await tabs.closeWorkflow(tmpTab, { warnIfUnsaved: false }); } catch { /* ignore */ }
    }
  }
}

/** graphToPrompt 的外壳各版本不同：{output} / {prompt} / 直接节点表。 */
function pickPrompt(result) {
  const first = result?.output ?? result;
  if (looksLikeApiJson(first)) return first;
  const inner = first?.prompt ?? first?.output ?? result?.prompt;
  return looksLikeApiJson(inner) ? inner : first;
}

/** 描述一个值的形状（报错用，别让用户只能看到「不是 API 格式」）。 */
function describeShape(value) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value !== "object") return typeof value;
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  const keys = Object.keys(value);
  if (!keys.length) return "空对象";
  const head = keys.slice(0, 3).map((key) => {
    const item = value[key];
    if (item === null) return `${key}: null`;
    if (typeof item !== "object") return `${key}: ${typeof item}`;
    if (Array.isArray(item)) return `${key}: 数组`;
    const sub = Object.keys(item).slice(0, 3);
    return `${key}: {${sub.join("/") || "空"}}`;
  });
  return `${keys.length} 个键 —— ${head.join("，")}`;
}

function pickWorkflowFile(kind) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.style.display = "none";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.remove();
    if (file) importWorkflowFile(file, kind);
  });
  cfgRoot?.appendChild(input) || document.body.appendChild(input);
  input.click();
}

async function importWorkflowFile(file, kind) {
  wfNote = { tone: "info", text: `正在解析「${file.name}」…` };
  paintPage();
  try {
    const text = await file.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("这不是一个合法的 json 文件");
    }
    const name = file.name.replace(/\.json$/i, "").replace(/_api$/i, "");
    const exists = (wfData?.items || []).some((item) => item.name === name && item.source === "user");
    if (exists && !window.confirm(`已经有同名工作流「${name}」，覆盖它的 API 和契约？`)) {
      wfNote = null;
      paintPage();
      return;
    }

    let ui = null;
    let apiJson = data;
    if (!looksLikeApiJson(data)) {
      ui = data?.workflow && typeof data.workflow === "object" ? data.workflow : data;
      if (!Array.isArray(ui?.nodes)) {
        throw new Error("既不是 API 格式（{id: {class_type, inputs}}），也不像画布工作流（缺 nodes 数组）");
      }
      wfNote = { tone: "info", text: "正在用 ComfyUI 自己的转换器生成 API…" };
      paintPage();
      apiJson = await workflowToApi(ui, name);
    }
    await postImport(name, ui, apiJson, kind);
  } catch (error) {
    wfNote = { tone: "bad", text: "导入失败", lines: [String(error?.message || error)] };
    paintPage();
  }
}

async function importBuiltin(name, kind) {
  wfNote = { tone: "info", text: `正在把内置「${name}」转成 API…` };
  paintPage();
  try {
    const res = await api.fetchApi(`${WF_ROOT}/get?name=${encodeURIComponent(name)}`);
    const data = await wfRead(res);
    if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    const apiJson = await workflowToApi(data.workflow, name);
    const saved = await postImport(name, data.workflow, apiJson, kind);
    return Boolean(saved?.ok);
  } catch (error) {
    wfNote = { tone: "bad", text: "导入失败", lines: [String(error?.message || error)] };
    paintPage();
    return false;
  }
}

/**
 * 首次安装的初始化：user/h3jianpu2 目录还不存在时，把 workflows/default/ 里的
 * 三套默认工作流（深度 / 一采 / 二采）自动导入并设为各栏「使用中」——小白装完即用。
 *
 * 走的就是设置页手动导入那条链路（get → workflowToApi → /wf/import），
 * 契约校验、栏位归属复核、active 配置一个不少。目录存在就跳过：
 * 用户删光工作流是故意的，不再塞回来。本次会话只试一次，失败提示去设置页手动导。
 */
let wfInitTried = false;
async function autoInitDefaults() {
  if (wfInitTried) return;
  wfInitTried = true;
  try {
    const res = await api.fetchApi(`${WF_ROOT}/init-status`);
    const data = await wfRead(res);
    if (!data?.ok || !data.needed) return;
    const list = Array.isArray(data.defaults) ? data.defaults : [];
    if (!list.length) return;
    const done = [];
    const failed = [];
    for (const item of list) {
      try {
        const got = await api.fetchApi(`${WF_ROOT}/get?name=${encodeURIComponent(item.name)}`);
        const info = await wfRead(got);
        if (!info?.ok) throw new Error(info?.error || `HTTP ${got.status}`);
        const apiJson = await workflowToApi(info.workflow, item.name);
        const saved = await putWorkflow(item.name, info.workflow, apiJson, item.kind);
        if (saved?.ok) done.push(item.name);
        else failed.push(`${item.name}：${saved?.error || "导入被拒"}`);
      } catch (error) {
        failed.push(`${item.name}：${error?.message || error}`);
      }
    }
    if (failed.length) {
      toast(`默认工作流自动导入没全成（${done.length}/${list.length}）：${failed[0]}`
        + (failed.length > 1 ? ` 等 ${failed.length} 项` : "") + " —— 可在设置页手动导入", "bad");
    } else if (done.length) {
      toast(`首次使用：已自动导入 ${done.length} 套默认工作流（深度 / 一采 / 二采），可以直接开跑`, "ok");
    }
  } catch { /* 后端还没重启（没有这个接口）：本次会话跳过，不影响使用 */ }
}

/** 落盘一份工作流（导入 / 画布保存都走这里）。返回后端原始响应。 */
async function putWorkflow(name, ui, apiJson, kind) {
  const res = await api.fetchApi(`${WF_ROOT}/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ui, api: apiJson, kind }),
  });
  return await wfRead(res);
}

async function postImport(name, ui, apiJson, kind) {
  const data = await putWorkflow(name, ui, apiJson, kind);
  if (!data?.ok) {
    const lines = [...(data?.problems || [])];
    if (String(data?.error || "").includes("不是 API 格式")) {
      lines.unshift(`前端送出的 api：${describeShape(apiJson)}`);
    }
    wfNote = { tone: "bad", text: data?.error || "导入失败", lines };
    paintPage();
    return null;
  }

  const io = data.io || {};
  const lines = [];
  for (const spec of io.inputs || []) {
    lines.push(`输入：${spec.class}「${spec.title}」${spec.required ? " · 必填" : " · 可选"}`);
  }
  for (const spec of io.outputs || []) {
    lines.push(`输出：${spec.class}「${spec.title}」`);
  }
  // 老后端只回 bindings 的情况，退回老写法
  const bindings = lines.length ? {} : (data.contract?.bindings || {});
  if (bindings.source_video) {
    lines.push(`输入：${bindings.source_video.class}「${bindings.source_video.title}」`
      + ` · 写 ${bindings.source_video.key}`);
  }
  if (bindings.save_video) {
    lines.push(`输出：${bindings.save_video.class}「${bindings.save_video.title}」`
      + ` · 读 ${bindings.save_video.key}`);
  }
  let tone = "ok";
  for (const note of data.notes || []) {
    if (note.level === "error") tone = "bad";
    lines.push(`${note.level === "error" ? "\u2715" : "!"} ${note.text}`);
  }
  wfNote = { tone, text: `「${name}」已导入`, lines };
  await loadWorkflows();
  return data;
}

async function activateWorkflow(name, kind) {
  try {
    const res = await api.fetchApi(`${WF_ROOT}/active`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, kind }),
    });
    const data = await wfRead(res);
    if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    wfNote = { tone: "ok", text: `已切换到「${name}」` };
  } catch (error) {
    wfNote = { tone: "bad", text: "切换失败", lines: [String(error?.message || error)] };
  }
  await loadWorkflows();
}

async function checkWorkflow(name) {
  wfNote = { tone: "info", text: `正在体检「${name}」…` };
  paintPage();
  try {
    const res = await api.fetchApi(`${WF_ROOT}/check?name=${encodeURIComponent(name)}`);
    const data = await wfRead(res);
    if (!data?.ok) {
      wfNote = { tone: "bad", text: data?.error || "体检没过", lines: data?.problems || [] };
    } else {
      const bindings = data.contract?.bindings || {};
      const lines = [];
      if (bindings.source_video) {
        lines.push(`输入：${bindings.source_video.class}「${bindings.source_video.title}」`
          + ` · 写 ${bindings.source_video.key}`);
      }
      if (bindings.save_video) {
        lines.push(`输出：${bindings.save_video.class}「${bindings.save_video.title}」`
          + ` · 读 ${bindings.save_video.key}`);
      }
      let bad = false;
      let warns = 0;
      for (const note of data.notes || []) {
        if (note.level === "error") bad = true;
        else warns += 1;
        lines.push(`${note.level === "error" ? "\u2715" : "!"} ${note.text}`);
      }
      const head = `体检「${name}」`
        + (bad ? "：有错误，跑不了" : (warns ? `：能跑，${warns} 条高级配置提醒` : "：通过"));
      wfNote = { tone: bad ? "bad" : "ok", text: head, lines: lines.length ? lines : ["没发现问题。"] };
    }
  } catch (error) {
    wfNote = { tone: "bad", text: "体检失败", lines: [String(error?.message || error)] };
  }
  paintPage();
}

async function deleteWorkflow(item) {
  if (!window.confirm(`删除「${item.name}」的 API 和契约？\n只删 user 目录里的副本，内置文件不动。`)) return;
  try {
    const res = await api.fetchApi(`${WF_ROOT}/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: item.name }),
    });
    const data = await wfRead(res);
    if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    wfNote = { tone: "ok", text: `已删除「${item.name}」` };
  } catch (error) {
    wfNote = { tone: "bad", text: "删除失败", lines: [String(error?.message || error)] };
  }
  await loadWorkflows();
}

// ---------- 编辑：载入画布 → 改 → 保存回导演台 ----------

let editingWf = null;        // {name, kind}
let editHome = null;         // 编辑前那一页（导演台就在这一页里），保存完切回它
let editTab = null;          // 编辑时新开的那一页，保存完关掉它
let editSnapshot = null;     // 兜底：认不到页签管理接口时，用这份快照把画布换回去
// 打开编辑时载进来的那份工作流。存盘前拿它比对画布：页签切换失败时画布会停在
// 原来那张（导演台），不复核就会把「动作迁移」存成导演台 —— 2026-12-02 踩过。
let editExpect = null;
let editBar = null;
let editParts = null;        // {hint}
let savingEdit = false;

/**
 * ComfyUI 的工作流页签管理接口（打开 / 关闭 / 取当前页）。
 *
 * 各版本挂法不一样（1.5x 在 app.extensionManager.workflow，老版叫
 * workflowManager），所以不写死路径：认「同时有 openWorkflow 和 closeWorkflow」
 * 的那个对象，找不到就返回 null，调用方退回快照方案。
 */
function wfTabs() {
  const usable = (value) => (value && typeof value === "object"
    && typeof value.openWorkflow === "function"
    && typeof value.closeWorkflow === "function") ? value : null;
  const direct = usable(app?.extensionManager?.workflow) || usable(app?.workflowManager);
  if (direct) return direct;
  const em = app?.extensionManager;
  if (!em || typeof em !== "object") return null;
  for (const key of Object.keys(em)) {
    let hit = null;
    try {
      hit = usable(em[key]);
    } catch {
      hit = null;      // 有些键是 getter，读一下就可能抛
    }
    if (hit) return hit;
  }
  return null;
}

/** 当前显示的这一页（拿不到就 null）。 */
function activeTab() {
  const tabs = wfTabs();
  try {
    return tabs?.activeWorkflow || null;
  } catch {
    return null;
  }
}

/**
 * 一页的稳定标识：优先 path（workflows/编辑-X.json），拿不到再退 key / id / filename / name。
 *
 * 不能拿对象本身当标识：ComfyUI 把工作流放进响应式容器里，activeWorkflow 读回来的是
 * 代理对象，跟 createNewTemporary 交给我们那个原始对象永远不是同一个；切走再切回时
 * 对象也可能重建。有些版本/入口拿到的还是 ref（{value: workflow}），所以往里再剥一层。
 */
function tabKey(tab) {
  const pick = (obj) => {
    for (const field of ["path", "key", "id", "filename", "name"]) {
      let value = null;
      try {
        value = obj[field];
      } catch {
        value = null;        // 某些字段是 getter，读一下可能抛
      }
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  let cur = tab;
  for (let depth = 0; depth < 3 && cur && typeof cur === "object"; depth += 1) {
    const key = pick(cur);
    if (key) return key;
    let inner = null;
    try {
      inner = cur.value;    // ref 包一层的情况
    } catch {
      inner = null;
    }
    if (!inner || inner === cur || typeof inner !== "object") break;
    cur = inner;
  }
  return "";
}

function sameTab(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const key = tabKey(a);
  return !!key && key === tabKey(b);
}

/**
 * 这页还开着吗：只认 openWorkflows（和「当前页」），不认 workflows 全量列表。
 *
 * 关掉的临时页可能还躺在 workflows 里，findTab 会把它捞回来——拿这种死页对象去
 * activatePage，会把那份内容载进**当前页**的画布：当前页（比如 aaa.json）被顶成
 * 编辑内容，一存盘原工作流就写坏了，页签状态也会乱（2026-12-04 真踩过）。
 */
function tabStillOpen(key) {
  if (!key) return false;
  if (tabKey(activeTab()) === key) return true;
  const tabs = wfTabs();
  if (!tabs) return false;
  let list = null;
  try {
    list = tabs.openWorkflows;
  } catch {
    list = null;
  }
  if (list && typeof list[Symbol.iterator] === "function") {
    for (const tab of list) {
      if (tabKey(tab) === key) return true;
    }
  }
  return false;
}

/**
 * 按标识从工作流列表里取回「那一页」。
 *
 * 打开页签时最好传列表里的那个对象（store 自己的代理），而不是我们手里那份原始对象：
 * 后者可能已经被 store 换掉/卸载过，传进去会开出一页重复的。
 */
function findTab(key) {
  const tabs = wfTabs();
  if (!tabs || !key) return null;
  // openWorkflows 只含打开着的（要切回的那页就在里面），workflows 是全部，兜底用
  for (const field of ["openWorkflows", "workflows"]) {
    let list = null;
    try {
      list = tabs[field];
    } catch {
      list = null;
    }
    if (!list || typeof list[Symbol.iterator] !== "function") continue;
    for (const tab of list) {
      if (tabKey(tab) === key) return tab;
    }
  }
  return null;
}

function toast(text, tone) {
  const el = mk("div", "jp2-toast" + (tone ? " " + tone : ""), text);
  document.body.appendChild(el);
  setTimeout(() => el.remove(), tone === "bad" ? 8000 : 4000);
}

/** 画布上是不是还挂着导演台那颗节点（= 页签/画布根本没切过去）。 */
function canvasIsDirector(graph) {
  return (graph?.nodes || []).some((node) => node && node.type === "H3JianpuMotion");
}

/**
 * 这张画布和那份工作流有多像（0~1，按节点 id 的重合率算）。
 *
 * 只比数量不够：导演台 1 个节点、深度视频 7 个，别的画布也可能刚好凑出同样的数。
 * id 是画布上唯一且稳定的东西；前端载入时的「旧 reroute 迁移」最多增删几个节点，
 * 所以按 0.8 当门槛 —— 真正载进来的能过，压根没换图的（重合率 0）一定过不了。
 */
function graphOverlap(want, got) {
  const ids = new Set(((want?.nodes) || []).map((node) => String(node?.id)));
  if (!ids.size) return 1;          // 没有参照物就不拦
  const has = ((got?.nodes) || []).filter((node) => ids.has(String(node?.id))).length;
  return has / ids.size;
}

async function editWorkflow(item) {
  try {
    const res = await api.fetchApi(`${WF_ROOT}/get?name=${encodeURIComponent(item.name)}`);
    const data = await wfRead(res);
    if (!data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    const wf = data.workflow;
    if (!Array.isArray(wf?.nodes)) {
      throw new Error("这套工作流没有画布版本（只有 API），重新导入一次再编辑");
    }
    if (typeof app.loadGraphData !== "function") {
      throw new Error("当前 ComfyUI 前端不支持从外部载入画布，请升级前端");
    }

    // 导演台在哪一页：编辑期间那一页保持不动，保存完直接切回去（不再新开一页装导演台）
    const tabs = wfTabs();
    const home = activeTab();
    const snapshot = app.graph.serialize();

    closeSettings();

    // 编辑在新开的一页里做。改坏了大不了关掉这一页，原来那页没动过
    let tab = null;
    if (tabs && typeof tabs.createNewTemporary === "function") {
      try {
        tab = tabs.createNewTemporary(`编辑-${item.name}.json`, wf);
      } catch {
        tab = null;      // 建不出来就走默认临时页，反正保存完也会关掉
      }
    }

    // 载入要认返回值：ComfyUI 1.53 的 loadGraphData 在 configure 抛错时是
    // **return false**，不是 throw —— 只 try/catch 会以为成功了，画布其实还停在
    // 导演台那张。然后用户一点「保存到导演台」，导演台就被存成了这套工作流
    // （2026-12-02 真踩过：动作迁移.json 被 1 个 H3JianpuMotion 节点顶替）。
    let loadError = null;
    const loadInto = async (page) => {
      try {
        const ok = await app.loadGraphData(wf, true, true, page);
        return ok !== false;
      } catch (error) {
        loadError = error;
        return false;
      }
    };
    const dropTab = async () => {
      if (!tab || !tabs || typeof tabs.closeWorkflow !== "function") return;
      try {
        await tabs.closeWorkflow(tab, { warnIfUnsaved: false });
      } catch { /* 关不掉只是多一页，不影响判断 */ }
      tab = null;
    };

    let loaded = await loadInto(tab || undefined);
    if (!loaded && tab) {
      loaded = await loadInto(undefined);   // 带页签载入失败，退回默认临时页
      if (loaded) tab = null;
    }
    if (!loaded) {
      await dropTab();
      const why = loadError ? `：${loadError.message || loadError}` : "（多半缺节点，或前端不支持里面的子图）";
      throw new Error(`「${item.name}」的画布没载进来${why}。已拦下 —— 没开编辑页，也没动磁盘上的文件`);
    }

    // 「载入成功」也可能压根没换图（切页没生效）：拿载进来的节点 id 复核一遍
    const shownGraph = app.graph.serialize();
    if (canvasIsDirector(shownGraph) || graphOverlap(wf, shownGraph) < 0.8) {
      await dropTab();
      throw new Error(`「${item.name}」没换到画布上（画布还停在原来那张），已拦下；先点一下别的页签再回来重试`);
    }

    // 以「载入完当前真的是哪一页」为准：createNewTemporary 拿不到时是 ComfyUI 自己开的临时页，
    // 记错这一页，保存时就会判成「人不在编辑页」、保存完还会关错页
    const shown = activeTab();
    const editPage = tabKey(shown) && !sameTab(shown, home) ? shown : (tab || shown);

    showEditBar({ name: item.name, kind: item.kind || "motion" },
      { home, tab: editPage, snapshot, expect: wf });
    toast(`已新开一页「编辑-${item.name}」，改完点「保存到导演台」（存完关掉这一页，回到原来那页）`, "ok");
  } catch (error) {
    wfNote = { tone: "bad", text: "打开编辑失败", lines: [String(error?.message || error)] };
    paintPage();
  }
}

function showEditBar(target, backup) {
  hideEditBar();
  editingWf = target;
  editHome = backup?.home || null;
  editTab = backup?.tab || null;
  editSnapshot = backup?.snapshot || null;
  editExpect = backup?.expect || null;      // 存盘前拿它复核画布，见 saveEditedWorkflow
  const bar = mk("div", "jp2-editbar");
  const name = mk("span", "jp2-editname", `编辑中：${target.name}`);
  const hint = mk("span", "jp2-edithint",
    "改完保存就关掉这一页、回到导演台那页（Ctrl+S 只会存进 ComfyUI 自己的工作流列表）");
  const save = mk("button", "jp2-btn jp2-primary jp2-btn-sm", "保存到导演台");
  save.type = "button";
  save.addEventListener("click", () => saveEditedWorkflow(save));

  bar.append(name, hint, save);
  document.body.appendChild(bar);
  editBar = bar;
  editParts = { hint, save };
}

function hideEditBar() {
  editingWf = null;
  editHome = null;
  editTab = null;
  editSnapshot = null;
  editExpect = null;
  editParts = null;
  editBar?.remove();
  editBar = null;
}

/**
 * 真把某一页的画布切上来（不只是挪「当前页」标记）。
 *
 * `workflow.openWorkflow(page)` 只改 activeWorkflow，画布停在原来那张 —— 页签名字换了、
 * 内容没换，这时候一保存就把别人的图写进这一页的名字里。切页必须走 loadGraphData，
 * 跟 ComfyUI 自己的页签点击一致。
 */
async function activatePage(page, state) {
  if (!page || !state || typeof app.loadGraphData !== "function") return false;
  // 认返回值：configure 抛错时 ComfyUI 是 return false，不是 throw（见 editWorkflow 那段）
  const ok = await app.loadGraphData(state, true, true, page);
  return ok !== false;
}

/**
 * 保存完回导演台：把导演台那页的画布换回来，关掉编辑时新开的那一页。
 *
 * 坑（已踩）：以前只调 `openWorkflow(home)` —— 那只是把「当前页」这个标记挪过去，
 * **画布还停在深度图那张**。于是 aaa.json 页签看上去被深度视频顶替了：页签名字还是
 * aaa，里面却是深度节点，一按 Ctrl+S 就把 aaa.json 写成别人的工作流。
 *
 * 正确姿势跟 ComfyUI 自己切页一致：`loadGraphData(状态, true, true, home)`。
 * 它载入前会先把当前画布收回「当前页」（此刻仍是编辑页，正好落回编辑页），
 * 载入后再把 home 设为当前页 —— 顺序对了，两边都不会串。
 */
async function backToDirector() {
  const home = editHome;
  const tab = editTab;
  const snapshot = editSnapshot;
  const state = snapshot || (home && home.activeState) || null;
  hideEditBar();

  const tabs = wfTabs();
  if (tabs && home) {
    try {
      if (await activatePage(home, state)) {
        if (tab && !sameTab(tab, home)) {
          try {
            await tabs.closeWorkflow(tab, { warnIfUnsaved: false });
          } catch { /* 关不掉只是多一页，不影响结果 */ }
        }
        return;
      }
    } catch (error) {
      toast(`切回导演台那一页失败：${error?.message || error}（改用快照恢复画布）`, "bad");
    }
  }

  // 兜底：认不到页签接口 / 切换失败，才退回到「把快照画回画布」
  if (!state || typeof app.loadGraphData !== "function") return;
  try {
    await app.loadGraphData(state, true, true);
  } catch (error) {
    toast(`画布没恢复成导演台：${error?.message || error}`, "bad");
  }
}

function editNote(text, bad) {
  if (!editParts) return;
  editParts.hint.textContent = text;
  editParts.hint.title = text;
  if (bad) editParts.hint.classList.add("jp2-editerr");
  else editParts.hint.classList.remove("jp2-editerr");
}

async function saveEditedWorkflow(button) {
  if (!editingWf || savingEdit) return;
  const target = editingWf;

  // 编辑条是挂在 body 上的，切到别的页它也还在。这时候按下去存的会是别人那一页的画布，
  // 直接拦掉 —— 宁可让用户切回去，也不替他猜「你想存哪一页」。
  //
  // 比较用 path 这类稳定标识，不比对象本身：ComfyUI 读回来的 activeWorkflow 是响应式
  // 代理，跟当初那个对象不是同一个，按对象比会把「明明还在编辑页」也拦下来。
  const now = activeTab();
  const nowKey = tabKey(now);
  const editKey = tabKey(editTab);
  // 编辑页还开着吗：没有页签接口的老前端认不了，按老口径放行（那时本来就不开新页）
  const editOpen = !editKey || !wfTabs() ? true : tabStillOpen(editKey);
  const elsewhere = editOpen && !!editKey && !!nowKey && nowKey !== editKey;
  if (editTab && elsewhere) {
    // 与其让用户自己找回来，不如直接把他送回编辑页，再让他按一次保存。
    // 这里同样要真把画布切过去：只挪「当前页」标记的话，下一次按保存存的就是别人那页。
    const page = findTab(editKey) || editTab;
    let switched = false;
    try {
      switched = await activatePage(page, page?.activeState);
    } catch {
      switched = false;
    }
    if (switched) {
      editNote("刚才在别的页上按的保存，已切回编辑页 —— 再点一次「保存到导演台」", true);
      toast("已切回编辑页，再点一次「保存到导演台」", "ok");
    } else {
      editNote("当前这一页不是正在编辑的那份，先切回「编辑中」那一页再保存", true);
      toast("先切回编辑中的那一页，再点「保存到导演台」", "bad");
    }
    return;
  }
  if (editTab && !editOpen) {
    // 编辑那一页已经被关掉了：画布上是谁已经说不清，也绝不再往画布载任何东西
    //（往当前页载入编辑内容 = aaa.json 被顶成编辑内容，2026-12-04 真踩过）。
    // 保存注定失败，这条编辑条（含「保存到导演台」按钮）也没必要留着 —— 整条撤掉，
    // 只留一条提示；要改就回导演台重新点「编辑」。
    hideEditBar();
    toast("编辑页已关闭，保存失败（原工作流没动）。要改就回导演台重新点「编辑」", "bad");
    return;
  }

  savingEdit = true;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "保存中…";
  editNote("正在把画布转成 API…", false);
  try {
    // 当前画布就是正在编辑的这套
    const ui = app.graph.serialize();
    // 存之前最后确认这两件事，任一不成立都不写盘：
    //   1) 画布上不该有导演台那颗节点（H3JianpuMotion 只属于导演台那张，永远不会是要编辑的工作流）
    //   2) 画布节点 id 要和打开时载进来那份对得上（页签切换失败时画布会停在原来那张）
    // 少了这一步，「动作迁移」就会被导演台顶替，而且当场毫无提示 —— 2026-12-02 真踩过。
    const same = graphOverlap(editExpect, ui);
    if (canvasIsDirector(ui) || same < 0.8) {
      throw new Error(`画布上不是「${target.name}」这套工作流（节点对得上 ${Math.round(same * 100)}%），`
        + "已拦下没保存；重新点一次「编辑」再改");
    }
    let apiJson = null;
    try {
      const result = await app.graphToPrompt();
      apiJson = result?.output || result;
    } catch (error) {
      throw new Error(`转 API 失败：${error?.message || error}`);
    }
    if (!looksLikeApiJson(apiJson)) {
      throw new Error("当前画布转不出 API（可能含前端专属节点或子图）");
    }

    const data = await putWorkflow(target.name, ui, apiJson, target.kind);
    if (!data?.ok) {
      const detail = [data?.error, ...(data?.problems || [])].filter(Boolean).join("；");
      editNote(detail || "保存失败", true);
      toast(`没保存成功：${data?.error || "见画布顶部"}`, "bad");
      return;
    }

    const errors = (data.notes || []).filter((note) => note.level === "error");
    if (data.bound === false) {
      const why = (data.problems || [])[0] || "输入 / 输出不唯一";
      editNote(`已保存，但还不能一键跑：${why}`, true);
      toast(`「${target.name}」已保存（未接入跑流程）`, "bad");
      return;
    }
    if (errors.length) {
      editNote(`已保存，但还不能跑：${errors.map((n) => n.text).join("；")}`, true);
      toast(`「${target.name}」已保存，但有 ${errors.length} 个问题要先处理`, "bad");
      return;
    }
    const warns = (data.notes || []).map((note) => note.text);
    editNote(warns.length ? `已保存 · ${warns.join("；")}` : "已保存 · 校验通过，可以直接跑", false);
    toast(`「${target.name}」已保存并校验通过，可以直接跑`, "ok");
    await backToDirector();
  } catch (error) {
    const text = String(error?.message || error);
    editNote(text, true);
    toast(text, "bad");
  } finally {
    savingEdit = false;
    button.disabled = false;
    button.textContent = label;
  }
}

// ---------- 关于页 ----------

function paintAboutPage(page) {
  page.replaceChildren();
  page.appendChild(mk("h3", null, "契约怎么认节点"));
  page.appendChild(mk("p", "jp2-cfg-muted",
    "导演台不解析画布、不翻译节点。导入时只做两件事：用 ComfyUI 自己的 graphToPrompt 把画布转成 API，"
    + "再从 API 里认出唯一的输入口和输出口。跑的时候只改这两处，其它节点（模型、采样、分辨率）全按你工作流里设的来。"));

  const rules = mk("div", "jp2-kv");
  const add = (key, value) => {
    rules.appendChild(mk("b", null, key));
    rules.appendChild(mk("span", null, value));
  };
  add("输入口", "唯一一个「带 video / file 键的载入类」节点（类名含 load / import / read）");
  add("输出口", "唯一一个 VideoCombine / SaveVideo 节点");
  add("寻址方式", "节点类名 + 画布标题，不存节点 id —— 删了重建、复制粘贴都不会断");
  add("拒绝的情况", "找不到、找到多个，或同一个类名 + 标题出现两次（认不出是哪一个）");
  add("体检内容", "强约束（缺了跑不了，报错）：节点是否装了、落点是否唯一、参考图落点、画幅是否在 ResolutionSelector "
    + "真实选项里、参考视频/参考图是否超出槽位上限、有无悬空连线；高级配置（报提醒）：接续帧数 / 参考视频分辨率 / "
    + "末段不加噪声节点、第 3 路参考视频克隆链、条件缓存节点、输入是否锁 24fps、单次替换长度是否 17n+5、输入视频是否还在");
  page.appendChild(rules);

  page.appendChild(mk("h3", null, "文件放在哪"));
  const where = mk("div", "jp2-kv");
  const addWhere = (key, value) => {
    where.appendChild(mk("b", null, key));
    where.appendChild(mk("span", "jp2-code", value));
  };
  addWhere("内置默认", "custom_nodes/ComfyUI-H3-Jianpu-Remix/workflows/*.json（跟着插件升级）");
  // 仓库真实位置由后端给（不同 ComfyUI 版本可能是 user/h3jianpu2 或
  // user/default/h3jianpu2），别在文案里写死
  const storeRoot = (() => {
    const raw = String(wfData?.root || "").replace(/\\/g, "/");
    const at = raw.lastIndexOf("/user/");
    return at >= 0 ? raw.slice(at + 1) : "user/h3jianpu2";
  })();
  addWhere("画布副本", `${storeRoot}/ui/<名字>.json`);
  addWhere("自动生成的 API", `${storeRoot}/api/<名字>.json`);
  addWhere("自动生成的契约", `${storeRoot}/contracts/<名字>.json`);
  addWhere("当前用哪套", `${storeRoot}/settings.json`);
  page.appendChild(where);

  page.appendChild(mk("p", "jp2-cfg-muted",
    "升级插件只会替换程序目录里的内置工作流；你导入的副本和契约都在 user 目录，不会被覆盖。"));
}

// ---------- 挂载 ----------

/**
 * 项目栏：常驻面板最上面一行。
 *
 * 为什么放这儿：项目名是「我现在在做哪支片子」的唯一线索，得一直看得见，
 * 而不是藏在设置页里翻。这条窄，只占 22px，右边顺手放下两个只对项目生效的按钮：
 * 打开项目目录、批量导入。点击项目名 = 进项目页（切换 / 新建 / 已存）。
 */
/** 批量跑完的报告：只读文本 + 一个关闭按钮，长报告在框里滚。 */
function reportDialog(title, text) {
  return new Promise((resolve) => {
    const mask = mk("div", "jp2-viewer");
    const box = mk("div", "jp2-choice-box jp2-report-box");
    box.append(mk("div", "jp2-choice-title", title));
    const pre = mk("pre", "jp2-report-text");
    pre.textContent = text;
    box.appendChild(pre);
    const close = mk("button", "jp2-choice-btn", "知道了");
    close.type = "button";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey);
      mask.remove();
      resolve(true);
    };
    function onKey(event) {
      if (event.key === "Escape" || event.key === "Enter") finish();
    }
    close.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      finish();
    });
    box.appendChild(close);
    mask.appendChild(box);
    mask.addEventListener("click", (event) => { if (event.target === mask) finish(); });
    document.body.appendChild(mask);
    document.addEventListener("keydown", onKey);
  });
}

function batchLine(item, tag) {
  const segs = (list) => list?.length ? list.join(",") : "无";
  return `${tag} ${String((item.index ?? 0) + 1).padStart(2, "0")}. ${item.name || "(未命名)"}`
    + `：一采 ${segs(item.first)} / latent ${segs(item.latent)} / 二采 ${segs(item.second)}`
    + (item.reasons?.length ? ` — ${item.reasons.join("、")}` : "");
}

function batchStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 全部二采：按原片遍历，磁盘预检一次，已有二采的跳过，缺一采 / latent /
 * 提示词 / 参考图的记错误。其余的按顺序提交（已有部分从下一段接续），
 * 不并发抢显存。跑完弹报告，同时写一份 txt 到项目目录。
 */
async function runAllSecond(node) {
  if (modeOf(node) === "动作迁移" && wfEngine?.motion === "tela") {
    return setStatus(node, "Tela 引擎一次出整条，不用跑二采", "err");
  }
  if (node._jp2?.running) return setStatus(node, "正在跑，等这次跑完再全部二采", "err");
  const project = projectName(node);
  if (!project) return setStatus(node, "还没有项目，先建一个再全部二采", "err");
  if (!api.clientId) return setStatus(node, "还没连上后端，等一秒再点", "err");

  let data;
  try {
    data = await postJSON("/h3jianpu2/batch-check", { project });
  } catch (error) {
    return setStatus(node, `预检失败：${error}`, "err");
  }
  if (!data.ok) return setStatus(node, `预检失败：${data.error || "未知错误"}`, "err");

  const items = data.items || [];
  const runs = items.filter((i) => i.status === "run");
  const skips = items.filter((i) => i.status === "skip");
  const errors = items.filter((i) => i.status === "error");
  const head = [
    `项目「${project}」共 ${items.length} 张原片：`,
    `  待二采 ${runs.length} 张、已跳过 ${skips.length} 张、错误 ${errors.length} 张`,
    "",
  ];
  if (errors.length) {
    head.push("错误明细：", ...errors.slice(0, 8).map((i) => "  " + batchLine(i, "✗")));
    if (errors.length > 8) head.push(`  …另有 ${errors.length - 8} 张`);
    head.push("");
  }
  // 不管有没有待跑的片，都弹同一个确认框：待跑就跑二采，已齐全的仍会重新合并归档。
  // 合并这一步会把已有成片拷到项目/合并结果/并覆盖同名旧文件，提前说清楚。
  const confirmText = head.join("\n")
    + (runs.length ? `确认按顺序跑这 ${runs.length} 张？` : "本次没有需要二采的原片，将只重新合并归档。")
    + "\n\n将会把所有生成视频移动到合并结果目录，并覆盖上一次生成的。";
  if (!window.confirm(confirmText)) {
    return setStatus(node, "全部二采已取消");
  }

  const finished = [];
  const failed = [];
  let stopped = false;
  if (node._jp2) node._jp2.stopRequested = false;   // 这批新任务，先清掉上次的中断标志
  let n = 0;   // 循环外算「剩余几张」也读它，不能用 for(let n=...) 把作用域关在循环里
  for (; n < runs.length; n++) {
    // 上一段跑完（或用户点了「中断」）就停下来，别再往下提交：
    // 中断按钮只停当前 prompt，批量循环必须自己看共享标志才肯收手。
    if (node._jp2?.stopRequested) {
      stopped = true;
      break;
    }
    const item = runs[n];
    const clip = ensureState(node).clips[item.index];
    if (!clip) {
      failed.push({ ...item, error: "面板里找不到这张原片" });
      continue;
    }
    setStatus(node, `全部二采 ${n + 1}/${runs.length}：${clip.name || item.name || ""} · 从第 ${item.next_segment} 段接续`);
    let result;
    try {
      result = await runStage(node, "second", {
        clip,
        index: item.index,
        scope: item.second?.length ? "from" : "all",
        segment: item.next_segment,
        batch: true,
      });
    } catch (error) {
      result = { ok: false, error: String(error) };
    }
    (result?.ok ? finished : failed).push({ ...item, result });
  }

  const remaining = stopped ? runs.length - n : 0;

  // 全部二采跑完（非中断）自动合并：本次跑完的 + 本来跳过（二采已齐全）的都合并，
  // 项目/合并结果/ 最终每张片一条。错误片没有二采结果，合并不了，报告里保留错误。
  // 用户点了中断就不合并——中断是想立刻停，别再触发一串 ffmpeg/拷贝。
  const autoMerged = [];
  const autoFailed = [];
  if (!stopped) {
    const toMerge = [...finished, ...skips].filter((item) => {
      const clip = ensureState(node).clips[item.index];
      return clip && (clip.results?.second?.length || 0) > 0;
    });
    for (let m = 0; m < toMerge.length; m++) {
      const item = toMerge[m];
      const clip = ensureState(node).clips[item.index];
      setStatus(node, `全部二采 · 自动合并 ${m + 1}/${toMerge.length}：${clip.name || item.name || ""}`);
      const merged = await mergeStage(node, clip, STAGES.second, { quiet: true });
      (merged?.ok ? autoMerged : autoFailed).push({ ...item, merged });
    }
    if (toMerge.length) {
      renderBoard(node);                       // 合并片卡片在结果区，轨道不用重建
      saveProject(node, null, { now: true });  // 所有 merged 记录一次性写回
    }
  }

  const lines = [
    `二采批量报告  项目：${project}  时间：${new Date().toLocaleString()}`,
    `原片 ${items.length} 张：完成 ${finished.length} / 跳过 ${skips.length} / 错误 ${errors.length + failed.length}`
      + (stopped ? ` / 用户中断，剩余 ${remaining} 张未跑` : ""),
    "",
    "【已跳过（二采齐全）】",
    ...(skips.length ? skips.map((i) => "  " + batchLine(i, "·")) : ["  （无）"]),
    "",
    "【本次完成】",
    ...(finished.length ? finished.map((i) => "  " + batchLine(i, "✔")
      + ` · 从第 ${i.next_segment} 段起新出 ${i.result?.done ?? 0} 段`) : ["  （无）"]),
    "",
    "【二采合并片】",
    ...(autoMerged.length ? autoMerged.map((i) => "  ✔ " + (i.name || "")
      + ` · ${i.merged?.count ?? 0} 段`) : ["  （无）"]),
    ...autoFailed.map((i) => "  ✗ " + (i.name || "")
      + (i.merged?.error ? ` — ${i.merged.error}` : "")),
    "",
    "【错误 / 失败】",
    ...errors.map((i) => "  " + batchLine(i, "✗")),
    ...failed.map((i) => "  " + batchLine(i, "!") + (i.result?.error ? ` — ${i.result.error}` : "")),
    ...((!errors.length && !failed.length) ? ["  （无）"] : []),
  ];
  const text = lines.join("\n") + "\n";
  let saved = "";
  try {
    const written = await postJSON("/h3jianpu2/batch-report", {
      project, name: `二采批量报告_${batchStamp()}.txt`, text,
    });
    saved = written.ok ? written.rel : `写入失败：${written.error || ""}`;
  } catch (error) {
    saved = `写入失败：${error}`;
  }
  lines.push("", `报告文件：output/${saved}`);
  await reportDialog("全部二采 · 报告", lines.join("\n"));
  if (node._jp2) node._jp2.stopRequested = false;   // 收尾复位，别影响下次
  const bad = errors.length + failed.length;
  setStatus(node, (stopped ? "全部二采已中断" : "全部二采结束")
    + `：完成 ${finished.length} · 跳过 ${skips.length} · 错误 ${bad}`
    + (!stopped ? ` · 合并 ${autoMerged.length}${autoFailed.length ? `（失败 ${autoFailed.length}）` : ""}` : "")
    + (stopped ? ` · 剩余 ${remaining} 张未跑` : ""),
    stopped ? "err" : (bad || autoFailed.length ? "err" : "ok"));
}

function projectBar(node) {
  const bar = mk("div", "jp2-projbar");
  const name = mk("button", "jp2-projname");
  name.type = "button";
  name.addEventListener("pointerdown", (event) => event.stopPropagation());
  name.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openSettings("projects", node);
  });

  const meta = mk("span", "jp2-projmeta");

  const open = mk("button", "jp2-btn jp2-btn-sm", "\ud83d\udcc2 目录");
  open.type = "button";
  open.title = "打开这个项目的文件夹：output/jianpu2/<项目名>/";
  open.addEventListener("pointerdown", (event) => event.stopPropagation());
  open.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openProjectFolder(node);
  });

  const add = mk("button", "jp2-btn jp2-btn-sm", "＋ 批量导入");
  add.type = "button";
  add.title = "一次选多个视频，全部加到当前项目（还没项目就按第一支片子建）";
  add.addEventListener("pointerdown", (event) => event.stopPropagation());
  add.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    batchImport(node);
  });

  const allSecond = mk("button", "jp2-btn jp2-btn-sm", "⇉ 全部二采");
  allSecond.type = "button";
  allSecond.title = "自动给项目下每张原片跑二采：已有二采的跳过，缺一采 / latent / 提示词 / 参考图的记错误，跑完出报告";
  allSecond.addEventListener("pointerdown", (event) => event.stopPropagation());
  allSecond.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    runAllSecond(node);
  });

  bar.append(name, meta, mk("span", "jp2-grow"), allSecond, open, add);
  node._jp2Proj = { name, meta, open, allSecond };
  refreshProjectBar(node);     // 建好就先按当前状态写一次，别让第一帧空着
  return bar;
}

/** 项目名 / 原片数变了就刷这一行（新建、打开、加卡、删卡都会走到）。 */
function refreshProjectBar(node) {
  const ui = node?._jp2Proj;
  if (!ui) return;
  const state = ensureState(node);
  const title = String(state.project?.name || "");
  ui.name.textContent = title ? "\ud83d\udcda " + title : "\ud83d\udcda 未建项目";
  ui.name.classList.toggle("jp2-none", !title);
  ui.name.title = title
    ? `当前项目：${title}\n点击切换 / 新建项目`
    : "还没有项目：加原片时会按原片名自动建；点这里可以手动建";
  const count = state.clips.length;
  ui.meta.textContent = title
    ? `${count} 张原片`
    : (count ? `${count} 张待归入项目` : "");
  ui.open.disabled = !title;
  if (ui.allSecond) ui.allSecond.disabled = !title;
}

function buildUI(node) {
  injectStyle();
  installPreviewBridge();
  const root = mk("div", "jp2-root");

  const bar = projectBar(node);
  const track = mk("div", "jp2-track");
  const scroller = mk("div", "jp2-scroller");
  const summary = mk("div", "jp2-sum");
  // 设置：贴在轨道右上角，打开独立的整页配置（不折叠，后面加配置才有地方放）
  const gear = mk("button", "jp2-gear", "\u2699");
  gear.type = "button";
  gear.title = "设置：工作流仓库";
  gear.addEventListener("pointerdown", (event) => event.stopPropagation());
  gear.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openSettings("workflows", node);
  });
  // 「打开这一段目录」不在这儿：它挂在原片卡片自己的工具条上（见 clipCard），
  // 免得轨道右上角又冒出一个和项目「目录」长得一样的浮动图标。
  track.append(scroller, summary, gear);

  const params = paramsRow(node);
  const editor = mk("div", "jp2-editor");
  const results = mk("div", "jp2-reshost");
  const runbar = runBar(node);
  root.append(bar, track, params, editor, results, runbar);

  const widget = node.addDOMWidget("h3jianpu2_ui", "h3jianpu2", root, {
    serialize: false,
    // 高度不是写死的：编辑区按内容量出来后会把它调大（fitEditor），这里每次布局都读最新的
    getMinHeight: () => Number(node._jp2Height) || UI_HEIGHT,
  });
  if (widget) {
    widget.serialize = false;
    widget.options = widget.options || {};
    widget.options.serialize = false;
  }

  // 切走工作流再回来：旧画布上的导演台节点已不在图上，先把它们清掉
  pruneLiveNodes();
  // 同一节点 id 重建：先把旧实例清掉（定时器、video 解码器），免得事件推给两份 DOM
  for (const old of [...liveNodes]) {
    if (old !== node && String(old?.id ?? "") === String(node.id ?? "")) cleanupNode(old);
  }
  liveNodes.add(node);
  // 面板加载时同步一次动作迁移的引擎设置（切过 Tela 后重开页面也要认）
  if (!wfLoaded) {
    api.fetchApi("/h3jianpu2/wf/list").then((res) => res.json()).then((data) => {
      if (!data?.ok) return;
      if (data.engine) wfEngine = data.engine;
      wfLoaded = true;
      if (node._jp2) renderBoard(node);
    }).catch(() => {});
  }

  const parts = node._jp2Parts || {};
  delete node._jp2Parts;
  // 运行态跨重建复用：保留 running / 预览缓冲 / 计时器，只把 DOM 引用换成这一版的。
  // 这样切走工作流再切回来，后台循环写在共享对象上的消息会落到新面板。
  const ui = runtimeOf(node);
  Object.assign(ui, {
    root, track, scroller, summary, params, editor, results, runbar,
    runBtn: parts.run || null, stageBtns: parts.stageBtns || [], status: parts.status || null,
    stopBtn: parts.stop || null,
    render: () => render(node),
  });
  node._jp2 = ui;
  refreshEngineButtons(node);
  syncRootWidth(node);

  const onDrop = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const files = Array.from(event.dataTransfer?.files || []).filter((f) => f.type.startsWith("video/"));
    if (!files.length) return;
    await addVideos(node, files);
  };
  root.addEventListener("dragover", (event) => { event.preventDefault(); event.stopPropagation(); });
  root.addEventListener("drop", onDrop);
  return root;
}

/**
 * 把节点尺寸夹在最小分辨率以上：只允许往大拖，不允许缩到看不懂。
 *
 * 内嵌 DOM 的节点容易被"渲染时序"坑到：节点刚创建时 DOM 还没布局，
 * offsetWidth/Height 是 0，LiteGraph 拿这个 0 去 computeSize，随后一次
 * setSize 就把节点压成最小尺寸。所以我们不依赖测量值，用固定下限兜住。
 */
function clampSize(node) {
  if (!node || !Array.isArray(node.size)) return;
  // 下限跟着编辑区量出来的高度走：中间放得下就不要——拖小后编辑区自己滚出滚动条
  const floor = Math.max(MIN_NODE_HEIGHT, (Number(node._jp2Height) || 0) + 40);
  const width = Math.max(Number(node.size[0]) || 0, MIN_WIDTH);
  const height = Math.max(Number(node.size[1]) || 0, floor);
  if (Math.abs(width - node.size[0]) > 0.5 || Math.abs(height - node.size[1]) > 0.5) {
    node.setSize([width, height]);
  }
  syncRootWidth(node);
}

/**
 * 面板宽度跟着节点宽度走，不靠 CSS 的 100%。
 *
 * 新版 ComfyUI 前端（1.53 实测）给 DOM widget 的 `computeLayoutSize()` 恒返回
 * `minWidth: 0`，容器不会主动把内部元素拉宽；而根节点原来写的是 `width:100%`，
 * 一旦父容器是「按内容收缩」的宽度，整块面板就塌成参数行那么窄（云端症状：
 * 节点 728 宽，内容只占左边一小条）。旧版前端没这问题，所以本地看不出来。
 *
 * 这里直接按 node.size[0] 写像素宽度，节点被拖宽 → onResize → 再同步一次。
 */
function syncRootWidth(node) {
  const root = node?._jp2?.root;
  const style = root?.style;
  if (!style) return;
  const width = Math.max(Number(node.size?.[0]) || 0, MIN_WIDTH) - NODE_PAD_X;
  const next = width + "px";
  if (style.width === next) return;
  // 真实元素的 style 支持 important；测试里的桩对象是普通 {}，退成直接赋值
  if (typeof style.setProperty === "function") {
    style.setProperty("width", next, "important");
    style.setProperty("min-width", next, "important");
  } else {
    style.width = next;
    style.minWidth = next;
  }
}

/**
 * 打开整个项目目录（output/jianpu2/<项目名>/，素材副本和所有原片都在里面）。
 *
 * 面板上只有这一个「打开目录」：项目本来就是自包含的，每段原片的子目录都在项目里，
 * 再给每张卡片挂一个小文件夹，只是把同一件事做两遍。
 */
async function openProjectFolder(node) {
  const name = projectName(node);
  if (!name) {
    toast("还没有项目，先新建一个", "bad");
    return;
  }
  if (!isLocalBrowser()) {
    toast("当前是云端 / 远程访问，打不开服务器上的文件夹", "bad");
    return;
  }
  try {
    const data = await postJSON("/h3jianpu2/open", { project: name });
    if (!data?.ok) {
      toast(data?.error || "打不开文件夹", "bad");
      return;
    }
    toast(`已打开：output/${data.dir}`);
  } catch (error) {
    toast(`打不开文件夹：${error?.message || error}`, "bad");
  }
}

/** 在几个关键时刻重复校正，盖住字体加载 / 首次布局 / 工作流回填这些时序窗口。 */
function settleSize(node) {
  clampSize(node);
  requestAnimationFrame(() => { clampSize(node); fitEditor(node); });
  setTimeout(() => { clampSize(node); fitEditor(node); }, 60);
  setTimeout(() => { clampSize(node); fitEditor(node); }, 260);
  setTimeout(() => { clampSize(node); fitEditor(node); }, 900);
  const fonts = document.fonts;
  if (fonts?.ready?.then) {
    fonts.ready.then(() => { clampSize(node); fitEditor(node); }).catch(() => {});
  }
}

app.registerExtension({
  name: EXT_NAME,
  // 切工作流 / 打开别的图：旧画布上的导演台节点已经不在当前图里，清掉它们
  // （节点自己的 onRemoved 若没被调到，这里是兜底）
  async afterLoadGraph() {
    pruneLiveNodes();
  },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;

    // 兜住"算出来的尺寸偏小"：任何调用 computeSize 的地方都拿到不小于下限的值
    const computeSize = nodeType.prototype.computeSize;
    nodeType.prototype.computeSize = function () {
      const size = computeSize?.apply(this, arguments) || [MIN_WIDTH, MIN_NODE_HEIGHT];
      return [
        Math.max(Number(size?.[0]) || 0, MIN_WIDTH),
        Math.max(Number(size?.[1]) || 0, MIN_NODE_HEIGHT),
      ];
    };

    // 兜住"被拖 / 被程序改小"：setSize 进来先夹一遍（带重入守卫，避免递归）
    const onResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function (size) {
      const result = onResize?.apply(this, arguments);
      if (this._jp2Clamping) return result;
      const width = Number(Array.isArray(size) ? size[0] : this.size?.[0]) || 0;
      const height = Number(Array.isArray(size) ? size[1] : this.size?.[1]) || 0;
      const floor = Math.max(MIN_NODE_HEIGHT, (Number(this._jp2Height) || 0) + 40);
      if (width < MIN_WIDTH - 0.5 || height < floor - 0.5) {
        this._jp2Clamping = true;
        this.setSize([Math.max(width, MIN_WIDTH), Math.max(height, floor)]);
        this._jp2Clamping = false;
      }
      syncRootWidth(this);
      return result;
    };

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const result = onNodeCreated?.apply(this, arguments);
      const node = this;

      hideNativeWidgets(node);
      stripOutputs(node);
      buildUI(node);
      ensureState(node);
      syncParams(node);
      render(node);
      adoptRunningUI(node);

      // 建完就地撑到位，别等下一次布局
      node.setSize([
        Math.max(node.size?.[0] || 0, MIN_WIDTH),
        Math.max(node.size?.[1] || 0, MIN_NODE_HEIGHT),
      ]);
      settleSize(node);
      // 服务端有这条原片的运行记录就把成片补回来（切走工作流 / 重开页面也能补）
      hydrateResults(node, { force: true }).catch(() => {});
      // 兜底：后端 seed_defaults() 已经在插件加载时把默认工作流拷好了（纯文件操作），
      // 正常走到这里 init-status 会直接答「不缺」，一次转换都不做。
      // 留着是为了覆盖「运行中把 user/h3jianpu2 删了、又新建节点」这种边角情况。
      setTimeout(() => { autoInitDefaults().catch(() => {}); }, 1500);
      return result;
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {      const result = onConfigure?.apply(this, arguments);
      const node = this;
      // 这里**不**补默认工作流：打开已有画布时画布上是用户的活儿，
      // 而含子图的那两套转换必须 app.loadGraphData 整体替换画布再还原 —— 会闪。
      // 补齐已经在后端 seed_defaults() 做掉了（插件加载时纯文件拷贝，毫秒级）。
      requestAnimationFrame(() => {
        if (!node._jp2) return;
        hideNativeWidgets(node);
        stripOutputs(node);
        ensureState(node);
        syncParams(node);
        render(node);
        adoptRunningUI(node);
        settleSize(node);
        // 从别的工作流切回来：节点是重新 load 出来的，把这一段的成片按记录补回去。
        // 先跟 project.json 对一遍账再补：目录/编号是磁盘定的，快照可能过期
        // （段目录改过名、卡片在别处删过），按过期目录去查成片只会查了个空。
        reconcileProject(node)
          .catch(() => false)
          .then(() => hydrateResults(node, { force: true }))
          .catch(() => {});
      });
      return result;
    };

    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      const result = onRemoved?.apply(this, arguments);
      cleanupNode(this);
      return result;
    };
  },
});

