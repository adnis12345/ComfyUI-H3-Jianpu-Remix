# H3 Jianpu · Remix Director

[简体中文](README.md) | English

A remix director plugin built on **ComfyUI's official MiniMax-H3 nodes**: segmenting, sampling, refining and merging a remix pipeline all live on one node panel, so a full clip takes as few clicks as possible. Repository: [adnis12345/ComfyUI-H3-Jianpu-Remix](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix)

<!-- Screenshot: drop a panel screenshot at docs/screenshot.png, then uncomment the line below -->
<!-- ![Director panel](docs/screenshot.png) -->

## Nodes in this package

**Remix Director** is an umbrella for a family of director nodes — each one covers a different remix workflow, they are independent of each other, and several can sit on the same canvas. This release ships the first one:

| Node | Class | Status | Notes |
|------|-------|--------|-------|
| **Motion Transfer Director** | `H3JianpuMotion` | Released | Transfers the motion / performance of a source clip onto a reference character. Full guide below |
| Upcoming nodes | — | Planned | Added gradually, each with its own documentation |

> This document covers **Motion Transfer Director** only. The plugin name `ComfyUI-H3-Jianpu-Remix` stays as is; new nodes will be added to this same repository.

## Motion Transfer Director

**H3 Jianpu · Motion Transfer** (class `H3JianpuMotion`) is a "settings only, no outputs" director node: parameters and assets live on the node panel and are saved together with the workflow. When you hit run, the backend injects them into your own API workflow and queues it for execution. Not a single wire on your canvas is touched, so swapping samplers or rebuilding the workflow changes nothing.

### Highlights

| Feature | Description |
|---------|-------------|
| **Source segmentation** | Add a source clip on the panel and it is split forward automatically by "frames per segment". Segment length must land on `17n+5` (an H3 timing constraint), 90 frames by default |
| **First pass (draft)** | A low-resolution quick pass. Resolution is derived from megapixels + aspect ratio, aligned to 32. 0.3–0.4 MP is the usual range |
| **Second pass (refine)** | Refines on top of the first pass. The resulting pixel count must be strictly larger than the first pass, otherwise the panel refuses with "computed size is too small" |
| **Segment track** | Results show up as a thumbnail track, segment by segment. A segment only takes its slot once it has finished |
| **Re-run one segment** | Resample a single segment. Only that segment is replaced, everything else stays untouched |
| **Resume** | Delete the tail segments you are unhappy with, then hit **Resume**. It continues from the last kept segment through to the end of the source clip without re-sampling the ones you kept |
| **Compare view** | Source versus generated output, stacked or side by side, with previous / next frame stepping |
| **Merge** | One stitched clip each for the first and second pass. Touch any segment afterwards and the previous merge is marked stale and drops off the track |
| **Assets · reference videos** | Slots fill left to right, each fixed at **4:3** (120×90) so the thumbnail never stretches; extra slots scroll horizontally. Labelled by number only (the clip inside can be swapped): **1** is this segment's own clip (`↻` replaces it), **2** the depth video, **3** the mask (black), **4** the mask preview (green, for the eye only — never fed to H3). Every slot has `⊘ ignore` (keep the file but don't feed it) and `× delete` (remove it for real, later slots move up — to put the mask on reference slot 2, just delete the depth video). **Generate** in a slot or **⚡ Generate** on the bar both ask which kind: depth video or mask video; picking mask opens a parameter box (tracking prompt, max objects, expansion) whose values are remembered per clip |
| **Assets · reference images** | Up to 9. `LoadImage` nodes are created at runtime and wired to `ref_images.ref_image_N`, so no reference slots have to be reserved on the canvas |
| **Ignore switch** | Every reference video and image has a `⊘`: click it and the file stays but isn't fed to H3 this run. A video drops its `ref_video_N`; an image is skipped and the rest shift up into `ref_image_0..N`, leaving no hole |
| **Run status** | Elapsed time, current state and live preview. The interrupt button keeps the segments already written to disk |
| **Workflow library** | Manage the three backend workflows from the gear menu: import / set active / delete / health check. Re-import once after you edit a canvas |
| **Contract check** | On import the canvas is converted to an API workflow and a contract is generated, verifying "one input, one output" and listing exactly what is missing |
| **Preview fallback** | Takes over the sampling callback, fixing H3's nested latent (video + audio) which made ComfyUI's native preview pick the wrong tensor and leave the grid permanently blank |

### Inputs / outputs

**Inputs (node parameters):**

| Parameter | Type | Default | Range | Description |
|-----------|------|---------|-------|-------------|
| `first_megapixels` | FLOAT | 0.4 | 0.05 ~ 2.0 | First-pass resolution, in megapixels |
| `second_megapixels` | FLOAT | 1.0 | 0.05 ~ 2.0 | Second-pass resolution, in megapixels. Must yield more pixels than the first pass |
| `aspect_ratio` | COMBO | 16:9 (Widescreen) | 8 options | Aspect ratio, same table as the "first-pass resolution" node |
| `segment_frames` | INT | 90 | 22 ~ 4085, step 17 | Frames per segment, must satisfy `17n+5` |
| `size_step` | COMBO | 32 | 32 / 16 / 64 / 8 | Width/height alignment step, 32 by default (H3-VAE friendly) |

**Outputs:** none. `RETURN_TYPES = ()` — every parameter and asset goes through the panel, and finished clips are written straight to `output/jianpu2/`.

## Workflow library

Gear → **Workflows**. Four slots, each bound to its own backend API workflow (they are not shared):

| Slot | Purpose | Landing points |
|------|---------|----------------|
| Depth video | Source clip → depth reference | `VHS_LoadVideo` "输入-原视频" → `VHS_VideoCombine` "输出-深度视频" |
| Mask video | Source clip → black/white mask (+ green overlay preview) | `VHS_LoadVideo` "输入-原视频", `CLIPTextEncode` "输入-提示词", `SAM3_VideoTrack` "视频跟踪", `H3RelayExpandMask` "遮罩扩散" → `VHS_VideoCombine` "输出-遮罩视频（黑）/（绿）" |
| Motion transfer · first pass | Low-resolution draft | `VHS_LoadVideo` "输入-原片 / 输入-深度参考 / 输入-段长参考" → `SaveVideo` "输出-一采" |
| Motion transfer · second pass | Refined final | Same as above → `SaveVideo` "输出-二采" |

> Node titles above are Chinese on purpose. Contracts match titles exactly, so keep them verbatim, character for character.

**Importing a workflow**: drag it into ComfyUI and make sure it runs → click **Import** → the browser converts the canvas to an API workflow outside of your current canvas, so whatever you are editing stays untouched → the plugin stores it, generates the contract and validates it on the spot → once it passes, the slot becomes active.

**How contracts locate nodes**: there are only two addressing modes — `class + title` (exact match), or `class + current value of a key input` (when several instances share a class). No node IDs are hard-coded anywhere, so rebuilding a workflow or swapping a sampler changes nothing. Contracts only pin the landing points for assets, prompt, resolution and frame count; internal nodes such as samplers are left unconstrained.

Storage location (inside ComfyUI's user directory; folder names are Chinese by design):

```
user/h3jianpu2/
    settings.json               which workflow each slot uses
    ui/  深度视频/ 动作迁移-一采/ 动作迁移-二采/    canvas json
    api/ 深度视频/ 动作迁移-一采/ 动作迁移-二采/    converted API
```

On first install the three default workflows under `workflows/default/` are imported automatically (their API files ship with the plugin, so this is a plain file copy — no front-end conversion needed). If the directory gets deleted, restarting ComfyUI or opening the settings panel restores it.

## Output directory (motion transfer)

**One directory per project** (the top row of the panel always shows the current project; click it for the project page: new / open / saved). Inside it, one subdirectory per source clip, with filenames matching segment numbers (no more guessing by mtime):

```
output/jianpu2/MyShortFilm/         ← project dir: copy the whole thing to continue on another machine
    project.json                    prompts, params, clip list, result index
    assets/                         copies of source clips / depth videos / reference images
    000001_<clip name>_ab12cd/      first source clip (6-digit id = card corner / merge prefix)
        一采结果/     clip_00001_.mp4, clip_00002_.mp4 …   (first pass)
        二采结果/                                          (second pass)
        合并结果/     one stitched clip for each pass      (merge)
        cache/
            motion_transfer/     first-pass latents, written by the first pass and read by the second (fixed slot per segment)
            motion_transfer_2/   continuation latents owned by the second-pass chain
    000002_<another clip>_ef34gh/   second source clip
```

> The directory prefix is the clip's stable id — the same number as `000001_ms_<name>.mp4`.
> Existing projects are untouched: once a `dir` is stored in `project.json`, that exact name
> is used forever, so renaming the scheme never strands finished videos in an old folder.
> Legacy `01_<clip>_<hash>/` directories still open as before.

**Projects**: the top row of the panel always shows the current project, with **Batch import** and **Open project folder** on its right. You name projects yourself. `project.json` records every clip, prompt, parameter and asset of that project. To move to another machine, copy the whole project folder into that machine's `output/jianpu2/` and pick it under **Project → Saved projects → Open**. Projects copied from elsewhere can be brought in with **Open project → enter path → Import**, which copies them in and opens them immediately (the source folder is untouched).

Old directories from before the project layer (`output/jianpu2/01_<clip>_<hash>/` holding the pass folders directly) show up as **legacy**; opening one upgrades it in place to the new layout, moving outputs and caches along. You will need to re-select the source clip.

**Batch import**: click **+ Batch import** to pick several clips at once (or drag a bunch of videos onto the panel); they all join the current project in order. If no project exists yet, one is created from the first clip's name. Uploads are serial, and the status bar shows `importing 3/8: xxx.mp4`.

**Cleanup rules**: re-running a stage in full clears that stage's directory first; re-running a single segment deletes only that one file; a full first-pass re-run also wipes its latent cache so segments from the previous run cannot leak into the new one. The **Clear** button on the panel wipes all outputs.

## Requirements

**ComfyUI**: the official MiniMax H3 nodes must be present (`comfy_extras/nodes_minimax_h3.py`, including `MiniMaxH3ReferenceToVideo` / `MiniMaxH3SigmaShift`). Developed on **ComfyUI 0.39.0**.

**The plugin itself has zero extra pip dependencies** — it only uses libraries that ship with ComfyUI plus the Python standard library. There is no `requirements.txt`: install, restart, done. **No** `pip install` required.

**The bundled default workflows do rely on the following custom nodes** (missing ones show up as red boxes — install what you need):

| Custom node | Provides | Used for |
|-------------|----------|----------|
| [ComfyUI-H3-Motion-Context](https://github.com/NikoDemon80/ComfyUI-H3-Motion-Context) | `MiniMaxH3MotionContext*`, `MiniMaxH3JoinMatch`, `MiniMaxH3RefineBlend` | Motion/audio continuity between segments, second-pass continuation |
| [comfyui-videohelpersuite](https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite) | `VHS_LoadVideo`, `VHS_VideoCombine`, `VHS_BatchManager`, `VHS_VideoInfoLoaded` | Reading/writing video, depth batching |
| [ComfyUI-Video-Depth-Anything](https://github.com/kijai/ComfyUI-Video-Depth-Anything) | `LoadVideoDepthAnythingModel`, `VideoDepthAnythingProcess` | Depth video |
| [ComfyUI-Easy-Use](https://github.com/yolain/ComfyUI-Easy-Use) | `easy forLoopStart/End`, `easy ifElse` | Segment loop skeleton |
| [WAS Node Suite](https://github.com/WASasquatch/was-node-suite-comfyui) | `Image Batch` | Batching |
| [comfyui-kjnodes](https://github.com/kijai/ComfyUI-KJNodes) | `INTConstant` | Frame count / offset constants |
| [Derfuu_ComfyUI_ModdedNodes](https://github.com/Derfuu/Derfuu_ComfyUI_ModdedNodes) | `DF_Get_latent_size` | Latent dimensions |
| `ComfyUI-noEmbryo` | `H3ContextLatentConverter` | H3 latent conversion |
| `ComfyUI-H3-Conditioning-Cache-AI-Drama-Production-Suite` | `H3SaveConditioning`, `H3LoadConditioning` | Conditioning cache (save & load both live in the clip's cache/h3_cond_cache) |
| [Comfyui_Minimax_h3_latent_Upscaler](https://github.com/LBH-123-AI/Comfyui_Minimax_h3_latent_Upscaler) | `MinimaxH3LatentUpscaler3D` | Second-pass latent upscaling |

> This table was derived from the nodes that actually appear in the three default workflows under `workflows/default/`. Install whatever your own workflow uses — you don't need all of them.

## Installation

### Option 1: manual

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix.git
```

Restart ComfyUI. **No** `pip install` needed.

### Option 2: ComfyUI Manager

1. Open **ComfyUI Manager**
2. Choose **Install via Git URL**
3. Enter `https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix.git` and install
4. Restart ComfyUI

## Quick start (motion transfer)

1. Double-click anywhere on an empty canvas, search for **JIANPU**, and add **H3 俭朴 · 动作迁移** (the node's display name is Chinese)
2. Add a source clip on the panel → set first/second-pass resolution, aspect ratio and frames per segment
3. Upload the reference images to transfer onto (≤ 9)
4. Fill in the prompt (the H3 six-part structure is recommended); hit **Enlarge** to review it in a bigger window
5. Click **一采 (first pass)** → the low-resolution result appears on the track segment by segment
6. Re-run any segment you don't like; delete the tail and hit **Resume** to continue
7. Once the first pass looks right, click **二采 (second pass)** → it refines on top of the first pass
8. Click **合并 (merge)** → one complete clip each for the first and second pass
9. `📂 目录` on the project row opens the project's output folder (every clip's first pass / second pass / cache lives inside); the gear menu switches backend workflows

## FAQ

**Sampling is running but the preview grid stays empty?**
H3's latent stacks 24 video channels and 32 audio channels together, and ComfyUI's native preview hard-codes the first tensor — it hits audio, throws internally and silently gives up. This plugin takes over the sampling callback and tries each tensor in turn; if one step can't be decoded, that step simply shows no frame, and sampling is never interrupted. So a few missing preview frames do not affect the final clip — let the run finish.

**Second pass says the size is too small?**
The pixel count derived from `second_megapixels` must be strictly larger than the first pass. Both are clamped to 2.0 MP, so pushing the first pass too high leaves no room for the second pass. That is exactly why the draft comes first.

**Import fails the contract check?**
A contract requires "one input, one output", and the input/output node titles must match exactly (`输入-原片`, `输出-一采`, and so on). The error lists which landing point is missing and which title does not match.

**What if I change my own workflow?**
Open the settings panel and click **Import** again for the same slot (same name overwrites). The API workflow and the contract are updated together, and the **active** state is preserved.

## Author & community

| | |
|---|---|
| **Maintainer** | [adnis12345](https://github.com/adnis12345) |
| **Repository** | [github.com/adnis12345/ComfyUI-H3-Jianpu-Remix](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix) |
| **Issues** | [Issues](https://github.com/adnis12345/ComfyUI-H3-Jianpu-Remix/issues) |
| **Bilibili / Douyin** | 俭朴的AI玩家 |
| **Author QQ** | 36009427 |
| **QQ group** | 1102813467 |

## Acknowledgements

- [Comfy-Org / ComfyUI](https://github.com/Comfy-Org/ComfyUI) — official MiniMax H3 nodes and canvas conversion
- [MiniMax-AI](https://github.com/MiniMax-AI) — the MiniMax H3 model
- [NikoDemon80/ComfyUI-H3-Motion-Context](https://github.com/NikoDemon80/ComfyUI-H3-Motion-Context) — motion continuity between segments and second-pass continuation
- [Kosinkadink/ComfyUI-VideoHelperSuite](https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite) — video I/O
- [kijai/ComfyUI-Video-Depth-Anything](https://github.com/kijai/ComfyUI-Video-Depth-Anything) — depth video pipeline

## License

Apache-2.0
