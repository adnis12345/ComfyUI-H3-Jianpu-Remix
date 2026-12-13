# H3 俭朴 · 二创导演台

简体中文 | [English](README.en.md)

基于 **ComfyUI 官方 MiniMax-H3** 的二创导演台插件：把一条二创流水线上的分段、采样、精修、合并都收进节点面板，用最少的操作跑完成片。仓库地址：[adnis12345/ComfyUI-H3-Jianpu-Remix](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix)

<!-- 截图：把导演台面板截图放到 docs/screenshot.png，再解开下面这行 -->
<!-- ![导演台面板](docs/screenshot.png) -->

## 节点一览

**二创导演台**是一系列导演台节点的统称 —— 每个节点管一种二创玩法，各自独立、可以同时装在同一张画布上。当前版本收录第一个节点：

| 节点 | 节点类 | 状态 | 说明 |
|------|--------|------|------|
| **动作迁移导演台** | `H3JianpuMotion` | 已发布 | 把原片的动作 / 表演迁移到参考角色上，全流程见本文 |
| 后续节点 | — | 规划中 | 陆续加入，各自的用法会单独成文 |

> 本文只介绍**动作迁移导演台**。插件名 `ComfyUI-H3-Jianpu-Remix` 保持不变，后来新增的节点会在同一仓库里跟进。

## 动作迁移导演台

**H3 俭朴 · 动作迁移**（节点类 `H3JianpuMotion`）是一个「只设置、不输出」的导演台节点：参数与素材都存在节点面板上并随工作流保存，点运行时由后端把素材注入你自己那套 API 工作流去排队执行。画布结构一根线都不动，换采样器、重建工作流都不影响。

### 核心能力

| 功能 | 说明 |
|------|------|
| **原片分段** | 面板上添加原片，按「单段替换帧数」自动往后切分；段长必须落在 `17n+5`（H3 时序约束），默认 90 帧 |
| **一采草稿** | 低分辨率先出小图。分辨率按「百万像素 + 画幅」换算成宽高（对齐 32），常用 0.3~0.4MP |
| **二采精修** | 基于一采结果精修，实际像素必须严格大于一采，否则面板直接提示「算出来的尺寸偏小」不放行 |
| **分段轨道** | 成片按段落轨道显示，带缩略图；跑完才上轨道，未跑完不占位 |
| **重采单段** | 对某一段重新采样，只替换这一段，其他段不动 |
| **继续跑** | 删掉不满意的后几段，点「继续跑」从已有最后一段往后接着跑到原片末尾，已保留的段不重抽 |
| **对比查看** | 原片与生成片对比，支持上下 / 左右两种排版；「上一帧 / 下一帧」逐帧观摩 |
| **合并成片** | 一采、二采各出一条拼接片；再动任何一段，旧合并片自动判为过期、不上轨道 |
| **素材区 · 参考视频** | 一格一格往后排，每格固定 **4:3**（宽 120、高 90），不随格数拉伸，格子多了横向滚动。格子上只标序号（片子本身可以换，不按内容起名）：**1** 是这一段自己的片子（`↻` 可以换成别的）、**2** 是深度视频、**3** 是遮罩（黑）、**4** 是遮罩（绿，只给人看，不喂 H3）。每格都能 `⊘ 忽略`（留着但不喂 H3）或 `× 删除`（真挪走，后面的往前顶 —— 想「把遮罩放到第 2 路」就删掉深度，遮罩会自动顶上来）。点格子里的「生成」或底条的「⚡ 生成」都会先问生成哪种：深度视频 / 遮罩视频；选遮罩会先弹参数框（跟踪提示词、监控数量、扩散值），填过的值按段记住 |
| **素材区 · 参考图** | 最多 9 张，运行时新建 `LoadImage` 挂到 `ref_images.ref_image_N`，画布上不需要预留参考图槽 |
| **忽略开关** | 参考视频和参考图每一格都有 `⊘`：点一下 = 文件留着、这一次不喂给 H3。视频断对应的 `ref_video_N`；图则跳过不注入，后面的图依次顶上 `ref_image_0..N`，中间不留空槽 |
| **运行状态** | 显示当前工作流运行时间、工作状态与实时预览；中断按钮保留已落盘的分段 |
| **工作流仓库** | 齿轮里管理三套后端工作流：导入 / 切换使用中 / 删除 / 体检；画布改了重新导入一次即可 |
| **契约校验** | 导入时自动把画布转成 API 并生成契约，检查「一个输入口、一个输出口」，缺什么直接列出来 |
| **采样预览兜底** | 接管采样回调，解决 H3 嵌套 latent（视频+音频）取错张量导致预览格子永远空白的问题 |

### 输入 / 输出

**输入（节点参数）：**

| 参数 | 类型 | 默认 | 范围 | 说明 |
|------|------|------|------|------|
| `first_megapixels` | FLOAT | 0.4 | 0.05 ~ 2.0 | 一采分辨率（百万像素） |
| `second_megapixels` | FLOAT | 1.0 | 0.05 ~ 2.0 | 二采分辨率（百万像素），实际像素须大于一采 |
| `aspect_ratio` | COMBO | 16:9 (Widescreen) | 8 档 | 画幅，与「一采分辨率」节点同一张表 |
| `segment_frames` | INT | 90 | 22 ~ 4085，步长 17 | 单段替换帧数，必须满足 `17n+5` |
| `size_step` | COMBO | 32 | 32 / 16 / 64 / 8 | 宽高对齐步长，默认 32（H3 VAE 友好值） |

**输出：** 无。`RETURN_TYPES = ()` —— 所有参数和素材都走面板，成片直接落盘到 `output/jianpu2/`。

## 工作流仓库

齿轮 → **工作流**，四栏各对应一套后端 API 工作流（互不共用）：

| 栏位 | 用途 | 落点 |
|------|------|------|
| 转深度视频 | 原片 → 深度参考 | `VHS_LoadVideo`「输入-原视频」→ `VHS_VideoCombine`「输出-深度视频」 |
| 遮罩视频 | 原片 → 黑白遮罩（+ 绿色叠加预览） | `VHS_LoadVideo`「输入-原视频」、`CLIPTextEncode`「输入-提示词」、`SAM3_VideoTrack`「视频跟踪」、`H3RelayExpandMask`「遮罩扩散」→ `VHS_VideoCombine`「输出-遮罩视频（黑）/（绿）」 |
| 动作迁移·一采 | 低分辨率草稿 | `VHS_LoadVideo`「输入-原片 / 输入-深度参考 / 输入-段长参考」→ `SaveVideo`「输出-一采」 |
| 动作迁移·二采 | 精修成片 | 同上 → `SaveVideo`「输出-二采」 |

**导入一套工作流**：先拖进 ComfyUI 打开画布，确认能跑 → 点「导入」→ 浏览器自动把画布转成 API（在你当前画布之外完成，不动你正在编辑的内容）→ 插件落盘并生成契约、当场校验 → 通过后设为「使用中」。

**契约怎么认节点**：只有两种寻址方式 —— `class + 标题`（一字不差）或 `class + 关键输入现值`（同 class 多实例时）。代码里不写死任何节点 id，所以重建工作流、换采样器都不影响。契约只约束「素材 / 提示词 / 分辨率 / 帧数」这几类落点，采样器等内部节点不做任何约束。

存储位置（跟着 ComfyUI 的 user 目录）：

```
user/h3jianpu2/
    settings.json               哪一栏用哪一套
    ui/  深度视频/ 动作迁移-一采/ 动作迁移-二采/    画布 json
    api/ 深度视频/ 动作迁移-一采/ 动作迁移-二采/    转好的 API
```

首次安装会把 `workflows/default/` 下三套默认工作流自动导入（API 随插件发货，只做文件拷贝，不需要前端转一次）。目录被删了，重启 ComfyUI 或打开设置页会自动补齐。

## 输出目录（动作迁移）

**一个项目一个目录**（面板最上面一行常驻显示当前项目，点它进项目页：新建 / 打开 / 已存）。项目里一张原片一个子目录，文件名和段号是对应的（不再靠 mtime 猜）：

```
output/jianpu2/我的短片/            ← 项目目录，整个拷走就能换机器接着做
    project.json                   提示词、参数、卡片清单、结果索引
    assets/                        原片 / 深度视频 / 参考图的副本
    000001_原片名_ab12cd/           第 1 张原片（6 位编号 = 卡片左下角 / 合并片前缀）
        一采结果/     clip_00001_.mp4、clip_00002_.mp4 …
        二采结果/
        合并结果/     一采 / 二采各一条拼接片
        cache/
            motion_transfer/     一采写、二采读的一采 latent（按段固定槽位）
            motion_transfer_2/   二采链自己的续接 latent
    000002_另一部_ef34gh/           第 2 张原片
```

> 原片目录名的前缀就是这张卡片的稳定编号（和 `000001_ms_片名.mp4` 同一个号），目录名的编号不会影响老项目：已经落过盘的目录一律按 `project.json` 里的 `dir` 原样读写，不会因为这次改名把成片留在旧目录里。老结构 `01_原片_指纹/` 也照旧能打开。
>
> 段目录在**卡片存在**的时候就建好了（加原片、或打开项目保存一次），不用等第一次生成 —— 面板上有 `000030` 就一定能在项目目录里找到 `000030_片名_指纹/`。已经有成片记录的卡不会补空目录。

**项目**：面板最上面一行常驻显示当前项目名（点它进项目页：新建 / 打开 / 已存），右边是「批量导入」和「打开项目目录」。`project.json` 记着这项目所有卡片、提示词、参数和素材清单。换机器时把整个项目文件夹拷到新机器的 `output/jianpu2/` 下，点「项目 → 已存项目 → 打开」即可；从别处拷来的项目也可以用「打开项目 → 填路径 → 导入」，会复制进来并立即打开（源文件夹不动）。

**批量导入**：点「＋ 批量导入」一次选多个视频（也可以直接把一堆视频拖进面板），全部进当前项目，按顺序变成原片卡；还没项目时会按第一支片子的名字自动建一个。上传是串行的，状态栏会显示「导入 3/8：xxx.mp4」。

加项目层之前的老目录（`output/jianpu2/01_原片_指纹/` 直接放着一采结果）会显示成「旧目录」，点打开会原地升级成新结构，产物和缓存一起搬过去，原片需要重新选一次。

**清场规则**：整批重跑某阶段先清空该阶段目录；单段重采只删这一段那一张；一采整批重跑顺带清掉它的 latent 缓存，免得上一次的分段串到这一次。面板上的「清空」会清掉所有产物。

## 依赖

**ComfyUI**：需要已自带官方 MiniMax H3 节点（`comfy_extras/nodes_minimax_h3.py`，含 `MiniMaxH3ReferenceToVideo` / `MiniMaxH3SigmaShift`）。开发环境为 **ComfyUI 0.39.0**。

**插件本身零额外 pip 依赖** —— 只用 ComfyUI 自带的那几样库和 Python 标准库，没有 `requirements.txt`，装完重启就能用，**不用** `pip install`。

**但默认工作流依赖以下自定义节点**（缺了会红框，装齐即可）：

| 自定义节点 | 提供 | 用在哪 |
|------|------|------|
| [ComfyUI-H3-Motion-Context](https://github.com/NikoDemon80/ComfyUI-H3-Motion-Context) | `MiniMaxH3MotionContext*`、`MiniMaxH3JoinMatch`、`MiniMaxH3RefineBlend` | 段间运动/音频衔接、二采续接 |
| [comfyui-videohelpersuite](https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite) | `VHS_LoadVideo`、`VHS_VideoCombine`、`VHS_BatchManager`、`VHS_VideoInfoLoaded` | 读写视频、深度批处理 |
| [ComfyUI-Video-Depth-Anything](https://github.com/kijai/ComfyUI-Video-Depth-Anything) | `LoadVideoDepthAnythingModel`、`VideoDepthAnythingProcess` | 深度视频 |
| [ComfyUI-Easy-Use](https://github.com/yolain/ComfyUI-Easy-Use) | `easy forLoopStart/End`、`easy ifElse` | 分段循环骨架 |
| [WAS Node Suite](https://github.com/WASasquatch/was-node-suite-comfyui) | `Image Batch` | 批处理 |
| [comfyui-kjnodes](https://github.com/kijai/ComfyUI-KJNodes) | `INTConstant` | 帧数/偏移常量 |
| [Derfuu_ComfyUI_ModdedNodes](https://github.com/Derfuu/Derfuu_ComfyUI_ModdedNodes) | `DF_Get_latent_size` | latent 尺寸 |
| `ComfyUI-noEmbryo` | `H3ContextLatentConverter` | H3 latent 转换 |
| `ComfyUI-H3-Conditioning-Cache-AI-Drama-Production-Suite` | `H3SaveConditioning`、`H3LoadConditioning` | 条件缓存（保存/读取统一落在原片目录 cache/h3_cond_cache） |
| [Comfyui_Minimax_h3_latent_Upscaler](https://github.com/LBH-123-AI/Comfyui_Minimax_h3_latent_Upscaler) | `MinimaxH3LatentUpscaler3D` | 二采 latent 放大 |

> 这张表是按本仓库 `workflows/default/` 三套默认工作流里实际出现的节点反查出来的。你自己那套工作流用到什么，就装什么，不必全装。

## 安装

### 方法一：手动安装

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix.git
```

重启 ComfyUI。**不需要** `pip install`。

### 方法二：ComfyUI Manager

1. 打开 **ComfyUI Manager**
2. 选择 **Install via Git URL**
3. 填入 `https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix.git` 并安装
4. 重启 ComfyUI

## 快速开始（动作迁移）

1. 空白画布任意处双击，搜索 **JIANPU**，添加 **H3 俭朴 · 动作迁移**
2. 面板上添加原片 → 设置一采 / 二采分辨率、画幅、单段替换帧数
3. 上传要替换的参考图（≤9 张）；不想用哪张就点图左下角的 `⊘` 忽略
4. 填提示词（推荐 H3 六段式），可点「放大」在大窗口里检查
5. 点 **一采** → 低分辨率成片逐段上轨道
6. 不满意的段点 **重采**；删掉后几段点 **继续跑**
7. 一采满意后点 **二采** → 基于一采结果精修
8. 点 **合并** → 一采、二采各出一条完整成片
9. 项目栏上的 `📂 目录` 打开这个项目的输出目录（每段原片的一采 / 二采 / cache 都在里面）；齿轮里换后端工作流

## 常见问题

**采样在跑，预览格子一直空？**
H3 的 latent 是「视频 24 通道 + 音频 32 通道」叠起来的，ComfyUI 原生预览写死只取第一个张量，拿到音频就抛异常且不报错。本插件接管了采样回调，逐个张量试着解码；某一步解不出来就这一步不出画面，绝不打断采样。所以预览偶尔少几帧不影响成片，采样正常跑完即可。

**二采说尺寸偏小？**
`second_megapixels` 算出来的实际像素必须严格大于一采。两者都夹在 2.0MP 以内，一采拉太高就没法二采了，这就是先出小图的原因。

**导入工作流提示契约不通过？**
契约要求「一个输入口、一个输出口」，且输入/输出节点标题要一字不差（`输入-原片`、`输出-一采` 等）。报错会把缺哪个落点、哪个标题对不上直接列出来。

**改了自己那套工作流怎么办？**
在设置页重新「导入」一次同一套（同名覆盖），API 和契约会一起更新，`使用中` 状态保留。

## 作者与交流

| | |
|---|---|
| **维护者** | [adnis12345](https://github.com/adnis12345) |
| **本仓库** | [github.com/adnis12345/ComfyUI-H3-Jianpu-Remix](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix) |
| **问题反馈** | [Issues](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix/issues) |
| **B站、抖音** | 俭朴的AI玩家 |
| **作者QQ** | 36009427 |
| **QQ交流群** | 1102813467 |

## 致谢

- [Comfy-Org / ComfyUI](https://github.com/Comfy-Org/ComfyUI) — 官方 MiniMax H3 节点与画布转换能力
- [MiniMax-AI](https://github.com/MiniMax-AI) — MiniMax H3 模型
- [NikoDemon80/ComfyUI-H3-Motion-Context](https://github.com/NikoDemon80/ComfyUI-H3-Motion-Context) — 段间运动衔接与二采续接
- [Kosinkadink/ComfyUI-VideoHelperSuite](https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite) — 视频读写
- [kijai/ComfyUI-Video-Depth-Anything](https://github.com/kijai/ComfyUI-Video-Depth-Anything) — 深度视频链路

## 许可证

Apache-2.0
