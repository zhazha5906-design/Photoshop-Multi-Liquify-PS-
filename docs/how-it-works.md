# 实现说明

这份文档记录 Multi-Liquify 的内部结构，以及实现过程中踩到的 Photoshop 行为细节。如果你要改脚本或做类似工具，这些坑大概率也会遇到。

---

## 1. 为什么用 Action Manager

液化窗口没有可用的 DOM API，唯一入口是 `executeAction`：

| 事件 / 键 | 含义 |
|---|---|
| `LqFy` | 液化滤镜本体（`DialogModes.ALL` 打开窗口，`NO` 直接执行） |
| `LqMD` | 网格路径（“上次液化网格”通道，官方脚本里常见） |
| `LqMe` | 网格数据（可以是 `.msh` 路径字符串，也可以是二进制数据） |

不同 Photoshop 版本对这些键的接受程度不一致，社区里两种写法都有人成功、也有人失败。脚本因此准备了一组备选调用方式（见第 4 节），而不是赌某一种。

---

## 2. 总流程

```text
run
 ├─ 读取选中图层 ID（Action Manager: targetLayersIDs）
 ├─ 分类：像素 / 非像素 / 锁定
 ├─ 建临时文档：复制选中图层 → mergeVisibleLayers → 一层合成预览
 ├─ 在临时文档上 executeAction("LqFy", 空描述符, DialogModes.ALL)   ← 用户只在这里变形
 ├─ 等 Photoshop 写出“上次液化网格” → 复制到脚本目录，统一命名
 ├─ 关闭临时文档（不保存）→ 回到原文档
 ├─ 试跑一层确定可用的调用方式（随后撤销）
 ├─ suspendHistory 内逐层套用网格
 └─ 还原图层属性、多选状态、活动图层、像素选区
```

设计约束：**原文档在“液化窗口”之前完全不动**，所有试验都在临时文档里完成。

---

## 3. 图层读取与分类

- 选中图层：`executeActionGet` 读 `document` 的 `targetLayersIDs`；读不到时退回当前活动图层 ID。
- 每个图层的描述符（`Lyr ` + identifier）里，Action Manager 能拿到 `Vsbl`（可见）、`Opct`（不透明度）、`Md  `（混合模式）、`hasUserMask`、`hasVectorMask`。
- DOM 侧再读一次 `layer.kind` / `typename` / `isBackgroundLayer` / `allLocked` / `pixelsLocked`，两边互为兜底。

判定“可液化”需要同时满足：

```js
layer.typename === "ArtLayer"          // 不是图层组
layer.kind === LayerKind.NORMAL        // 普通像素图层（背景层也是）
!layer.allLocked && !layer.pixelsLocked
```

---

## 4. 网格调用方式与“试跑”

七种备选（`buildStrategies`）：

| # | 方式 | 说明 |
|---|---|---|
| 1 | `LqMD` + 路径字符串 | 社区脚本最常见的写法 |
| 2 | `LqMe` + 路径字符串 | CS6 起可用 |
| 3 | `LqMe` + 二进制数据 | 路径解析失败时兜底 |
| 4 | `LqMD` + `File` 对象 | 个别版本只认对象 |
| 5 | `LqMD` + 首选项目录原始路径 | 脚本缓存的副本不被接受时 |
| 6 | `LqMe` + 首选项目录原始路径 | 同上 |
| 7 | 空描述符 | 兼容模式，依赖“上次网格” |

### 为什么不能逐层用历史记录判断

最初的实现是“执行一次 → 看 `historyStates.length` 有没有变”。这在普通场景成立，但整批液化被 `doc.suspendHistory()` 包住之后就不成立了：

> **suspendHistory 执行期间，Photoshop 不会写入历史状态**，整批操作到结束时才合并成一条。

于是每一层都看到“没有新历史状态”，被误判为没生效；脚本于是把七种方式全试了一遍，报告“成功 0 / N”，而像素其实已经被改过。

### 现在的做法

1. **试跑**（只做一次）：在没有 `suspendHistory` 的情况下，对第一层执行一次候选方式，用历史记录确认它真的生效，然后**立刻把这次试探撤销**；
2. 把找到的方式记进 `settings.txt` 的 `strategy=`；
3. **批量阶段**在 `suspendHistory` 内执行，“不抛异常即成功”，不再逐层验证；
4. 如果连试跑都判断不出来（某些版本不写历史记录），直接退回“不抛异常即成功”，也不报错。

这样即使某个版本对上述键的处理有差异，也能自动收敛到可用的一种，而且不会重复液化。

---

## 5. suspendHistory 与撤回

整批液化写成闭包函数，挂到 `$.global` 上，再交给 suspendHistory 执行：

```js
$.global.__MLQ_BATCH__ = runBatch;
doc.suspendHistory("Multi-Liquify 液化", "$.global.__MLQ_BATCH__()");
```

结果：历史面板里只出现**一条**名为 `Multi-Liquify 液化` 的状态。

配套的 `Multi-Liquify-Undo.jsx` 的做法：

1. 从历史末尾往前找最近的 `Multi-Liquify 液化` 状态；
2. `doc.activeHistoryState = states[标记索引 - 1]`，即回到整批之前；
3. 找不到标记时，按 `settings.txt` 里记录的 `lastBatchSteps` 回退对应步数（`suspendHistory` 不可用时的兜底）；
4. 都没有才提示。

因为按名字定位，撤回只影响这一批，不会把项目里其它液化或编辑一起撤掉。连按两次是空操作。

---

## 6. 跨文档复制图层：源文档必须最前

`app.documents.add()` 建完临时文档后，最前面的文档变成了预览文档。此时复制原文档的图层会报：

> 您只能从最前面的文档复制图层。

所以复制前要把源文档切回最前，复制完再切回预览文档：

```js
app.activeDocument = src;          // 源文档必须最前
// duplicate layers → preview
app.activeDocument = preview;      // 回到预览
```

---

## 7. 枚举映射：DocumentMode ≠ NewDocumentMode

`app.documents.add(width, height, resolution, name, mode, initialFill, …)` 的第 5 个参数要求 `NewDocumentMode`，而 `doc.mode` 返回的是 `DocumentMode`。**两者数值不同**（例如 RGB 在 `DocumentMode` 里是 9，在 `NewDocumentMode` 里是 5），直接传会报：

> 非法参数 - 参数 5 - 枚举值类型错误

必须先显式映射（`newDocMode()`）。

---

## 8. 选区检测：不要碰 `selection.bounds`

没有像素选区时，`doc.selection.bounds` 会抛 1302「没有这种元素」，而且这个错误在部分版本里会绕过 `try/catch` 直接中断脚本。脚本改成用 Action Manager 读文档的 `selection` 属性：

```js
var ref = new ActionReference();
ref.putProperty(stringIDToTypeID("property"), stringIDToTypeID("selection"));
ref.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
return executeActionGet(ref).hasKey(stringIDToTypeID("selection"));
```

没有选区时这个键根本不存在，不会产生异常。

---

## 9. 网格发现

“上次液化网格”的文件名随 Photoshop 语言变化，中文版是 `液化上次网格.psp`，英文版是 `Liquify Last Mesh.psp`。脚本在 `app.preferencesFolder` 下扫描 `*.psp`：

1. 已知文件名优先；
2. 否则用多语言关键词匹配（liquify / 液化 / verfl / maß / 网格 / liquéfier …）；
3. 排除首选选项类文件（`首选项` / `Preferences`）；
4. 读前 64 字节做签名校验（`Lqfy` / `Mesh` 等 4CC，小端存储，正反序都检查）；
5. 按“可信度 + 修改时间”排序取第一个。

找到后复制成固定名字 `%APPDATA%\Multi-Liquify\multiliquify-mesh.msh`，之后所有调用都用这个稳定路径（并保留首选项目录原始路径作为备选策略）。

面板模式下可以再用「选择 .msh…」指定任意网格文件，路径存进 `settings.txt` 的 `customMesh=`。

---

## 10. 蒙版保护

图层如果当前编辑目标是蒙版，`LqFy` 会改蒙版而不是像素。脚本读取文档的 `targetChannels` 判断：

- 是蒙版 → 先尝试切回像素通道（按文档模式选 `RGB ` / `CMYK` / `Grys`），再重新选中图层；
- 仍切不回来 → 跳过该图层并在结果里说明，绝不悄悄改蒙版。

---

## 11. 状态文件

`%APPDATA%\Multi-Liquify\settings.txt`（macOS 为 `~/Library/Application Support/Multi-Liquify/settings.txt`）：

```ini
customMesh=
strategy=LqMD
panel=
lastBatchSteps=1
```

| 键 | 含义 |
|---|---|
| `customMesh` | 自定义 `.msh` 路径；空表示用“上次液化网格” |
| `strategy` | 上次试跑确认可用的调用方式 |
| `panel` | 填 `1` 打开面板模式 |
| `lastBatchSteps` | 上次批量在历史里占了几步（撤回兜底） |

`multiliquify-mesh.msh` 是网格缓存，删掉会自动从 Photoshop 首选项目录重新取。

---

## 12. 取舍

- **只做像素图层**：智能对象/文字等需要先栅格化，涉及不可逆操作，交给你自己决定；
- **不展开图层组**：组内图层的坐标与组变换有关，批量套用容易错位；
- **每层独立变形**：与合成预览在重叠边缘会有差异，这是“同一网格分别套用”的固有语义；
- **一条历史记录**：用 `suspendHistory` 换来“一次撤销整批”，代价是批次内不能再单独撤销某一层。
