#!/usr/bin/env node
/*
 * Multi-Liquify 回归测试（不需要 Photoshop）
 *
 * 用一个模拟的 Photoshop DOM / Action Manager 环境，把 scripts/ 下的两个脚本
 * 真实跑一遍，覆盖：静默流程、面板流程、suspendHistory 冻结历史、跨文档复制
 * 限制、7 种网格调用方式的回退、蒙版跳过、像素选区、撤回脚本。
 *
 * 用法：
 *   node tests/run-tests.js
 *
 * 每个场景在独立子进程里跑，避免 ExtendScript 式的全局状态互相污染。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MAIN_SCRIPT = path.join(ROOT, 'scripts', 'Multi-Liquify.jsx');
const UNDO_SCRIPT = path.join(ROOT, 'scripts', 'Multi-Liquify-Undo.jsx');

// ---------------------------------------------------------------------------
// 子进程模式：跑一个场景，把结果打成 JSON 给父进程
// ---------------------------------------------------------------------------
if (process.argv[2] === '--child') {
    const outFile = process.argv[4];
    let result;
    try {
        result = runScenario(process.argv[3]);
    } catch (e) {
        result = { name: process.argv[3], checks: [{ label: '子进程异常', ok: false, extra: e.message }] };
    }
    fs.writeFileSync(outFile, JSON.stringify(result), 'utf8');
    process.exit(0);
}

// ---------------------------------------------------------------------------
// 模拟层
// ---------------------------------------------------------------------------
function createEnvironment(options) {
    options = options || {};

    const state = {
        docs: [],
        activeDoc: null,
        reports: [],
        confirms: [],
        clicks: null,
        confirmResult: true,
        failFirstStrategy: false,
        attempts: 0,
        liquifyCalls: 0,
        writeMeshOnDialog: !!options.writeMeshOnDialog,
        cannotSwitchMask: !!options.cannotSwitchMask,
        channelAdds: 0,
        mainFields: null
    };

    // ---- ExtendScript 全局 ----
    const tidMap = new Map();
    function tid(s) {
        if (!tidMap.has(s)) tidMap.set(s, 1000 + tidMap.size);
        return tidMap.get(s);
    }

    global.$ = { global: globalThis };
    global.charIDToTypeID = tid;
    global.stringIDToTypeID = tid;

    global.DialogModes = { NO: 0, ALL: 1, ERROR: 2 };
    global.SaveOptions = { DONOTSAVECHANGES: 2, SAVECHANGES: 1, PROMPTTOSAVECHANGES: 0 };
    global.ElementPlacement = { PLACEATBEGINNING: 1, PLACEATEND: 2, PLACEBEFORE: 3, PLACEAFTER: 4, INSIDE: 5 };
    global.DocumentFill = { WHITE: 1, TRANSPARENT: 2, BACKGROUNDCOLOR: 3, FOREGROUNDCOLOR: 4 };
    global.SelectionType = { REPLACE: 1, EXTEND: 2, DIMINISH: 3, INTERSECT: 4 };
    global.NewDocumentMode = { BITMAP: 1, CMYK: 2, GRAYSCALE: 3, LAB: 4, RGB: 5 };
    global.DocumentMode = { BITMAP: 2, CMYK: 3, DUOTONE: 4, GRAYSCALE: 5, INDEXED: 6, LAB: 7, MULTICHANNEL: 8, RGB: 9 };
    global.BitsPerChannelType = { ONE: 1, EIGHT: 8, SIXTEEN: 16, THIRTYTWO: 32 };
    global.LayerKind = {
        NORMAL: 1, TEXT: 2, SOLIDFILL: 3, GRADIENTFILL: 4, PATTERNFILL: 5,
        LEVELS: 6, CURVES: 7, LAYER3D: 11, VIDEO: 12, SMARTOBJECT: 17
    };

    class UnitValue {
        constructor(v, unit) { this.value = v; this.type = unit || 'px'; }
        as() { return this.value; }
    }
    global.UnitValue = UnitValue;

    // ---- Action Manager ----
    class ActionReference {
        constructor() { this.className = null; this._prop = null; this.identifier = null; this.enumValue = null; }
        putProperty(cls, prop) { this.className = cls; this._prop = prop; }
        putIdentifier(cls, id) { this.className = cls; this.identifier = id; }
        putEnumerated(cls, type, value) { this.className = cls; this.enumValue = value; }
        get mode() {
            if (this.identifier !== null) return 'identifier';
            if (this._prop !== null) return 'property';
            return 'enumerated';
        }
        getDesiredClass() { return this.className; }
        getIdentifier() { return this.identifier; }
        getEnumeratedValue() { return this.enumValue; }
    }
    global.ActionReference = ActionReference;

    class ActionList {
        constructor() { this.refs = []; }
        get count() { return this.refs.length; }
        getReference(i) { return this.refs[i]; }
        putReference(r) { this.refs.push(r); }
    }
    global.ActionList = ActionList;

    class ActionDescriptor {
        constructor() { this.map = {}; this._refs = {}; }
        putString(k, v) { this.map[k] = v; }
        putInteger(k, v) { this.map[k] = v; }
        putDouble(k, v) { this.map[k] = v; }
        putBoolean(k, v) { this.map[k] = v; }
        putData(k, v) { this.map[k] = v; }
        putPath(k, v) { this.map[k] = v; }
        putEnumerated(k, t, v) { this.map[k] = v; }
        putReference(k, r) { this._refs[k] = r; }
        putList(k, l) { this.map[k] = l; }
        hasKey(k) { return Object.prototype.hasOwnProperty.call(this.map, k); }
    }
    global.ActionDescriptor = ActionDescriptor;

    class Desc {
        constructor(map) { this.map = map || {}; }
        hasKey(k) { return Object.prototype.hasOwnProperty.call(this.map, k); }
        getInteger(k) { return this.map[k]; }
        getBoolean(k) { return this.map[k]; }
        getEnumerationValue(k) { return this.map[k]; }
        getString(k) { return this.map[k]; }
        getList(k) { return this.map[k]; }
        getDouble(k) { return this.map[k]; }
    }

    function listOf(refs) {
        const l = new ActionList();
        refs.forEach(r => l.putReference(r));
        return l;
    }

    global.executeActionGet = function (ref) {
        const doc = state.activeDoc;
        if (ref.mode === 'property') {
            if (ref._prop === tid('targetLayersIDs')) {
                const refs = doc.selectedIDs.map(id => {
                    const r = new ActionReference();
                    r.putIdentifier(tid('Lyr '), id);
                    return r;
                });
                return new Desc({ [tid('targetLayersIDs')]: listOf(refs) });
            }
            if (ref._prop === tid('layerID')) return new Desc({ [tid('layerID')]: doc._activeID });
            if (ref._prop === tid('targetChannels')) {
                const r = new ActionReference();
                if (doc.maskTargeted) r.putEnumerated(tid('Chnl'), tid('Chnl'), tid('Msk '));
                else r.putEnumerated(tid('Chnl'), tid('Chnl'), tid('RGB '));
                return new Desc({ [tid('targetChannels')]: listOf([r]) });
            }
            if (ref._prop === tid('selection')) {
                return new Desc(doc._hasSelection ? { [tid('selection')]: {} } : {});
            }
        }
        if (ref.mode === 'identifier') {
            const layer = findLayer(doc, ref.identifier);
            if (!layer) throw new Error('模拟：找不到图层 ' + ref.identifier);
            const map = {};
            map[tid('Vsbl')] = layer.visible;
            map[tid('Opct')] = layer.opacity;
            map[tid('Md  ')] = 1;
            if (layer.hasUserMask) map[tid('hasUserMask')] = true;
            if (layer.hasVectorMask) map[tid('hasVectorMask')] = true;
            return new Desc(map);
        }
        throw new Error('模拟：未处理的 executeActionGet');
    };

    global.executeAction = function (event, desc, mode) {
        if (event === tid('LqFy')) {
            state.attempts++;
            state.liquifyCalls++;
            if (state.failFirstStrategy && state.attempts === 1) {
                throw new Error('模拟：当前版本不接受这个参数');
            }
            const doc = state.activeDoc;
            doc.pushHistory('液化');
            if (mode === global.DialogModes.ALL && state.writeMeshOnDialog) {
                touchMesh(options.prefsDir);
            }
            return;
        }
        if (event === tid('slct')) {
            const ref = desc._refs[tid('null')];
            if (!ref) return;
            if (ref.identifier !== null) {
                state.activeDoc._activeID = ref.identifier;
                return;
            }
            if (ref.mode === 'enumerated' && ref.className === tid('Chnl')) {
                if (state.cannotSwitchMask) throw new Error('模拟：无法切换通道');
                state.activeDoc.maskTargeted = false;
            }
        }
    };

    // ---- 文件系统 ----
    class File {
        constructor(p) { this.path = p; this.encoding = 'UTF-8'; this._buf = null; this._out = undefined; this._pos = 0; }
        get fsName() { return this.path; }
        get name() { return path.basename(this.path); }
        get displayName() { return path.basename(this.path); }
        get exists() { return fs.existsSync(this.path); }
        get length() { try { return fs.statSync(this.path).size; } catch (e) { return 0; } }
        get modified() { try { return fs.statSync(this.path).mtime; } catch (e) { return null; } }
        open(mode) {
            if (mode === 'r') {
                if (!fs.existsSync(this.path)) return false;
                this._buf = fs.readFileSync(this.path);
                this._pos = 0;
                return true;
            }
            if (mode === 'w') { this._out = ''; return true; }
            return false;
        }
        read(n) {
            if (!this._buf) return null;
            const end = n ? Math.min(this._buf.length, this._pos + n) : this._buf.length;
            const out = this._buf.slice(this._pos, end).toString('latin1');
            this._pos = end;
            return out;
        }
        writeln(s) { this._out += String(s) + '\n'; }
        close() {
            if (this._out !== undefined) {
                fs.writeFileSync(this.path, this._out, 'utf8');
                this._out = undefined;
            }
            this._buf = null;
        }
        copy(dest) {
            try { fs.copyFileSync(this.path, dest); return true; } catch (e) { return false; }
        }
        remove() { try { fs.unlinkSync(this.path); } catch (e) {} }
    }
    File.openDialog = function () { return null; };
    global.File = File;

    class Folder {
        constructor(p) { this.path = p; }
        get fsName() { return this.path; }
        get exists() { return fs.existsSync(this.path); }
        create() {
            try { fs.mkdirSync(this.path, { recursive: true }); return true; } catch (e) { return false; }
        }
        getFiles(mask) {
            if (!fs.existsSync(this.path)) return [];
            const suffix = String(mask || '*').replace(/^\*/, '');
            return fs.readdirSync(this.path)
                .filter(n => (suffix ? n.toLowerCase().endsWith(suffix.toLowerCase()) : true))
                .map(n => new File(path.join(this.path, n)));
        }
    }
    global.Folder = Folder;

    // ---- app / Document / Layer ----
    const app = {
        version: '27.2',
        displayDialogs: 1,
        bringToFront() {},
        get activeDocument() { return state.activeDoc; },
        set activeDocument(d) { state.activeDoc = d; },
        documents: {
            get length() { return state.docs.length; },
            add(w, h, res, name, mode) {
                const valid = Object.keys(global.NewDocumentMode).map(k => global.NewDocumentMode[k]);
                if (valid.indexOf(mode) < 0) {
                    throw new Error('非法参数 - 参数 5 - 枚举值类型错误（模拟 Photoshop 校验）');
                }
                const d = new Doc(name || 'untitled', w, h, mode);
                state.docs.push(d);
                state.activeDoc = d;
                return d;
            }
        }
    };
    global.app = app;

    class Channels {
        constructor() { this.list = []; }
        add() {
            state.channelAdds++;
            const ch = {
                name: '',
                remove: () => {
                    const i = this.list.indexOf(ch);
                    if (i >= 0) this.list.splice(i, 1);
                }
            };
            this.list.push(ch);
            return ch;
        }
        get length() { return this.list.length; }
    }

    class Selection {
        constructor(doc) { this.doc = doc; }
        get bounds() {
            if (!this.doc._hasSelection) throw new Error('没有这种元素');
            return [0, 0, 10, 10];
        }
        store(ch) { this.doc._stored = ch; }
        load(ch) { this.doc._loaded = ch; }
        deselect() { this.doc._hasSelection = false; }
    }

    class Doc {
        constructor(name, w, h, mode) {
            this.name = name;
            this.typename = 'Document';
            this.width = w;
            this.height = h;
            this.mode = mode || global.DocumentMode.RGB;
            this.bitsPerChannel = 8;
            this.layers = [];
            this._hist = [{ name: '打开' }];
            this._activeIndex = 0;
            this._suspendDepth = 0;
            this._frozen = null;
            this._activeID = null;
            this.selectedIDs = [];
            this.maskTargeted = false;
            this._hasSelection = false;
            this.selection = new Selection(this);
            this.channels = new Channels(this);
            this.closed = false;
        }
        // suspendHistory 期间返回冻结快照：Photoshop 不会即时写入历史状态
        get historyStates() { return this._suspendDepth > 0 ? this._frozen : this._hist; }
        get activeHistoryState() { return this._hist[this._activeIndex]; }
        set activeHistoryState(v) {
            const i = this._hist.indexOf(v);
            if (i >= 0) this._activeIndex = i;
        }
        pushHistory(name) {
            this._hist = this._hist.slice(0, this._activeIndex + 1);
            this._hist.push({ name: name });
            this._activeIndex = this._hist.length - 1;
        }
        get activeLayer() {
            if (this._activeID === null) return this.layers[0] || null;
            return findLayer(this, this._activeID);
        }
        set activeLayer(l) { this._activeID = l ? l.id : null; }
        mergeVisibleLayers() {
            const merged = new Layer(this, { name: 'merged' });
            this.layers = [merged];
            this._activeID = merged.id;
            return merged;
        }
        // 关键：suspendHistory 期间历史记录被冻结，整批结束后只留一条
        suspendHistory(name, script) {
            this._suspendDepth++;
            if (this._suspendDepth === 1) this._frozen = this._hist.slice();
            const base = this._activeIndex + 1;
            try {
                global.eval(script);
            } finally {
                this._suspendDepth--;
                if (this._suspendDepth === 0) {
                    this._hist = this._hist.slice(0, base);
                    this._hist.push({ name: name });
                    this._activeIndex = this._hist.length - 1;
                    this._frozen = null;
                }
            }
        }
        close() {
            this.closed = true;
            const i = state.docs.indexOf(this);
            if (i >= 0) state.docs.splice(i, 1);
            if (state.activeDoc === this) {
                state.activeDoc = state.docs.length ? state.docs[state.docs.length - 1] : null;
            }
        }
    }

    class Layer {
        constructor(doc, opts) {
            opts = opts || {};
            Layer._next = (Layer._next || 100) + 1;
            this.id = Layer._next;
            this.parent = doc;
            this.name = opts.name || ('图层' + this.id);
            this.typename = opts.typename || 'ArtLayer';
            this.kind = opts.kind === undefined ? global.LayerKind.NORMAL : opts.kind;
            this.visible = opts.visible === undefined ? true : opts.visible;
            this.opacity = opts.opacity === undefined ? 100 : opts.opacity;
            this.blendMode = 1;
            this.isBackgroundLayer = !!opts.background;
            this.allLocked = !!opts.locked;
            this.pixelsLocked = false;
            this.hasUserMask = !!opts.mask;
            this.hasVectorMask = false;
            if (this.typename === 'LayerSet') this.layers = [];
        }
        ownerDoc() {
            let x = this;
            while (x && x.typename !== 'Document') x = x.parent;
            return x;
        }
        // 关键：跨文档复制时，源文档必须是最前面的文档
        duplicate(destDoc, placement) {
            if (state.activeDoc !== this.ownerDoc()) {
                throw new Error('您只能从最前面的文档复制图层。');
            }
            const copy = new Layer(destDoc, {
                name: this.name,
                typename: this.typename,
                kind: this.kind,
                visible: this.visible,
                opacity: this.opacity
            });
            if (placement === global.ElementPlacement.PLACEATBEGINNING) destDoc.layers.unshift(copy);
            else destDoc.layers.push(copy);
            return copy;
        }
        remove() {
            const i = this.parent.layers.indexOf(this);
            if (i >= 0) this.parent.layers.splice(i, 1);
        }
    }

    function findLayer(container, id) {
        if (!container || !container.layers) return null;
        for (const l of container.layers) {
            if (l.id === id) return l;
            if (l.typename === 'LayerSet') {
                const r = findLayer(l, id);
                if (r) return r;
            }
        }
        return null;
    }

    // ---- ScriptUI ----
    function Window(type, title) {
        const w = {
            type, title, buttons: [], fields: [], action: null,
            orientation: '', alignChildren: [], spacing: 0, margins: 0,
            add(kind, bounds, text) {
                const c = {
                    kind, text: text || '', enabled: true, alignment: '', preferredSize: [0, 0],
                    add(k, b, t) { return w.add(k, b, t); },
                    onClick: null
                };
                if (kind === 'button') w.buttons.push(c);
                if (kind === 'statictext' || kind === 'edittext') w.fields.push(c);
                return c;
            },
            show() {
                const isReport = w.fields.some(f => f.kind === 'edittext');
                if (isReport) {
                    state.reports.push(w.fields.map(f => String(f.text)).join('\n'));
                    return 0;
                }
                state.mainFields = w.fields.map(f => String(f.text));
                if (state.clicks) {
                    const want = state.clicks;
                    state.clicks = null;
                    for (const b of w.buttons) {
                        if (b.text.indexOf(want) >= 0) {
                            if (b.onClick) b.onClick();
                            return 1;
                        }
                    }
                }
                return 0;
            },
            close(code) { w.closeCode = code; },
            center() {}
        };
        return w;
    }
    global.Window = Window;
    global.confirm = function (msg) { state.confirms.push(String(msg)); return state.confirmResult; };
    global.alert = function (msg) { state.reports.push('ALERT: ' + msg); };

    // ---- 文件系统布局 ----
    const userData = options.userDataDir;
    fs.mkdirSync(userData, { recursive: true });
    Folder.userData = new Folder(userData);
    app.preferencesFolder = new Folder(options.prefsDir);

    if (options.panel) {
        const cfgDir = path.join(userData, 'Multi-Liquify');
        fs.mkdirSync(cfgDir, { recursive: true });
        fs.writeFileSync(path.join(cfgDir, 'settings.txt'), 'panel=1\n', 'utf8');
    }

    return { state, app, Doc, Layer, findLayer, tid };
}

// ---------------------------------------------------------------------------
// 场景
// ---------------------------------------------------------------------------
function makeFixtureDirs() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mlq-test-'));
    const prefs = path.join(base, 'prefs');
    const userData = path.join(base, 'userdata');
    fs.mkdirSync(prefs, { recursive: true });
    fs.mkdirSync(userData, { recursive: true });

    // 合成一个最小的“液化网格”文件：4 字节长度 + Lqfy + Mesh
    const header = Buffer.concat([
        Buffer.from([0, 0, 0, 4]),
        Buffer.from('Lqfy', 'latin1'),
        Buffer.from('Mesh', 'latin1')
    ]);
    const mesh = Buffer.alloc(256);
    header.copy(mesh, 0);
    fs.writeFileSync(path.join(prefs, '液化上次网格.psp'), mesh);
    fs.writeFileSync(path.join(prefs, '液化首选项.psp'), Buffer.from('not a mesh, just preferences', 'latin1'));

    return { base, prefs, userData };
}

function touchMesh(prefsDir) {
    const f = path.join(prefsDir, '液化上次网格.psp');
    const now = new Date(Date.now() + 5000);
    fs.utimesSync(f, now, now);
}

function buildDoc(env) {
    const { state, Doc, Layer } = env;
    const doc = new Doc('测试.psd', new UnitValue(1200, 'px'), new UnitValue(900, 'px'), global.DocumentMode.RGB);

    const bg = new Layer(doc, { name: '背景', background: true });
    const skin = new Layer(doc, { name: '皮肤', mask: true });
    const text = new Layer(doc, { name: '标题', kind: global.LayerKind.TEXT });
    const smart = new Layer(doc, { name: '智能对象', kind: global.LayerKind.SMARTOBJECT });
    const group = new Layer(doc, { typename: 'LayerSet', name: '组' });

    doc.layers = [group, smart, text, skin, bg];
    doc._activeID = skin.id;
    doc.selectedIDs = [skin.id, text.id, bg.id];
    state.docs.push(doc);
    state.activeDoc = doc;
    return doc;
}

function runScenario(name) {
    const options = {};
    let scriptPath = MAIN_SCRIPT;
    let clickText = null;

    // 场景 → 配置
    switch (name) {
        case 'silent': options.writeMeshOnDialog = true; break;
        case 'silent-selection':
            options.writeMeshOnDialog = true;
            options.hasSelection = true;
            break;
        case 'panel-menu': options.panel = true; break;
        case 'panel-apply': options.panel = true; clickText = '2. 应用到所选图层'; break;
        case 'panel-create': options.panel = true; clickText = '1. 液化并套用'; options.writeMeshOnDialog = true; break;
        case 'panel-create-keepmesh':
            options.panel = true;
            clickText = '1. 液化并套用';
            options.writeMeshOnDialog = false;   // 不写新网格，走“沿用现有网格”分支
            break;
        case 'mask': options.panel = true; clickText = '2. 应用到所选图层'; options.cannotSwitchMask = true; break;
        case 'mask-switch': options.panel = true; clickText = '2. 应用到所选图层'; break;
        case 'fail-first': options.panel = true; clickText = '2. 应用到所选图层'; options.failFirstStrategy = true; break;
        case 'diagnostics': options.panel = true; clickText = '诊断'; break;
        case 'help': options.panel = true; clickText = '说明'; break;
        case 'undo-marker':
        case 'undo-steps':
        case 'undo-none':
            scriptPath = UNDO_SCRIPT;
            break;
        default:
            throw new Error('未知场景：' + name);
    }

    const fixture = makeFixtureDirs();
    options.prefsDir = fixture.prefs;
    options.userDataDir = fixture.userData;

    // 撤回场景只搭最小环境
    if (name.indexOf('undo-') === 0) {
        return runUndoScenario(name, fixture);
    }

    const env = createEnvironment(options);
    const { state, Doc, Layer } = env;
    const doc = buildDoc(env);

    if (options.hasSelection) doc._hasSelection = true;
    if (options.cannotSwitchMask) doc.maskTargeted = true;
    if (options.failFirstStrategy) state.failFirstStrategy = true;
    if (clickText) state.clicks = clickText;

    const beforeIds = doc.layers.map(l => l.id).join(',');
    const beforeProps = JSON.stringify(doc.layers.map(l => [l.id, l.visible, l.opacity, l.blendMode]));

    let thrown = null;
    try {
        global.eval(readScript(scriptPath));
    } catch (e) {
        thrown = e.message;
    }

    const checks = [];
    const add = (label, ok, extra) => checks.push({ label, ok: !!ok, extra: extra === undefined ? '' : String(extra) });

    add('脚本没有抛异常', !thrown, thrown || '');

    const store = path.join(fixture.userData, 'Multi-Liquify', 'multiliquify-mesh.msh');
    const hasStore = fs.existsSync(store) && fs.statSync(store).size > 64;
    const marker = doc.historyStates.some(s => s.name === 'Multi-Liquify 液化');
    const stepsFile = path.join(fixture.userData, 'Multi-Liquify', 'settings.txt');

    if (name === 'panel-menu' || name === 'diagnostics' || name === 'help') {
        add('没有执行液化', state.liquifyCalls === 0, state.liquifyCalls);
        add('文档结构未变', doc.layers.map(l => l.id).join(',') === beforeIds);
    } else if (name === 'mask') {
        add('蒙版目标全部跳过', state.liquifyCalls === 0, state.liquifyCalls);
        add('报告里提到蒙版', state.reports.join('\n').indexOf('蒙版') >= 0);
    } else {
        // 正常流程：静默 / 面板
        add('生成了网格缓存', hasStore);
        add('执行了液化', state.liquifyCalls > 0, state.liquifyCalls);
        add('预览文档已关闭', state.docs.length === 1, state.docs.length);
        add('活动文档回到原文档', state.activeDoc === doc);
        add('图层顺序未变', doc.layers.map(l => l.id).join(',') === beforeIds);
        add('图层属性未变', JSON.stringify(doc.layers.map(l => [l.id, l.visible, l.opacity, l.blendMode])) === beforeProps);
        add('活动图层已恢复', doc._activeID === doc.layers[3].id, doc._activeID);
        add('历史里有批量标记', marker, doc.historyStates.map(s => s.name).join('|'));
        add('整批只占一条历史', doc.historyStates.length === 2, doc.historyStates.length);
        add('没有误报失败', state.reports.length === 0, state.reports.join(' | '));
        add('每层只液化一次（含试跑）',
            state.liquifyCalls === 3 || state.liquifyCalls === 4,
            state.liquifyCalls);
        add('记录了批量步数',
            fs.existsSync(stepsFile) && fs.readFileSync(stepsFile, 'utf8').indexOf('lastBatchSteps=') >= 0);
        add('临时选区通道已清理', doc.channels.list.length === 0, doc.channels.list.length);
        if (name === 'silent' || name === 'panel-create') {
            add('静默流程没有确认框', state.confirms.length === 0, state.confirms.join(' | '));
        }
    }

    try { fs.rmSync(fixture.base, { recursive: true, force: true }); } catch (e) {}
    return { name, checks };
}

function runUndoScenario(name, fixture) {
    const state = { reports: [], states: [], index: 0 };

    function Window(type, title) {
        const w = {
            type, title, fields: [], orientation: '', alignChildren: [], spacing: 0, margins: 0,
            add(kind, bounds, text) {
                const c = { kind, text: text || '', preferredSize: [0, 0], add() { return c; } };
                if (kind === 'edittext') w.fields.push(c);
                return c;
            },
            show() {
                if (w.fields.length) state.reports.push(w.fields.map(f => String(f.text)).join('\n'));
                return 0;
            },
            close() {}, center() {}
        };
        return w;
    }
    global.Window = Window;

    class Folder {
        constructor(p) { this.path = p; }
        get fsName() { return this.path; }
        get exists() { return fs.existsSync(this.path); }
        create() { try { fs.mkdirSync(this.path, { recursive: true }); return true; } catch (e) { return false; } }
    }
    global.Folder = Folder;

    class File {
        constructor(p) { this.path = p; this.encoding = 'UTF-8'; this._buf = null; }
        get fsName() { return this.path; }
        get exists() { return fs.existsSync(this.path); }
        open(m) {
            if (m !== 'r') return false;
            if (!fs.existsSync(this.path)) return false;
            this._buf = fs.readFileSync(this.path, 'utf8');
            return true;
        }
        read() { return this._buf; }
        close() {}
    }
    global.File = File;

    const cfgDir = path.join(fixture.userData, 'Multi-Liquify');
    fs.mkdirSync(cfgDir, { recursive: true });
    Folder.userData = new Folder(fixture.userData);
    if (name === 'undo-steps') fs.writeFileSync(path.join(cfgDir, 'settings.txt'), 'lastBatchSteps=3\n', 'utf8');

    const names = {
        'undo-marker': ['打开', '用户手动液化', 'Multi-Liquify 液化', '别的编辑'],
        'undo-steps': ['打开', 'A', 'B', 'C', 'D'],
        'undo-none': ['打开', 'A', 'B']
    }[name];

    state.states = names.map(n => ({ name: n }));
    state.index = names.length - 1;

    const doc = {
        get historyStates() { return state.states; },
        get activeHistoryState() { return state.states[state.index]; },
        set activeHistoryState(v) {
            const i = state.states.indexOf(v);
            if (i < 0) throw new Error('模拟：无效的历史状态');
            state.index = i;
        }
    };

    global.app = { documents: { length: 1 }, activeDocument: doc, bringToFront() {} };

    let thrown = null;
    try {
        global.eval(readScript(UNDO_SCRIPT));
    } catch (e) {
        thrown = e.message;
    }

    const checks = [];
    const add = (label, ok, extra) => checks.push({ label, ok: !!ok, extra: extra === undefined ? '' : String(extra) });

    add('脚本没有抛异常', !thrown, thrown || '');
    if (name === 'undo-marker') {
        add('回到批量液化之前', state.index === 1, state.index + '/' + state.states[state.index].name);
        add('没有弹提示', state.reports.length === 0, state.reports.join(' | '));
    } else if (name === 'undo-steps') {
        add('按步数回退', state.index === 1, state.index + '/' + state.states[state.index].name);
        add('没有弹提示', state.reports.length === 0, state.reports.join(' | '));
    } else {
        add('没有记录时提示', state.reports.length > 0);
        add('没有乱改历史', state.index === 2, state.index);
    }
    try { fs.rmSync(fixture.base, { recursive: true, force: true }); } catch (e) {}
    return { name, checks };
}

function readScript(p) {
    let src = fs.readFileSync(p, 'utf8');
    if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1);
    return src.replace(/^#target[^\n]*\n/, '');
}

// ---------------------------------------------------------------------------
// 父进程：逐个场景跑子进程
// ---------------------------------------------------------------------------
function runAll() {
    const scenarios = [
        'silent',
        'silent-selection',
        'panel-menu',
        'panel-apply',
        'panel-create',
        'panel-create-keepmesh',
        'mask',
        'mask-switch',
        'fail-first',
        'diagnostics',
        'help',
        'undo-marker',
        'undo-steps',
        'undo-none'
    ];

    let total = 0;
    let failed = 0;

    console.log('Multi-Liquify 回归测试');
    console.log('='.repeat(62));

    for (const name of scenarios) {
        let result;
        const outFile = path.join(os.tmpdir(), 'mlq-test-' + process.pid + '-' + name + '.json');
        try {
            // 用独立子进程隔离全局状态；结果写文件而不是管道（管道在部分受限环境会 EPERM）
            execFileSync(process.execPath, [__filename, '--child', name, outFile], { stdio: 'ignore' });
            result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        } catch (e) {
            result = { name, checks: [{ label: '子进程失败', ok: false, extra: e.message }] };
        } finally {
            try { fs.unlinkSync(outFile); } catch (e) {}
        }

        const bad = result.checks.filter(c => !c.ok);
        total += result.checks.length;
        failed += bad.length;

        const status = bad.length ? 'FAIL' : ' ok ';
        console.log(`[${status}] ${name}`);
        for (const c of bad) {
            console.log(`         ✗ ${c.label}${c.extra ? '  → ' + c.extra : ''}`);
        }
    }

    console.log('='.repeat(62));
    console.log(`${total - failed} / ${total} 项通过`);

    if (failed) {
        console.log('结果：失败');
        process.exit(1);
    }
    console.log('结果：全部通过');
}

if (process.argv[2] !== '--child') {
    runAll();
}
