#target photoshop
/*
 * Multi-Liquify.jsx  |  v2.0  |  2026-11
 * ---------------------------------------------------------------------------
 * 纯 ExtendScript + Action Manager，完全离线，不依赖 UXP。
 * 优先兼容 Photoshop 2026（27.x），同时保留 CC 2019+ 的退路。
 *
 * 流程：
 *   1) 读取目标图层：Action Manager 取 targetLayersIDs，再逐个读取名称、类型、
 *      可见性、混合模式、不透明度、蒙版状态（DOM 与 AM 双重读取，互为兜底）。
 *   2) 合成预览：把选中的像素图层复制进一个临时文档并合并成一层，
 *      在临时文档上打开一次原生液化窗口 —— 原始文档在这一步完全不动。
 *   3) 保存网格：读取 Photoshop 写出的“上次液化网格”，复制到脚本自己的目录并
 *      统一命名为 multiliquify-mesh.msh；也支持用户指定的 .msh。
 *   4) 逐层液化：切到每个目标图层，executeAction("LqFy", 网格描述符, NO) 应用
 *      同一份网格；调用方式有 7 种备选。第一次运行会先对一层试跑一次、
 *      用历史记录确认哪种方式真的生效，再撤销这次试跑；整批执行时因为被
 *      suspendHistory 包住，Photoshop 不会即时写历史状态，所以批量阶段只认
 *      “不抛异常即成功”，不会误报失败。
 *   5) 还原结构：图层顺序不动；可见性 / 混合模式 / 不透明度 / 蒙版原样保留；
 *      图层多选状态、原始活动图层、像素选区都恢复。
 *
 * 默认全静默：运行 → 合成预览 → 液化窗口 → 点确定后自动套用到所选图层，
 * 全程没有确认框，只有出错才弹提示。整批液化合并成一条历史记录
 * （名字 “Multi-Liquify 液化”），配套的 Multi-Liquify-Undo.jsx 只撤回这一批。
 * 需要面板（选择 .msh / 诊断 / 说明）时，在 settings.txt 里加一行 panel=1。
 *
 * 相对 v1.0 修复的问题：
 *   · MESH_FILE 未定义 —— 网格路径统一由 meshStorePath() / resolveMesh() 管理。
 *   · isSupportedRaster() 没有返回值 —— 改为 classifySelection() 返回明确的分类结果。
 *   · 网格文件名散落各处 —— 全部收进 CFG（PREF_NAMES / PREF_HINT / MESH_NAME）。
 *   · “上次液化网格”只认两种文件名 —— 改为多语言文件名 + 文件头签名识别，
 *     所以中文版（液化上次网格.psp）、英文版（Liquify Last Mesh.psp）都能找到。
 *   · 预览直接对原图层液化 —— 改为临时文档合成预览，原文档零改动。
 *
 * 已知限制：
 *   · 只处理普通像素图层；智能对象、文字、形状、调整、填充、3D、视频、图层组会跳过。
 *   · 网格与画布像素尺寸相关：目标图层应与预览使用同一套画布坐标（同一文档即可）。
 *   · 图层蒙版不会被网格变形（脚本会把蒙版原样保留，并跳过“编辑目标是蒙版”的图层）。
 *   · 每层一次历史记录，可逐步 Ctrl+Z 撤销；批量操作前仍建议先备份文档。
 * ---------------------------------------------------------------------------
 */

(function () {

    // =====================================================================
    // 0) 配置区：所有网格文件名、目录、候选命名都集中在这里
    // =====================================================================
    var CFG = {
        TITLE: "Multi-Liquify 2.0",

        // 脚本自己的网格缓存目录（位于用户数据目录，跨版本、跨语言固定）
        STORE_DIR: "Multi-Liquify",
        // 统一网格文件名：不管来源是“上次网格”还是自定义 .msh，都复制成这个名字
        MESH_NAME: "multiliquify-mesh.msh",
        // 脚本设置文件（记住自定义网格路径、已验证可用的调用方式）
        CONFIG_NAME: "settings.txt",

        // Photoshop 首选项目录里“上次液化网格”的已知文件名（命中优先级最高）
        PREF_NAMES: [
            "液化上次网格.psp",
            "Liquify Last Mesh.psp",
            "LiquifyLastMesh.psp"
        ],
        // 其他语言版本的兜底识别：文件名含这些词就当作疑似网格
        PREF_HINT: /(liquify|mesh|verfl|licu|liqu[eé]fi|fluidific|plasti|液化|网格|gitter|maillage|malla|malha|メッシュ|리퀴|액화|искаж|сетк)/i,
        // 这些词出现则肯定不是网格（例如“液化首选项.psp”）
        PREF_EXCLUDE: /(pref|option|setting|config|首选项|选项|环境设置|einstellung|pr[ée]f[ée]rence|設定|설정)/i,

        // 临时预览文档名
        PREVIEW_NAME: "MLQ-Preview",
        // 批量液化在历史记录里合并成一个状态，名字用这个；撤回脚本按它精确定位
        HISTORY_MARK: "Multi-Liquify 液化",
        // 网格文件头里出现的标记（Photoshop 用 4CC 小端存储，所以正反序都检查）
        MESH_TAGS: ["Mesh", "hseM", "LqMe", "eMqL", "Lqfy", "yfqL", "LqMD", "DMqL"]
    };

    // 当前执行阶段：出错时附在提示里，方便定位是哪一步出的问题
    var STAGE = "启动";

    // =====================================================================
    // 1) 基础工具
    // =====================================================================
    var binaryCache = {};

    function c4(id) { return charIDToTypeID(id); }
    function s4(id) { return stringIDToTypeID(id); }

    function trim(s) { return String(s).replace(/^\s+|\s+$/g, ""); }

    function pad2(n) { return (n < 10 ? "0" : "") + n; }

    function fmtTime(d) {
        if (!d) return "—";
        try {
            return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
                   " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
        } catch (e) { return "—"; }
    }

    function fmtSize(n) {
        if (n === null || n === undefined) return "—";
        if (n < 1024) return n + " B";
        if (n < 1024 * 1024) return (Math.round(n / 102.4) / 10) + " KB";
        return (Math.round(n / 104857.6) / 10) + " MB";
    }

    function shortenPath(p, max) {
        p = String(p);
        if (p.length <= max) return p;
        var head = Math.floor((max - 3) / 2);
        var tail = max - 3 - head;
        return p.substring(0, head) + "…" + p.substring(p.length - tail);
    }

    // 滚动式信息 / 错误对话框（避免 alert 截断长文本，与 RCM 系列脚本保持一致）
    function report(title, message) {
        var w = new Window("dialog", title);
        w.orientation = "column";
        w.alignChildren = ["fill", "fill"];
        w.spacing = 10;
        w.margins = 14;
        var field = w.add("edittext", undefined, String(message), {
            multiline: true,
            scrolling: true,
            readonly: true
        });
        field.preferredSize = [560, 320];
        var row = w.add("group");
        row.alignment = "right";
        row.add("button", undefined, "确定", { name: "ok" });
        w.show();
    }

    function fail(title, message) { report(title, message); }

    function guarded(fn) {
        try {
            fn();
        } catch (e) {
            fail(CFG.TITLE, String(e && e.message ? e.message : e) +
                "\n阶段：" + STAGE +
                (e && e.line ? "\n（第 " + e.line + " 行）" : ""));
        }
    }

    // =====================================================================
    // 2) 网格管理（唯一入口：所有网格路径都从这里来）
    // =====================================================================
    function storeFolder() {
        var folder = new Folder(Folder.userData.fsName + "/" + CFG.STORE_DIR);
        if (!folder.exists) {
            try { folder.create(); } catch (e) {}
        }
        return folder;
    }

    function meshStorePath() {
        return storeFolder().fsName + "/" + CFG.MESH_NAME;
    }

    function settingsFile() {
        return new File(storeFolder().fsName + "/" + CFG.CONFIG_NAME);
    }

    function readSettings() {
        var out = { customMesh: "", strategy: "", panel: "", lastBatchSteps: "" };
        var f = settingsFile();
        if (!f.exists) return out;
        try {
            f.encoding = "UTF-8";
            if (!f.open("r")) return out;
            var text = f.read();
            f.close();
            var lines = String(text).split(/[\r\n]+/);
            for (var i = 0; i < lines.length; i++) {
                var line = lines[i];
                var eq = line.indexOf("=");
                if (eq <= 0) continue;
                var key = trim(line.substring(0, eq));
                var value = trim(line.substring(eq + 1));
                if (key === "customMesh") out.customMesh = value;
                else if (key === "strategy") out.strategy = value;
                else if (key === "panel") out.panel = value;
                else if (key === "lastBatchSteps") out.lastBatchSteps = value;
            }
        } catch (e) {}
        return out;
    }

    function writeSettings(map) {
        try {
            var f = settingsFile();
            f.encoding = "UTF-8";
            if (!f.open("w")) return false;
            for (var key in map) {
                if (map.hasOwnProperty(key)) f.writeln(key + "=" + map[key]);
            }
            f.close();
            return true;
        } catch (e) { return false; }
    }

    function saveSetting(key, value) {
        var map = readSettings();
        map[key] = value;
        writeSettings(map);
    }

    // 读取文件前 64 字节判断是不是液化网格：true / false / null(读不了)
    function looksLikeMesh(file) {
        try {
            if (!file || !file.exists) return false;
            var f = new File(file.fsName);
            var size = 0;
            try { size = f.length; } catch (e0) {}
            if (size < 64) return false;
            f.encoding = "BINARY";
            if (!f.open("r")) return null;
            var head = f.read(64);
            f.close();
            if (!head) return null;
            for (var i = 0; i < CFG.MESH_TAGS.length; i++) {
                if (head.indexOf(CFG.MESH_TAGS[i]) >= 0) return true;
            }
            return false;
        } catch (e) { return null; }
    }

    function readBinaryFile(path) {
        if (binaryCache[path]) return binaryCache[path];
        try {
            var f = new File(path);
            f.encoding = "BINARY";
            if (!f.open("r")) return null;
            var data = f.read();
            f.close();
            if (data) binaryCache[path] = data;
            return data;
        } catch (e) { return null; }
    }

    function importMesh(srcFile, destPath) {
        try {
            if (!srcFile || !srcFile.exists) return false;
            var dest = new File(destPath);
            if (dest.exists) {
                try { dest.remove(); } catch (e0) {}
            }
            var ok = srcFile.copy(destPath);
            var check = new File(destPath);
            return !!(ok && check.exists && check.length > 0);
        } catch (e) { return false; }
    }

    function isKnownPrefName(name) {
        var lower = String(name).toLowerCase();
        for (var i = 0; i < CFG.PREF_NAMES.length; i++) {
            if (lower === CFG.PREF_NAMES[i].toLowerCase()) return true;
        }
        return false;
    }

    // 扫描首选项目录里所有疑似“上次液化网格”的文件，按可信度 + 修改时间排序
    function scanPrefsMeshes() {
        var out = [];
        var dir = null;
        try { dir = app.preferencesFolder; } catch (e) { return out; }
        if (!dir) return out;

        var files = [];
        try { files = dir.getFiles("*.psp"); } catch (e2) { return out; }

        for (var i = 0; i < files.length; i++) {
            var f = files[i];
            var name = "";
            try { name = f.displayName; } catch (e3) {
                try { name = f.name; } catch (e4) { name = ""; }
            }
            if (!name) continue;

            var known = isKnownPrefName(name);
            if (!known) {
                if (CFG.PREF_EXCLUDE.test(name)) continue;
                if (!CFG.PREF_HINT.test(name)) continue;
            }

            var score = known ? 3 : 1;
            var signature = looksLikeMesh(f);
            if (signature === false) continue;
            if (signature === true) score += 1;

            var size = 0, modified = null;
            try { size = f.length; } catch (e5) {}
            try { modified = f.modified; } catch (e6) {}

            out.push({
                name: name,
                file: f,
                size: size,
                modified: modified,
                signature: signature,
                score: score
            });
        }

        out.sort(function (a, b) {
            if (a.score !== b.score) return b.score - a.score;
            var ta = a.modified ? a.modified.getTime() : 0;
            var tb = b.modified ? b.modified.getTime() : 0;
            return tb - ta;
        });
        return out;
    }

    function pickLastPrefMesh() {
        var list = scanPrefsMeshes();
        return list.length ? list[0].file : null;
    }

    // 解析当前可用的网格：自定义 .msh 优先，否则用“上次液化网格”的最新副本
    function resolveMesh() {
        var settings = readSettings();

        var custom = null;
        if (settings.customMesh) {
            var cf = new File(settings.customMesh);
            if (cf.exists && looksLikeMesh(cf) !== false) custom = cf;
        }

        var prefs = pickLastPrefMesh();
        var storePath = meshStorePath();
        var store = new File(storePath);
        var storeOk = store.exists && looksLikeMesh(store) !== false;

        // 让脚本缓存跟上 Photoshop 刚写出的网格（1.5 秒容差，避免同一文件反复复制）
        if (prefs && (!storeOk || isNewer(prefs, store, 1500))) {
            if (importMesh(prefs, storePath)) storeOk = true;
        }

        var lastFile = storeOk ? new File(storePath) : prefs;

        if (custom) {
            return {
                source: "custom",
                path: custom.fsName,
                size: custom.length,
                modified: custom.modified,
                prefsPath: null
            };
        }
        if (lastFile) {
            return {
                source: "last",
                path: lastFile.fsName,
                size: lastFile.length,
                modified: lastFile.modified,
                prefsPath: prefs ? prefs.fsName : null
            };
        }
        return null;
    }

    function isNewer(a, b, slack) {
        try {
            return a.modified.getTime() > b.modified.getTime() + (slack || 0);
        } catch (e) { return false; }
    }

    function meshLabel(rec) {
        if (!rec) return "无";
        if (rec.source === "custom") return "自定义 .msh";
        return "上次液化网格";
    }

    // =====================================================================
    // 3) 图层读取与选择（Action Manager 为主，DOM 为辅）
    // =====================================================================
    function amDesc(layerID) {
        try {
            var ref = new ActionReference();
            ref.putIdentifier(c4("Lyr "), layerID);
            return executeActionGet(ref);
        } catch (e) { return null; }
    }

    function activeLayerID() {
        try {
            var ref = new ActionReference();
            ref.putProperty(c4("Prpr"), s4("layerID"));
            ref.putEnumerated(c4("Lyr "), c4("Ordn"), c4("Trgt"));
            return executeActionGet(ref).getInteger(s4("layerID"));
        } catch (e) { return null; }
    }

    // 读取用户当前选中的所有图层 ID
    function selectedLayerIDs() {
        var ids = [];
        try {
            var ref = new ActionReference();
            ref.putProperty(s4("property"), s4("targetLayersIDs"));
            ref.putEnumerated(s4("document"), s4("ordinal"), s4("targetEnum"));
            var desc = executeActionGet(ref);
            if (desc.hasKey(s4("targetLayersIDs"))) {
                var list = desc.getList(s4("targetLayersIDs"));
                for (var i = 0; i < list.count; i++) {
                    ids.push(list.getReference(i).getIdentifier(s4("layerID")));
                }
            }
        } catch (e) {}
        if (!ids.length) {
            var one = activeLayerID();
            if (one !== null) ids.push(one);
        }
        return ids;
    }

    function selectLayerByID(id, add) {
        var ref = new ActionReference();
        ref.putIdentifier(c4("Lyr "), id);
        var desc = new ActionDescriptor();
        desc.putReference(c4("null"), ref);
        if (add) {
            desc.putEnumerated(s4("selectionModifier"), s4("selectionModifierType"), s4("addToSelection"));
        }
        desc.putBoolean(c4("MkVs"), false);
        executeAction(c4("slct"), desc, DialogModes.NO);
    }

    function indexIn(container, layer) {
        var arr;
        try { arr = container.layers; } catch (e) { return -1; }
        for (var i = 0; i < arr.length; i++) {
            try { if (arr[i].id === layer.id) return i; } catch (e2) {}
        }
        return -1;
    }

    function findLayerByID(container, id) {
        var arr;
        try { arr = container.layers; } catch (e) { return null; }
        for (var i = 0; i < arr.length; i++) {
            var layer = arr[i];
            var lid = -1;
            try { lid = layer.id; } catch (e2) { lid = -1; }
            if (lid === id) return layer;
            if (layer.typename === "LayerSet") {
                var inner = findLayerByID(layer, id);
                if (inner) return inner;
            }
        }
        return null;
    }

    function kindName(kind) {
        try {
            switch (kind) {
                case LayerKind.NORMAL: return "像素图层";
                case LayerKind.TEXT: return "文字图层";
                case LayerKind.SMARTOBJECT: return "智能对象";
                case LayerKind.SOLIDFILL: return "纯色填充";
                case LayerKind.GRADIENTFILL: return "渐变填充";
                case LayerKind.PATTERNFILL: return "图案填充";
                case LayerKind.LEVELS: return "色阶调整";
                case LayerKind.CURVES: return "曲线调整";
                case LayerKind.LAYER3D: return "3D 图层";
                case LayerKind.VIDEO: return "视频图层";
                default: return "其他类型(" + kind + ")";
            }
        } catch (e) { return "未知类型(" + kind + ")"; }
    }

    function layerInfo(layer, id) {
        var info = {
            id: id,
            layer: layer,
            name: "图层 " + id,
            typename: "?",
            kind: -1,
            kindName: "未知",
            visible: true,
            opacity: 100,
            blend: null,
            blendAM: null,
            hasMask: false,
            hasVectorMask: false,
            isBackground: false,
            locked: false
        };
        if (!layer) return info;
        try { info.name = layer.name; } catch (e0) {}
        try { info.typename = layer.typename; } catch (e1) {}
        try { info.kind = layer.kind; info.kindName = kindName(layer.kind); } catch (e2) {}
        try { info.visible = layer.visible; } catch (e3) {}
        try { info.opacity = layer.opacity; } catch (e4) {}
        try { info.blend = layer.blendMode; } catch (e5) {}
        try { info.isBackground = layer.isBackgroundLayer; } catch (e6) {}
        try { info.locked = !!(layer.allLocked || layer.pixelsLocked); } catch (e7) {}

        // 可见性 / 不透明度 / 混合模式：Action Manager 读一次，DOM 读不到时用它兜底
        var desc = amDesc(id);
        if (desc) {
            try {
                if (desc.hasKey(c4("Vsbl"))) info.visible = desc.getBoolean(c4("Vsbl"));
            } catch (e8) {}
            try {
                if (desc.hasKey(c4("Opct"))) info.opacity = desc.getInteger(c4("Opct"));
            } catch (e9) {}
            try {
                if (desc.hasKey(c4("Md  "))) info.blendAM = desc.getEnumerationValue(c4("Md  "));
            } catch (e10) {}
            try {
                if (desc.hasKey(s4("hasUserMask"))) info.hasMask = desc.getBoolean(s4("hasUserMask"));
            } catch (e11) {}
            try {
                if (desc.hasKey(s4("hasVectorMask"))) info.hasVectorMask = desc.getBoolean(s4("hasVectorMask"));
            } catch (e12) {}
        }
        return info;
    }

    // 把所选图层分成“可液化”和“跳过”两类（修复 v1.0 里 isSupportedRaster 无返回值的问题）
    function classifySelection(doc, ids) {
        var targets = [];
        var skipped = [];
        var details = [];
        for (var i = 0; i < ids.length; i++) {
            var layer = findLayerByID(doc, ids[i]);
            if (!layer) {
                skipped.push("ID " + ids[i] + "（找不到图层）");
                continue;
            }
            var info = layerInfo(layer, ids[i]);
            details.push(info);
            if (info.typename !== "ArtLayer") {
                skipped.push(info.name + "（图层组）");
            } else if (info.kind !== LayerKind.NORMAL) {
                skipped.push(info.name + "（" + info.kindName + "）");
            } else if (info.locked) {
                skipped.push(info.name + "（已锁定）");
            } else {
                targets.push(info);
            }
        }
        return { targets: targets, skipped: skipped, details: details };
    }

    // 图层在图层树里的堆叠路径（0 表示最上层），用于把多选图层按原顺序放回预览文档
    function layerPath(layer) {
        var path = [];
        var cur = layer;
        var guard = 0;
        while (cur && cur.typename !== "Document" && guard++ < 64) {
            var parent = cur.parent;
            var idx = indexIn(parent, cur);
            if (idx < 0) break;
            path.unshift(idx);
            cur = parent;
        }
        return path;
    }

    function comparePath(a, b) {
        var n = Math.min(a.length, b.length);
        for (var i = 0; i < n; i++) {
            if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
        }
        return a.length - b.length;
    }

    // 返回“底 -> 顶”顺序，方便用 PLACEATBEGINNING 逐个插入
    function sortByStacking(targets) {
        var arr = [];
        for (var i = 0; i < targets.length; i++) {
            arr.push({ info: targets[i], path: layerPath(targets[i].layer) });
        }
        arr.sort(function (a, b) { return comparePath(a.path, b.path); });
        var out = [];
        for (var j = arr.length - 1; j >= 0; j--) out.push(arr[j].info);
        return out;
    }

    // 恢复图层多选：最后加入的那个成为活动图层，尽量还原原始状态
    function restoreLayerSelection(ids, activeID) {
        if (!ids || !ids.length) return;
        var order = [];
        for (var i = ids.length - 1; i >= 0; i--) {
            if (activeID !== null && ids[i] === activeID) continue;
            order.push(ids[i]);
        }
        if (activeID !== null) order.push(activeID);
        if (!order.length) return;
        try { selectLayerByID(order[0], false); } catch (e) { return; }
        for (var j = 1; j < order.length; j++) {
            try { selectLayerByID(order[j], true); } catch (e2) {}
        }
    }

    // 记录并恢复图层属性（液化本身不改这些，属于保险动作）
    function snapshot(doc, ids) {
        var state = {
            ids: ids.slice ? ids.slice(0) : ids,
            activeID: activeLayerID(),
            layers: []
        };
        for (var i = 0; i < state.ids.length; i++) {
            var layer = findLayerByID(doc, state.ids[i]);
            if (!layer) continue;
            var rec = { id: state.ids[i], visible: null, opacity: null, blend: null };
            try { rec.visible = layer.visible; } catch (e0) {}
            try { rec.opacity = layer.opacity; } catch (e1) {}
            try { rec.blend = layer.blendMode; } catch (e2) {}
            state.layers.push(rec);
        }
        return state;
    }

    function restoreLayerProps(doc, state) {
        for (var i = 0; i < state.layers.length; i++) {
            var rec = state.layers[i];
            var layer = findLayerByID(doc, rec.id);
            if (!layer) continue;
            try {
                if (rec.visible !== null && layer.visible !== rec.visible) layer.visible = rec.visible;
            } catch (e0) {}
            try {
                if (rec.opacity !== null && layer.opacity !== rec.opacity) layer.opacity = rec.opacity;
            } catch (e1) {}
            try {
                if (rec.blend !== null && layer.blendMode !== rec.blend) layer.blendMode = rec.blend;
            } catch (e2) {}
        }
    }

    // 像素选区的保存 / 还原（液化会按选区范围生效，选区本身要保持原样）
    //
    // 注意：判断“有没有选区”绝对不能用 doc.selection.bounds —— 没有选区时
    // Photoshop 会抛 1302「没有这种元素」，而且这个错误在部分版本里会绕过
    // try/catch 直接中断脚本。这里改用 Action Manager 读 document 的 selection 属性，
    // 没有选区时该键直接不存在，不会产生任何异常。
    function hasPixelSelection(doc) {
        try {
            var ref = new ActionReference();
            ref.putProperty(s4("property"), s4("selection"));
            ref.putEnumerated(c4("Dcmn"), c4("Ordn"), c4("Trgt"));
            var desc = executeActionGet(ref);
            return desc.hasKey(s4("selection"));
        } catch (e) { return false; }
    }

    function savePixelSelection(doc) {
        var saved = { had: false, channel: null };
        if (!hasPixelSelection(doc)) return saved;   // 没有选区就什么都不做
        try {
            var ch = doc.channels.add();
            ch.name = "__MLQ_TEMP_SELECTION__";
            try {
                doc.selection.store(ch);
            } catch (eStore) {
                try { ch.remove(); } catch (eRm) {}   // 存不下就把临时通道删掉
                return saved;
            }
            saved.had = true;
            saved.channel = ch;
        } catch (e) {}
        return saved;
    }

    function restorePixelSelection(doc, saved) {
        try {
            if (saved.had && saved.channel) doc.selection.load(saved.channel, SelectionType.REPLACE);
        } catch (e0) {}
        try { if (saved.channel) saved.channel.remove(); } catch (e1) {}
    }

    // 当前编辑目标是图层蒙版时返回 true（此时液化会改蒙版而不是像素）
    function isMaskTargeted() {
        try {
            var ref = new ActionReference();
            ref.putProperty(s4("property"), s4("targetChannels"));
            ref.putEnumerated(c4("Dcmn"), c4("Ordn"), c4("Trgt"));
            var desc = executeActionGet(ref);
            if (!desc.hasKey(s4("targetChannels"))) return null;
            var list = desc.getList(s4("targetChannels"));
            for (var i = 0; i < list.count; i++) {
                var r = list.getReference(i);
                try {
                    if (r.getDesiredClass() === c4("Chnl")) {
                        var value = r.getEnumeratedValue();
                        if (value === c4("Msk ")) return true;
                    }
                } catch (e) {}
            }
            return false;
        } catch (e2) { return null; }
    }

    // 尽量把编辑目标切回图层像素；做不到就返回 false（由调用方跳过该图层）
    function targetChannelCandidates(doc) {
        var keys = [];
        try {
            var mode = doc.mode;
            if (mode === DocumentMode.CMYK) keys.push("CMYK");
            else if (mode === DocumentMode.GRAYSCALE) keys.push("Grys");
        } catch (e) {}
        if (!keys.length) keys.push("RGB ");
        return keys;
    }

    function ensurePixelTarget() {
        if (isMaskTargeted() !== true) return true;

        var doc = app.activeDocument;
        var keys = targetChannelCandidates(doc);
        var switched = false;
        for (var i = 0; i < keys.length; i++) {
            try {
                var ref = new ActionReference();
                ref.putEnumerated(c4("Chnl"), c4("Chnl"), c4(keys[i]));
                var desc = new ActionDescriptor();
                desc.putReference(c4("null"), ref);
                desc.putBoolean(c4("MkVs"), false);
                executeAction(c4("slct"), desc, DialogModes.NO);
                switched = true;
                break;
            } catch (e) {}
        }
        if (!switched) return false;

        var current = activeLayerID();
        if (current !== null) {
            try { selectLayerByID(current, false); } catch (e2) {}
        }
        return isMaskTargeted() !== true;
    }

    // =====================================================================
    // 4) 液化调用：多种 Action Manager 方案，用历史记录验证是否真的生效
    // =====================================================================
    function historyLength() {
        try { return app.activeDocument.historyStates.length; } catch (e) { return -1; }
    }

    // 依据网格来源生成备选调用方案
    function buildStrategies(rec) {
        var primary = rec.path;
        var prefs = (rec.prefsPath && rec.prefsPath !== primary) ? rec.prefsPath : null;
        var list = [];

        // 1. LqMD + 字符串路径：Photoshop 官方脚本常见的“上次网格”通道
        list.push({
            id: "LqMD",
            label: "LqMD + 字符串路径",
            build: function () {
                var d = new ActionDescriptor();
                d.putString(c4("LqMD"), primary);
                return d;
            }
        });

        // 2. LqMe + 字符串路径：CS6 起可用，直接指向 .msh
        list.push({
            id: "LqMe",
            label: "LqMe + 字符串路径",
            build: function () {
                var d = new ActionDescriptor();
                d.putString(c4("LqMe"), primary);
                return d;
            }
        });

        // 3. LqMe + 二进制数据：路径解析失败时的兜底
        list.push({
            id: "LqMeData",
            label: "LqMe + 二进制网格数据",
            build: function () {
                var data = readBinaryFile(primary);
                if (!data) throw new Error("无法读取网格文件：" + primary);
                var d = new ActionDescriptor();
                d.putData(c4("LqMe"), data);
                return d;
            }
        });

        // 4. LqMD + File 对象
        list.push({
            id: "LqMDPath",
            label: "LqMD + File 对象",
            build: function () {
                var d = new ActionDescriptor();
                d.putPath(c4("LqMD"), new File(primary));
                return d;
            }
        });

        // 5/6. 直接使用首选项目录里的原始文件（脚本缓存副本不被接受时）
        if (prefs) {
            list.push({
                id: "LqMDprefs",
                label: "LqMD + 首选项目录原始路径",
                build: function () {
                    var d = new ActionDescriptor();
                    d.putString(c4("LqMD"), prefs);
                    return d;
                }
            });
            list.push({
                id: "LqMeprefs",
                label: "LqMe + 首选项目录原始路径",
                build: function () {
                    var d = new ActionDescriptor();
                    d.putString(c4("LqMe"), prefs);
                    return d;
                }
            });
        }

        // 7. 兼容模式：某些版本会把“上次网格”当作默认值
        list.push({
            id: "plain",
            label: "兼容模式（不带网格参数）",
            build: function () { return new ActionDescriptor(); }
        });

        return list;
    }

    function orderedStrategies(rec, preferredID) {
        var list = buildStrategies(rec);
        if (!preferredID) return list;
        var out = [];
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === preferredID) out.push(list[i]);
        }
        for (var j = 0; j < list.length; j++) {
            if (list[j].id !== preferredID) out.push(list[j]);
        }
        return out;
    }

    // 把同一份网格应用到当前活动图层
    //
    // verifyByHistory：是否用历史记录判断“真的生效了”。
    // 注意：在 doc.suspendHistory() 内部，Photoshop 不会即时写入历史状态，
    // 整批操作要到结束时才合并成一条，所以那里只能用“没抛异常”来判断，
    // 否则每一层都会误报“命令被接受但没有产生历史记录”。
    function applyMeshToActiveLayer(rec, preferredID, verifyByHistory) {
        var strategies = orderedStrategies(rec, preferredID);
        var notes = [];
        for (var i = 0; i < strategies.length; i++) {
            var st = strategies[i];
            var before = verifyByHistory ? historyLength() : 0;
            var desc = null;
            try {
                desc = st.build();
            } catch (e0) {
                notes.push(st.label + "：" + e0.message);
                continue;
            }
            try {
                executeAction(c4("LqFy"), desc, DialogModes.NO);
            } catch (e1) {
                notes.push(st.label + "：" + e1.message);
                continue;
            }
            if (!verifyByHistory) {
                return { ok: true, id: st.id, label: st.label, notes: notes };
            }
            var after = historyLength();
            if (after === -1 || after > before) {
                return { ok: true, id: st.id, label: st.label, notes: notes };
            }
            notes.push(st.label + "：命令被接受但没有产生历史记录");
        }
        return { ok: false, notes: notes };
    }

    function strategyKnown(rec, id) {
        if (!id) return false;
        var list = orderedStrategies(rec, "");
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === id) return true;
        }
        return false;
    }

    // 在真实文档里对一层试跑一次，用历史记录判断哪种调用方式真的生效，
    // 然后立刻把这次试探撤销掉（所以不会留下多余的液化）。
    // 这样整批液化在 suspendHistory 里执行时就可以安全地“不抛异常即成功”。
    function probeStrategy(rec, layer) {
        var result = { found: false, id: "", label: "", notes: [] };
        var doc = app.activeDocument;
        var strategies = orderedStrategies(rec, "");

        for (var i = 0; i < strategies.length; i++) {
            var st = strategies[i];
            var desc = null;
            try {
                desc = st.build();
            } catch (e0) {
                result.notes.push(st.label + "：" + e0.message);
                continue;
            }

            var before = historyLength();
            try {
                selectLayerByID(layer.id, false);
                if (!ensurePixelTarget()) {
                    result.notes.push(st.label + "：当前编辑目标是蒙版");
                    continue;
                }
                executeAction(c4("LqFy"), desc, DialogModes.NO);
            } catch (e1) {
                result.notes.push(st.label + "：" + e1.message);
                continue;
            }

            var after = historyLength();
            if (after === -1 || after > before) {
                var undone = true;
                try { doc.activeHistoryState = doc.historyStates[before - 1]; }
                catch (e2) { undone = false; }

                if (!undone) {
                    result.notes.push(st.label + "：试跑生效但撤销失败，已中止以免重复液化");
                    return result;      // found 仍为 false，外层会放弃，不会重复液化
                }
                result.found = true;
                result.id = st.id;
                result.label = st.label;
                return result;
            }
            result.notes.push(st.label + "：命令被接受但没有产生历史记录");
        }
        return result;
    }

    // =====================================================================
    // 5) 预览：临时文档合成，再打开一次原生液化窗口
    // =====================================================================
    function toPx(value) {
        var n = 0;
        try { n = value.as("px"); } catch (e0) {
            try { n = Number(value); } catch (e1) { n = 0; }
        }
        if (!n || isNaN(n)) n = 1;
        return new UnitValue(n, "px");
    }

    function modeSupportsLiquify(doc) {
        try {
            if (doc.bitsPerChannel === BitsPerChannelType.THIRTYTWO) {
                fail(CFG.TITLE, "32 位/通道的文档不支持液化。\n请先转为 16 位或 8 位再运行。");
                return false;
            }
        } catch (e0) {}
        try {
            var mode = doc.mode;
            if (mode === DocumentMode.BITMAP || mode === DocumentMode.INDEXED ||
                mode === DocumentMode.DUOTONE || mode === DocumentMode.MULTICHANNEL) {
                fail(CFG.TITLE, "当前文档模式（位图 / 索引 / 双色调 / 多通道）不支持液化。");
                return false;
            }
        } catch (e1) {}
        return true;
    }

    // Document.mode 给出的是 DocumentMode，而 documents.add() 的第 5 个参数要的是
    // NewDocumentMode。两个枚举的数值并不相同（例如 RGB 在两者里是不同数字），
    // 直接把 doc.mode 传进去就会报“非法参数 - 参数 5 - 枚举值类型错误”。必须先映射。
    function newDocMode(doc) {
        var mode = -1;
        try { mode = doc.mode; } catch (e) { return NewDocumentMode.RGB; }
        if (mode === DocumentMode.CMYK) return NewDocumentMode.CMYK;
        if (mode === DocumentMode.GRAYSCALE) return NewDocumentMode.GRAYSCALE;
        if (mode === DocumentMode.LAB) return NewDocumentMode.LAB;
        if (mode === DocumentMode.BITMAP) return NewDocumentMode.BITMAP;
        return NewDocumentMode.RGB;
    }

    function buildPreviewDoc(src, targets) {
        var preview = null;
        try {
            preview = app.documents.add(
                toPx(src.width),
                toPx(src.height),
                72,
                CFG.PREVIEW_NAME,
                newDocMode(src),
                DocumentFill.TRANSPARENT
            );
        } catch (eNew) {
            throw new Error("无法创建预览文档：" + eNew.message +
                "\n\n如果当前文档是位图 / 索引 / 双色调 / 多通道，请先转换颜色模式。");
        }

        try {
            // Photoshop 只允许从“最前面的文档”复制图层。新建预览文档后最前面是预览文档，
            // 直接复制源文档的图层就会报“您只能从最前面的文档复制图层”。
            // 所以先把源文档切回最前，复制完再切回预览文档。
            app.activeDocument = src;

            var ordered = sortByStacking(targets);
            var copies = [];
            for (var i = 0; i < ordered.length; i++) {
                copies.push(ordered[i].layer.duplicate(preview, ElementPlacement.PLACEATBEGINNING));
            }

            app.activeDocument = preview;
            for (var v = 0; v < copies.length; v++) {
                try { copies[v].visible = true; } catch (e0) {}
            }

            if (!preview.layers.length) throw new Error("预览文档中没有可用的图层。");

            var merged = null;
            if (preview.layers.length > 1) merged = preview.mergeVisibleLayers();
            if (!merged) merged = preview.layers[0];
            if (!merged) throw new Error("预览合并失败。");

            try { merged.name = "MLQ 预览合成"; } catch (e1) {}
            preview.activeLayer = merged;
            return { doc: preview, layer: merged };
        } catch (err) {
            try { preview.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
            throw err;
        }
    }

    function createMeshFromPreview(silent) {
        var doc = app.activeDocument;
        var ids = selectedLayerIDs();
        var sel = classifySelection(doc, ids);

        if (!sel.targets.length) {
            fail(CFG.TITLE, "所选图层里没有可液化的普通像素图层。\n\n" +
                (sel.skipped.length ? "已跳过：\n" + sel.skipped.join("\n") : "请在图层面板选择像素图层。"));
            return false;
        }
        if (!modeSupportsLiquify(doc)) return false;

        var beforeFile = pickLastPrefMesh();
        var beforeTime = beforeFile ? beforeFile.modified.getTime() : 0;

        STAGE = "读取图层状态";
        var state = snapshot(doc, ids);
        var preview = null;

        try {
            STAGE = "合成预览文档";
            preview = buildPreviewDoc(doc, sel.targets);
            app.activeDocument = preview.doc;

            // 原生液化窗口：用户在这里变形并点“确定”
            // 个别版本不接受空描述符，退回 undefined 再试一次
            STAGE = "等待液化窗口";
            try {
                executeAction(c4("LqFy"), new ActionDescriptor(), DialogModes.ALL);
            } catch (eOpen) {
                executeAction(c4("LqFy"), undefined, DialogModes.ALL);
            }

            STAGE = "读取新网格";
            var afterFile = pickLastPrefMesh();
            var afterTime = afterFile ? afterFile.modified.getTime() : 0;

            if (!afterFile || afterTime <= beforeTime) {
                // 变形与上次完全相同、或用户点了取消时，Photoshop 可能不重写网格。
                var existing = resolveMesh();
                if (silent) {
                    // 静默模式：有旧网格就当作“取消”，悄悄退出；一个网格都没有才算错误
                    if (!existing) {
                        fail(CFG.TITLE,
                            "没有检测到液化网格，脚本目录里也没有可复用的旧网格。\n" +
                            "请在液化窗口里用“存储网格…”把网格另存为 .msh，\n" +
                            "再到 %APPDATA%\\Multi-Liquify\\settings.txt 里加一行 panel=1，\n" +
                            "用面板里的“选择 .msh…”指定它。");
                    }
                    return false;
                }
                if (existing) {
                    if (!confirm("没有检测到新的网格文件。\n\n" +
                                 "可能是这次变形与上次相同，也可能是在液化窗口点了取消。\n\n" +
                                 "当前已有可用网格：\n" + shortenPath(existing.path, 70) +
                                 "\n\n是否沿用现有网格继续？")) {
                        return false;
                    }
                    return true;
                }
                fail(CFG.TITLE,
                    "没有检测到新的液化网格。\n\n" +
                    "可能原因：\n" +
                    "· 在液化窗口点了“取消”；\n" +
                    "· 当前 Photoshop 版本没有把网格写入首选项目录。\n\n" +
                    "如果确实点了“确定”，请在液化窗口里用“存储网格…”保存一个 .msh 文件，\n" +
                    "然后回到脚本用“选择 .msh…”指定它。");
                return false;
            }

            if (!importMesh(afterFile, meshStorePath())) {
                fail(CFG.TITLE, "找到了网格，但复制到脚本目录失败：\n" + meshStorePath() +
                    "\n\n请检查该目录是否可写，或改用“选择 .msh…”直接指定网格。");
                return false;
            }

            // 生成了新网格，就切回“上次液化网格”模式（自定义 .msh 让位）
            saveSetting("customMesh", "");
            return true;
        } finally {
            STAGE = "关闭预览并还原";
            if (preview && preview.doc) {
                try { preview.doc.close(SaveOptions.DONOTSAVECHANGES); } catch (e3) {}
            }
            try { app.activeDocument = doc; } catch (e4) {}
            try { restoreLayerProps(doc, state); } catch (e5) {}
            try { restoreLayerSelection(state.ids, state.activeID); } catch (e6) {}
        }
    }

    // =====================================================================
    // 6) 批量应用
    // =====================================================================
    function applyMeshToSelection(skipConfirm) {
        var doc = app.activeDocument;
        var ids = selectedLayerIDs();
        var sel = classifySelection(doc, ids);
        var rec = resolveMesh();

        if (!rec) {
            fail(CFG.TITLE,
                "没有找到可用的液化网格。\n\n" +
                "请先执行“1. 合成预览并生成网格”，\n" +
                "或用“选择 .msh…”指定一个已经保存好的网格文件。");
            return;
        }
        if (!sel.targets.length) {
            fail(CFG.TITLE, "所选图层里没有可液化的普通像素图层。\n\n" +
                (sel.skipped.length ? "已跳过：\n" + sel.skipped.join("\n") : "请在图层面板选择像素图层。"));
            return;
        }
        if (!modeSupportsLiquify(doc)) return;

        // 静默模式：不再弹“继续吗”，直接开干；只有出错才会提示

        STAGE = "读取图层状态";
        var state = null;
        try { state = snapshot(doc, ids); } catch (eSnap) { state = null; }

        STAGE = "保存像素选区";
        var savedSelection = null;
        try { savedSelection = savePixelSelection(doc); } catch (eSel) { savedSelection = null; }

        var previousDialogs = app.displayDialogs;
        var preferred = readSettings().strategy;

        var done = 0;
        var failures = [];
        var maskTargeted = [];
        var usedLabel = "";
        var grouped = false;

        // 把逐层液化包成一个函数，交给 suspendHistory 执行：
        // 历史记录里只会留下一个名为 CFG.HISTORY_MARK 的状态，
        // 配套的 Multi-Liquify-Undo.jsx 靠这个名字精确回退，不会碰到项目里其它液化。
        var batchRan = false;
        var insideSuspend = false;
        function runBatch() {
            if (batchRan) return;
            batchRan = true;
            for (var i = 0; i < sel.targets.length; i++) {
                var layer = sel.targets[i];
                try {
                    selectLayerByID(layer.id, false);
                    if (!ensurePixelTarget()) {
                        maskTargeted.push(layer.name);
                        continue;
                    }
                    var result = applyMeshToActiveLayer(rec, preferred, !insideSuspend);
                    if (result.ok) {
                        done++;
                        if (result.id !== preferred) {
                            preferred = result.id;
                            usedLabel = result.label;
                        }
                    } else {
                        failures.push(layer.name + "\n    " + result.notes.join("\n    "));
                    }
                } catch (e) {
                    failures.push(layer.name + "\n    " + e.message);
                }
            }
        }

        app.displayDialogs = DialogModes.NO;
        try {
            // 还不知道哪种调用方式可用时，先单独试跑一层确认（随后会撤销这次试探）。
            // 之后整批在 suspendHistory 里执行，就只能靠“不抛异常”判断了。
            STAGE = "试跑并挑选调用方式";
            if (historyLength() !== -1 && !strategyKnown(rec, preferred)) {
                var probe = probeStrategy(rec, sel.targets[0]);
                if (probe.found) {
                    preferred = probe.id;
                    saveSetting("strategy", preferred);
                } else {
                    // 试跑也判断不出来（例如该版本不写历史记录）：退回“不抛异常即成功”
                    preferred = "";
                }
            }

            STAGE = "逐层液化";
            try {
                $.global.__MLQ_BATCH__ = runBatch;
                insideSuspend = true;
                doc.suspendHistory(CFG.HISTORY_MARK, "$.global.__MLQ_BATCH__()");
                grouped = batchRan;
            } catch (eGroup) {
                // suspendHistory 不可用时退回逐层执行（撤回脚本会按步数兜底）
                if (!batchRan) {
                    insideSuspend = false;
                    try { runBatch(); } catch (eRun) {}
                }
            } finally {
                insideSuspend = false;
                try { delete $.global.__MLQ_BATCH__; } catch (eDel) {}
            }
        } finally {
            STAGE = "还原状态";
            try { app.displayDialogs = previousDialogs; } catch (eD) {}
            if (savedSelection) {
                try { restorePixelSelection(doc, savedSelection); } catch (eP) {}
            }
            if (state) {
                try { restoreLayerProps(doc, state); } catch (eL) {}
            }
            try { restoreLayerSelection(state ? state.ids : ids, state ? state.activeID : null); } catch (eR) {}
        }

        if (preferred && preferred !== "plain") saveSetting("strategy", preferred);

        // 记录本次批量在历史记录里占了几步，撤回脚本在没有命名状态时用它兜底
        if (done > 0) saveSetting("lastBatchSteps", grouped ? 1 : done);
        else saveSetting("lastBatchSteps", "");

        reportApplyResult(done, sel.targets.length, failures, maskTargeted, sel.skipped, usedLabel);
    }

    function reportApplyResult(done, total, failures, maskTargeted, skipped, usedLabel) {
        // 只有“确实出问题”才弹窗：全部成功、只是跳过了非像素图层时保持静默
        var compat = !!(usedLabel && usedLabel.indexOf("兼容") >= 0);
        var problem = failures.length > 0 || maskTargeted.length > 0 || done < total || compat;
        if (!problem) return;

        var lines = [];
        lines.push("成功：" + done + " / " + total);
        if (usedLabel) lines.push("实际生效的调用方式：" + usedLabel);
        if (usedLabel && usedLabel.indexOf("兼容") >= 0) {
            lines.push("");
            lines.push("注意：本次用的是兼容模式（没有把网格路径交给 Photoshop）。");
            lines.push("如果图层看起来没有变化，请先在液化窗口用“存储网格…”保存 .msh，");
            lines.push("再点“选择 .msh…”指定该文件后重试。");
        }

        if (maskTargeted.length) {
            lines.push("");
            lines.push("编辑目标是蒙版、已跳过的图层：");
            for (var i = 0; i < maskTargeted.length; i++) lines.push("  · " + maskTargeted[i]);
            lines.push("（请在图层面板点击图层缩略图，把编辑目标切回像素后重试）");
        }
        if (skipped.length) {
            lines.push("");
            lines.push("非像素图层、已跳过：");
            for (var j = 0; j < skipped.length; j++) lines.push("  · " + skipped[j]);
        }
        if (failures.length) {
            lines.push("");
            lines.push("失败：");
            for (var k = 0; k < failures.length; k++) lines.push("  · " + failures[k]);
        }
        report(CFG.TITLE + " · 结果", lines.join("\n"));
    }

    // =====================================================================
    // 7) 网格选择 / 诊断 / 说明
    // =====================================================================
    function pickCustomMesh() {
        var file = File.openDialog("选择液化网格文件（.msh / .psp）", "*.msh;*.psp");
        if (!file) {
            // 取消时：如果之前指定过自定义网格，问一下要不要切回“上次液化网格”
            if (readSettings().customMesh) {
                if (confirm("已取消选择。\n\n是否切回使用 Photoshop 的“上次液化网格”？")) {
                    saveSetting("customMesh", "");
                }
            }
            return false;
        }
        if (looksLikeMesh(file) === false) {
            if (!confirm("这个文件的头部看起来不像液化网格：\n" + file.fsName + "\n\n仍然使用吗？")) {
                return false;
            }
        }
        saveSetting("customMesh", file.fsName);
        return true;
    }

    function showDiagnostics() {
        var lines = [];
        lines.push("Photoshop 版本：" + app.version);
        try { lines.push("首选项目录：" + app.preferencesFolder.fsName); } catch (e0) {}
        lines.push("脚本目录：" + storeFolder().fsName);
        try {
            var d0 = app.activeDocument;
            lines.push("文档颜色模式：" + d0.mode + " → 预览将使用 NewDocumentMode " + newDocMode(d0));
        } catch (eM) {}
        lines.push("");

        lines.push("【Action Manager 关键 4CC】");
        var keys = ["LqFy", "LqMD", "LqMe", "Md  ", "Opct", "Vsbl"];
        for (var i = 0; i < keys.length; i++) {
            try { lines.push("  " + keys[i] + " → " + c4(keys[i])); }
            catch (e1) { lines.push("  " + keys[i] + " → 不可用（" + e1.message + "）"); }
        }
        lines.push("");

        lines.push("【首选项目录中的网格候选】");
        var candidates = scanPrefsMeshes();
        if (!candidates.length) {
            lines.push("  （没有找到，可能还没在 Photoshop 里用过液化）");
        } else {
            for (var j = 0; j < candidates.length; j++) {
                var c = candidates[j];
                lines.push("  · " + c.name + "  " + fmtSize(c.size) + "  " + fmtTime(c.modified) +
                           "  文件头：" + (c.signature ? "网格" : "无法确认") + "  评分：" + c.score);
            }
        }
        lines.push("");

        lines.push("【脚本网格缓存】");
        var storePath = meshStorePath();
        var store = new File(storePath);
        lines.push("  " + storePath);
        lines.push("  存在：" + store.exists + (store.exists ? "  大小：" + fmtSize(store.length) : ""));
        var rec = resolveMesh();
        lines.push("  当前使用：" + (rec ? meshLabel(rec) : "未找到") + (rec ? "\n  " + rec.path : ""));
        lines.push("  上次生效的调用方式：" + (readSettings().strategy || "（尚未记录）"));
        lines.push("  启动模式：" + (readSettings().panel === "1" ? "面板" : "静默"));
        lines.push("  上次批量记录步数：" + (readSettings().lastBatchSteps || "无"));
        lines.push("");

        lines.push("【所选图层】");
        var doc = app.activeDocument;
        var ids = selectedLayerIDs();
        if (!ids.length) lines.push("  （没有选中图层）");
        for (var k = 0; k < ids.length; k++) {
            var layer = findLayerByID(doc, ids[k]);
            var info = layerInfo(layer, ids[k]);
            var ok = (info.typename === "ArtLayer" && info.kind === LayerKind.NORMAL && !info.locked);
            lines.push("  · " + info.name + "  [" + info.kindName + "]" +
                       "  蒙版：" + (info.hasMask ? "有" : "无") +
                       "  可见：" + (info.visible ? "是" : "否") +
                       "  不透明度：" + info.opacity +
                       "  → " + (ok ? "可液化" : "跳过"));
        }
        lines.push("");
        lines.push("提示：如果批量应用失败，把上面【Action Manager 关键 4CC】和【结果】里的");
        lines.push("调用方式一起发出来，可以快速定位是哪一环不被当前版本接受。");

        report(CFG.TITLE + " · 诊断", lines.join("\n"));
    }

    function showHelp() {
        var text = [
            "Multi-Liquify 2.0 使用说明",
            "",
            "一、默认（静默）流程",
            "  1. 在图层面板选中要处理的像素图层（可多选）。",
            "  2. 运行脚本（或按绑定的快捷键）。",
            "     脚本会把所选图层复制到临时文档、合并成一层，并打开原生液化窗口。",
            "     原始文档在这一步不会被修改。",
            "  3. 在液化窗口里变形，点“确定”。网格会存到：",
            "     " + meshStorePath(),
            "     然后脚本自动把同一份网格逐个套用到刚才所选的图层，不再有确认框。",
            "  4. 只有出错时才弹提示：有图层失败、编辑目标是蒙版、或走了兼容模式。",
            "",
            "二、面板模式（可选）",
            "  需要“选择 .msh… / 诊断 / 说明”时，在下面这个文件里加一行 panel=1：",
            "  " + storeFolder().fsName + "/settings.txt",
            "  之后运行会先打开面板；把这一行删掉就回到静默流程。",
            "",
            "三、快捷键",
            "  脚本本身不能注册全局快捷键，请用 Photoshop 的键盘快捷键功能：",
            "  1. 把 Multi-Liquify.jsx / Multi-Liquify-Undo.jsx 放进 Presets/Scripts；",
            "  2. 编辑 → 键盘快捷键 → 应用程序菜单 → 文件 → 脚本 → 对应脚本名；",
            "  3. 各指定一个 F2–F12 功能键。",
            "",
            "四、撤回",
            "  配套脚本 Multi-Liquify-Undo.jsx 只撤回“上一次脚本批量液化”。",
            "  整批液化在历史记录里被合并成一个名为“" + CFG.HISTORY_MARK + "”的状态，",
            "  撤回脚本直接回到它之前的状态，不会碰项目里其它液化或其它编辑。",
            "",
            "五、网格来源",
            "  · 默认使用 Photoshop 首选项目录里的“上次液化网格”",
            "    （中文版是 液化上次网格.psp，英文版是 Liquify Last Mesh.psp；",
            "     其他语言版本按文件名关键词 + 文件头特征自动识别）。",
            "  · 面板里点“选择 .msh…”可以改用你在液化窗口“存储网格…”保存的文件；",
            "    再点一次并取消选择即可回到“上次液化网格”模式。",
            "",
            "六、能处理的图层",
            "  · 只处理普通像素图层（含背景图层）。",
            "  · 智能对象、文字、形状、调整图层、填充图层、3D、视频、图层组会自动跳过。",
            "  · 锁定图层、当前编辑目标是蒙版的图层会跳过，并在结果里列出原因。",
            "",
            "七、还原与历史",
            "  · 图层顺序：完全不改动。",
            "  · 可见性 / 混合模式 / 不透明度 / 蒙版：保持原样（脚本只改像素）。",
            "  · 图层多选状态与活动图层、像素选区：处理结束后恢复。",
            "  · 整批液化只占一条历史记录，Ctrl+Z 一次撤销整批。",
            "",
            "八、注意事项",
            "  · 网格与画布像素尺寸相关，所以要在同一个文档里做预览和应用。",
            "  · 如果预览后没有检测到新网格：可能是点了取消，或该版本没写出网格文件；",
            "    这时请在液化窗口里用“存储网格…”保存 .msh，再用面板指定。",
            "  · 如果文档里还有像素选区，批量应用只会在选区内生效，",
            "    而预览是按整张画布合成的 —— 两者范围不同时，以应用结果为准。",
            "  · 遇到问题请打开面板点“诊断”，里面会列出网格候选、4CC 键和每个图层能否处理。"
        ].join("\n");
        report(CFG.TITLE + " · 说明", text);
    }

    // =====================================================================
    // 8) 主面板
    // =====================================================================
    function buildMainDialog() {
        var dlg = new Window("dialog", CFG.TITLE);
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.spacing = 10;
        dlg.margins = 16;

        var meshPanel = dlg.add("panel", undefined, "当前液化网格");
        meshPanel.orientation = "column";
        meshPanel.alignChildren = ["fill", "top"];
        meshPanel.margins = 12;
        meshPanel.spacing = 3;
        var meshLine1 = meshPanel.add("statictext", undefined, "");
        var meshLine2 = meshPanel.add("statictext", undefined, "");
        var meshLine3 = meshPanel.add("statictext", undefined, "");

        var layerPanel = dlg.add("panel", undefined, "所选图层");
        layerPanel.orientation = "column";
        layerPanel.alignChildren = ["fill", "top"];
        layerPanel.margins = 12;
        layerPanel.spacing = 3;
        var layerLine = layerPanel.add("statictext", undefined, "");

        var bCreate = dlg.add("button", undefined, "1. 液化并套用（预览 → 液化 → 套用）");
        var bApply = dlg.add("button", undefined, "2. 应用到所选图层");

        var row = dlg.add("group");
        row.alignment = "left";
        var bPick = row.add("button", undefined, "选择 .msh…");
        var bDiag = row.add("button", undefined, "诊断");
        var bHelp = row.add("button", undefined, "说明");

        var bClose = dlg.add("button", undefined, "关闭", { name: "cancel" });

        var doc = app.activeDocument;
        var ids = selectedLayerIDs();
        var sel = classifySelection(doc, ids);
        var rec = resolveMesh();

        meshLine1.text = "来源：" + (rec ? meshLabel(rec) : "未找到");
        if (rec) {
            meshLine1.text += "   " + fmtSize(rec.size) + "   " + fmtTime(rec.modified);
            meshLine2.text = "缓存：" + shortenPath(rec.path, 68);
            meshLine3.text = rec.source === "custom"
                ? "（自定义网格；点“选择 .msh…”并取消可切回上次网格）"
                : "（Photoshop 上次液化留下的网格）";
        } else {
            meshLine2.text = "还没有网格，请先执行第 1 步";
            meshLine3.text = "首选项目录：" + shortenPath(app.preferencesFolder.fsName, 60);
        }

        layerLine.text = "可液化像素图层：" + sel.targets.length + " 个    将跳过：" + sel.skipped.length + " 个";

        bApply.enabled = !!(rec && sel.targets.length);

        dlg.action = null;
        bCreate.onClick = function () { dlg.action = "create"; dlg.close(1); };
        bApply.onClick = function () { dlg.action = "apply"; dlg.close(1); };
        bPick.onClick = function () { dlg.action = "pick"; dlg.close(1); };
        bDiag.onClick = function () { dlg.action = "diag"; dlg.close(1); };
        bHelp.onClick = function () { dlg.action = "help"; dlg.close(1); };
        bClose.onClick = function () { dlg.action = null; dlg.close(0); };

        return dlg;
    }

    function showMenu() {
        while (true) {
            var dlg = buildMainDialog();
            dlg.show();
            var action = dlg.action;
            if (!action) return;

            if (action === "create") {
                guarded(function () {
                    // 面板里点“1”同样是静默流程：液化点确定后直接套用，不再二次确认
                    if (!createMeshFromPreview(false)) return;
                    applyMeshToSelection(true);
                });
            } else if (action === "apply") {
                guarded(function () { applyMeshToSelection(false); });
            } else if (action === "pick") {
                guarded(function () { pickCustomMesh(); });
            } else if (action === "diag") {
                guarded(function () { showDiagnostics(); });
            } else if (action === "help") {
                guarded(function () { showHelp(); });
            }
        }
    }

    // =====================================================================
    // 9) 静默一键流程（默认）：合成预览 → 液化 → 确定后自动套用
    // =====================================================================
    function runSilentFlow() {
        var doc = app.activeDocument;
        var ids = selectedLayerIDs();
        var sel = classifySelection(doc, ids);

        if (!sel.targets.length) {
            fail(CFG.TITLE, "所选图层里没有可液化的普通像素图层。\n\n" +
                (sel.skipped.length ? "已跳过：\n" + sel.skipped.join("\n") : "请在图层面板选择像素图层。"));
            return;
        }

        STAGE = "静默流程：合成预览";
        if (!createMeshFromPreview(true)) return;   // 取消/无网格：静默退出或提示

        STAGE = "静默流程：套用网格";
        applyMeshToSelection(true);                 // 不再二次确认
    }

    // =====================================================================
    // 入口
    // =====================================================================
    if (!app.documents.length) {
        fail(CFG.TITLE, "请先打开一个文档，再运行本脚本。");
        return;
    }
    try { app.bringToFront(); } catch (e0) {}

    // 默认全静默：运行后直接进液化窗口，点确定即自动套用到所选图层，全程不弹确认框。
    // 需要面板（选择 .msh / 诊断 / 说明）时，在 settings.txt 里加一行 panel=1。
    if (readSettings().panel === "1") {
        guarded(function () { showMenu(); });
    } else {
        guarded(function () { runSilentFlow(); });
    }

})();
