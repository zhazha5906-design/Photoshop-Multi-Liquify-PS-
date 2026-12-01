# Multi-Liquify — batch Liquify for Photoshop layers

Warp once, apply everywhere.

Multi-Liquify composites the selected pixel layers into a temporary preview document, opens Photoshop's native **Liquify** dialog once, then applies the resulting mesh to every selected layer through Action Manager — silently, as a **single history state**, with a one-key undo.

> ExtendScript + Action Manager only. No UXP, no plugin, no network access.

---

## Why

Photoshop's Liquify filter works on one layer at a time. When twenty layers need the *same* deformation (slimming a face, stretching a proportion, stylising a whole character), doing it by hand means twenty separate warps that never quite line up — and twenty history states.

## How it works

1. **Composite preview** — the selected pixel layers are duplicated into a temporary document and merged into one layer. The original document is untouched at this stage.
2. **One Liquify pass** — the native Liquify dialog opens on that preview.
3. **Capture the mesh** — Photoshop writes the warp mesh to its preferences folder; the script copies it to `%APPDATA%\Multi-Liquify\multiliquify-mesh.msh`.
4. **Apply per layer** — each target layer is selected and `executeAction("LqFy", …, DialogModes.NO)` is executed with the same mesh.
5. **Restore the scene** — layer order is never touched; visibility, blend mode, opacity and masks are read-only and verified afterwards; the multi-selection, active layer and pixel selection are restored.

```text
selected layers ──► temp doc (merged) ──► Liquify dialog ──► mesh .msh
                                                               │
      original doc ◄── restore selection ◄── per-layer LqFy ◄──┘
```

![workflow](assets/workflow.svg)

## Features

- **Silent by default** — no confirmation dialogs; a dialog appears only when something actually fails.
- **One history state per batch** — the whole run is wrapped in `doc.suspendHistory()`, so a single Ctrl+Z reverts everything.
- **Precise undo** — [Multi-Liquify-Undo.jsx](scripts/Multi-Liquify-Undo.jsx) reverts only the most recent batch, leaving your other liquify work and edits alone.
- **Non-destructive to structure** — layer order, blend modes, opacity and masks are preserved.
- **Automatic mesh discovery** — works with localized Photoshop builds (Chinese `液化上次网格.psp`, English `Liquify Last Mesh.psp`, …) by matching file names *and* the mesh file signature.
- **Fully offline** — pure ExtendScript.

## Install

Copy both `.jsx` files from `scripts/` into Photoshop's scripts folder:

| Platform | Path |
|---|---|
| Windows | `C:\Program Files\Adobe\Adobe Photoshop 20XX\Presets\Scripts\` |
| macOS | `/Applications/Adobe Photoshop 20XX/Presets/Scripts/` |

Or on Windows, run the installer (scans every installed Photoshop):

```powershell
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
```

Uninstall with `-Uninstall`.

## Hotkeys

**Edit → Keyboard Shortcuts → Application Menus → File → Scripts**, then assign:

| Script | Suggested | Action |
|---|---|---|
| `Multi-Liquify.jsx` | `F5` | Liquify and apply to all selected layers |
| `Multi-Liquify-Undo.jsx` | `F6` | Revert the last batch |

## Usage

1. Select one or more **pixel layers** (background included).
2. Press `F5`.
3. Warp in the Liquify dialog and click **OK**.
4. Done — every selected layer now carries the same warp.

Press `F6` to revert the last batch.

### Panel mode (optional)

Add a line to `%APPDATA%\Multi-Liquify\settings.txt`:

```ini
panel=1
```

The next run opens a panel with *Choose .msh…*, *Diagnostics* and *Help*. Remove the line to return to the silent flow.

## What is processed

| Processed | Skipped |
|---|---|
| Ordinary pixel layers (background included) | Smart objects, text, shapes, adjustment/fill layers, 3D, video, layer groups |

Layers whose **edit target is the mask** are skipped with a message — otherwise Liquify would warp the mask instead of the pixels.

## Limitations

- The mesh is tied to the canvas pixel size: preview and apply must happen in the same document.
- Groups are not expanded — select the pixel layers themselves.
- If a pixel selection is active, the batch is applied inside that selection only, while the preview is composited over the whole canvas.
- 32-bit/channel and Bitmap / Indexed / Duotone / Multichannel documents are not supported by Liquify.
- Each layer is warped independently, so overlapping edges can differ slightly from the composited preview.

## Compatibility

- Photoshop 2019+; tested on **Photoshop 2026 (27.2) on Windows**.
- Scripts are UTF-8 without BOM. If the UI text is garbled on a non-Chinese system, re-save them as UTF-8 with BOM.

## Docs

- [docs/troubleshooting.md](docs/troubleshooting.md)
- [docs/how-it-works.md](docs/how-it-works.md)

## Development

```bash
npm test          # same as: node tests/run-tests.js
```

The suite runs both scripts against a mocked Photoshop DOM / Action Manager environment — including frozen history during `suspendHistory`, the “frontmost document” rule for cross-document layer duplication, and the fallback chain for the mesh action (7 candidates). No Photoshop required.

## License

[MIT](LICENSE).
