# Multi-Liquify —— Photoshop 多图层批量液化（本脚本制作时使用AI辅助进行，限于笔者没有mac平台环境，无法进行测试，若在使用中出现任何Bug，欢迎反馈）

一次液化，批量套用。

在合成预览上自由变形，点“确定”后，把同一份液化网格精确套用到所有选中的像素图层：整批只占一条历史记录，配套脚本一键撤回。

> **TL;DR** — Warp once on a composited preview, then apply the same Liquify mesh to every selected pixel layer through Action Manager. Silent by default, one history state per batch, one-key undo. ExtendScript only — no UXP, no plugin, works fully offline.

---

## 问题

Photoshop 的液化一次只作用于一个图层。当二十个图层需要同一种变形（整体瘦脸、拉长比例、统一卡通化），只能逐个液化：手抖一下就对不齐，而且每层各留一条历史记录。
## 注意：如果液化时选择了组、空图层以及存在液化时没有被改动像素的图层，工具会报错，提醒您不要选择此类对象，这是正常的，报错后仍然会正常保留液化结果，不影响功能的使用。

## 思路

1. **合成预览**：把选中的像素图层复制进一个临时文档，合并成一层；
2. **只液化一次**：在临时文档上打开原生液化窗口，变形只做一次；
3. **取出网格**：Photoshop 会把这次变形的网格写进首选项目录，脚本把它复制成 `multiliquify-mesh.msh`；
4. **逐层套用**：切到每个目标图层，用同一份网格执行 `executeAction("LqFy", …)`；
5. **还原现场**：图层顺序不动，可见性 / 混合模式 / 不透明度 / 蒙版保持原样，图层多选、活动图层、像素选区全部恢复。

```text
选中图层 ──► 临时文档（合成）──► 液化窗口 ──► 网格 .msh
                                               │
       原文档 ◄── 还原选择 ◄── 逐层 executeAction("LqFy") ◄┘
```

![流程](assets/workflow.svg)

## 特性

- **静默**：运行即进液化窗口，点“确定”后自动套用，全程没有确认框，只有出错才提示；
- **一条历史记录**：整批液化被 `suspendHistory` 合并，Ctrl+Z 一次撤销整批；
- **精确撤回**：[Multi-Liquify-Undo.jsx](scripts/Multi-Liquify-Undo.jsx) 只撤回上一次脚本批量液化，不动项目里其它液化或编辑；
- **不破坏结构**：不改图层顺序、混合模式、不透明度、蒙版；
- **自动找网格**：兼容中文 / 英文等各语言版本的上次液化网格文件（文件名关键词 + 文件头签名双重识别）；
- **纯离线**：ExtendScript + Action Manager，不依赖 UXP、不联网。

## 安装

把 `scripts/` 里的两个 `.jsx` 复制到 Photoshop 的脚本目录：

| 平台 | 路径 |
|---|---|
| Windows | `C:\Program Files\Adobe\Adobe Photoshop 20XX\Presets\Scripts\` |
| macOS | `/Applications/Adobe Photoshop 20XX/Presets/Scripts/` |

Windows 可以用安装脚本自动完成（会扫描所有已安装的 Photoshop 版本）：

```powershell
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
```

卸载加 `-Uninstall`。

也可以不安装，用 **文件 > 脚本 > 浏览…** 每次手动运行。

## 快捷键

**编辑 > 键盘快捷键** → 选「应用程序菜单」→ 展开 **文件 > 脚本** → 分别给两个脚本分配按键。建议：

| 脚本 | 建议键 | 作用 |
|---|---|---|
| `Multi-Liquify.jsx` | `alt+ctrl+shify+Z` | 液化并批量套用 |
| `Multi-Liquify-Undo.jsx` | `无需绑定快捷键，直接使用ctrl+z即可撤回液化` | 撤回上一次批量液化 |

## 使用

### 日常流程（默认静默）

1. 在图层面板选中要处理的**像素图层**（可多选，含背景层）；
2. 按 `F5`；
3. 在液化窗口里变形，点“确定”；
4. 结束 —— 所选图层已经全部套用同一份变形。

不会有任何确认框。只有真出错时（有图层失败、编辑目标是蒙版）才弹提示。

### 撤回

按 `F6`：只回退上一次脚本批量液化，回到那一批之前的画面。

- 整批就是一个历史状态，也可以直接 Ctrl+Z；
- 连按两次是空操作；
- 撤不回时（历史被截断、换过文档）才会提示。

### 面板模式（可选）

需要「选择 .msh… / 诊断 / 说明」时，在 `%APPDATA%\Multi-Liquify\settings.txt` 里加一行：

```ini
panel=1
```

之后运行会先打开面板；删掉这一行就回到静默。

## 能处理什么

| 处理 | 跳过 |
|---|---|
| 普通像素图层（含背景层） | 智能对象、文字、形状、调整 / 填充图层、3D、视频、图层组 |

非像素图层的跳过是静默的；**编辑目标是蒙版**的图层会被跳过并提示——否则液化会改蒙版而不是像素。

## 还原了什么

- 图层顺序：完全不改动；
- 可见性 / 混合模式 / 不透明度 / 蒙版：只读不写，退出前再校验一遍；
- 图层多选状态、活动图层：处理结束后恢复；
- 像素选区：有选区时临时存进一个通道，结束后还原并删掉该通道。

## 限制

- 网格与画布像素尺寸绑定：预览和套用必须在同一个文档里；
- 图层组不展开，组内图层需要单独选中；
- 如果文档里有像素选区，套用只在选区内生效，而预览是整张画布合成的；
- 32 位/通道，以及位图 / 索引 / 双色调 / 多通道文档不支持液化；
- 每层是独立变形的，重叠边缘可能与合成预览略有差异。

## 兼容性

- Photoshop 2019 及以上；已在 **Photoshop 2026（27.2）Windows** 实测；
- 脚本为 UTF-8（无 BOM）。若你的系统语言不是中文且面板文字乱码，把文件另存为 UTF-8 with BOM 再试；
- 不依赖任何插件、面板或联网。

## 常见问题

见 [docs/troubleshooting.md](docs/troubleshooting.md)；实现细节见 [docs/how-it-works.md](docs/how-it-works.md)。

## 仓库结构

```text
scripts/     两个 .jsx：主脚本 + 撤回
install/     Windows 安装脚本
docs/        实现说明与排错
tests/       无需 Photoshop 的模拟回归测试
assets/      流程图
```

## 开发

```bash
npm test          # 等价于 node tests/run-tests.js
```

测试用一个模拟的 Photoshop DOM / Action Manager 环境跑完整流程，覆盖：

- 静默流程与面板流程；
- `suspendHistory` 期间历史记录被冻结（这是最容易误判“没生效”的地方）；
- 跨文档复制图层的“源文档必须最前”限制；
- 网格调用方式回退（实现里有 7 种备选）；
- 蒙版目标跳过、像素选区保存还原；
- 撤回脚本的标记定位与步数兜底。

不需要安装 Photoshop。

## 许可

[MIT](LICENSE)。欢迎提 issue / PR。
