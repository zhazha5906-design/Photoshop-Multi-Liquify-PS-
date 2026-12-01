#target photoshop
/*
 * Multi-Liquify-Undo.jsx  |  v1.0  |  2026-11
 * ---------------------------------------------------------------------------
 * 只撤回“上一次由 Multi-Liquify 脚本执行的批量液化”。
 *
 * 特点：
 *   · 不会一路撤到底，也不会影响项目里其它液化、其它编辑；
 *   · 成功时完全静默，只有撤不了时才会弹提示；
 *   · 独立脚本，不依赖主脚本，直接绑快捷键即可。
 *
 * 原理：
 *   主脚本把整批液化用 doc.suspendHistory() 合并成一个历史状态，
 *   名字固定为 “Multi-Liquify 液化”。本脚本从历史记录里找最近的那一条，
 *   把活动历史状态切回它之前一步 —— 也就是整批回退。
 *   如果找不到（比如历史记录已被截断），退回按 settings.txt 里记录的
 *   lastBatchSteps 步数回退。
 * ---------------------------------------------------------------------------
 */

(function () {

    var MARK = "Multi-Liquify 液化";
    var STORE_DIR = "Multi-Liquify";
    var CONFIG_NAME = "settings.txt";
    var TITLE = "Multi-Liquify 撤回";

    // 滚动式提示框，避免长文本被 alert 截断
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
        field.preferredSize = [520, 240];
        var row = w.add("group");
        row.alignment = "right";
        row.add("button", undefined, "确定", { name: "ok" });
        w.show();
    }

    // 读取主脚本记录的“上次批量占了几步”（分组失败时的兜底）
    function readLastSteps() {
        try {
            var path = new Folder(Folder.userData.fsName + "/" + STORE_DIR).fsName +
                       "/" + CONFIG_NAME;
            var f = new File(path);
            if (!f.exists) return 0;
            f.encoding = "UTF-8";
            if (!f.open("r")) return 0;
            var text = f.read();
            f.close();

            var lines = String(text).split(/[\r\n]+/);
            for (var i = 0; i < lines.length; i++) {
                var eq = lines[i].indexOf("=");
                if (eq <= 0) continue;
                var key = lines[i].substring(0, eq).replace(/^\s+|\s+$/g, "");
                if (key !== "lastBatchSteps") continue;
                var value = parseInt(lines[i].substring(eq + 1), 10);
                return isNaN(value) ? 0 : value;
            }
        } catch (e) {}
        return 0;
    }

    if (!app.documents.length) {
        report(TITLE, "请先打开文档。");
        return;
    }
    try { app.bringToFront(); } catch (e0) {}

    var doc = app.activeDocument;
    var states = null;
    try { states = doc.historyStates; } catch (e1) {}

    if (!states || states.length < 2) {
        report(TITLE, "当前文档没有可撤回的历史记录。");
        return;
    }

    // 1) 优先：找最近一条“Multi-Liquify 液化”状态，切回它之前一步
    var markerIndex = -1;
    for (var i = states.length - 1; i >= 1; i--) {
        var name = "";
        try { name = states[i].name; } catch (e2) {}
        if (name === MARK) {
            markerIndex = i;
            break;
        }
    }

    if (markerIndex >= 1) {
        try {
            doc.activeHistoryState = states[markerIndex - 1];
            return;                       // 成功：静默退出
        } catch (e3) {}
    }

    // 2) 兜底：按主脚本记录的步数回退
    var steps = readLastSteps();
    if (steps > 0 && (states.length - 1 - steps) >= 0) {
        try {
            doc.activeHistoryState = states[states.length - 1 - steps];
            return;                       // 成功：静默退出
        } catch (e4) {}
    }

    report(TITLE,
        "没有找到可以撤回的批量液化记录。\n\n" +
        "· 只能撤回本次会话中由 Multi-Liquify 执行的那一批液化；\n" +
        "· 如果已经手动撤销过、或文档重新打开过，历史记录里就没有了；\n" +
        "· 请在执行批量液化的那个文档里按这个快捷键。");
})();
