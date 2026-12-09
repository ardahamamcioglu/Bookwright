# Bookwright

An [Obsidian](https://obsidian.md) plugin that exports notes and canvases to
**EPUB** and syncs them to **Kindle over USB** via [Pandoc](https://pandoc.org)
and [Calibre](https://calibre-ebook.com), rasterising every **Mermaid diagram**
(and other SVGs) to a PNG image so they render on e-readers like Kindle.

By **Arda Hamamcioglu**.

## Requirements

- Obsidian desktop (local vault).
- [Pandoc](https://pandoc.org/installing.html) on your `PATH`.
- [Calibre](https://calibre-ebook.com/download) (optional, for Kindle USB sync).

On macOS, Bookwright also checks the Homebrew locations (`/opt/homebrew/bin`
and `/usr/local/bin`) and Calibre's app bundle, so tools installed via Homebrew
are found even though Obsidian doesn't inherit your shell `PATH`.

## Install

Copy `manifest.json`, `main.js`, and `styles.css` into
`<your-vault>/.obsidian/plugins/bookwright/`, then enable **Bookwright** in
**Settings → Community plugins**.

## Usage

Run a command from the palette (`⌘/Ctrl+P`):

- **Export current note as EPUB (Mermaid → images)**
- **Export entire vault as EPUB (Mermaid → images)**
- **Export current note to Kindle (USB)**
- **Export entire vault to Kindle (USB)**

EPUB export opens a cover dialog — choose a cover, **Generate cover**, or
**Skip**. Covers are always fitted to the Kindle's 3:4 screen ratio. Files are
written next to the note or to your export folder.

Kindle export converts the book to a dual-format **MOBI** with Calibre and copies
it to the connected Kindle's `documents` folder — adding it if it isn't there,
or replacing it if it is. See [Sending to your Kindle](#sending-to-your-kindle).

To export a curated subset, create a master note that embeds each chapter
(`![[chapter-1]]`, `![[chapter-2]]`, …) and export it; embedded notes are
inlined recursively.

### Canvases

Canvases (`.canvas`) can be embedded (`![[my-board.canvas]]`) and are included in
whole-vault exports. Groups become (nested) headings; images and groups follow
reading order; ungrouped images are clustered into **Ungrouped 01**,
**Ungrouped 02**, … sections.

## Settings

| Setting | Purpose |
| --- | --- |
| **Pandoc path** | Leave blank to use `pandoc` on `PATH`, or set an absolute path. |
| **Calibre ebook-convert path** | Path to `ebook-convert`; blank = use it from `PATH`. Used for Kindle USB sync. |
| **Export folder** | Absolute folder to save exports to; blank = next to the note. |
| **Kindle path** | Path to the Kindle (mount point or `documents` folder); blank = auto-detect. |
| **Extra Pandoc arguments** | e.g. `--epub-cover-image "/path/cover.jpg"` or `--toc`. Quotes are respected. |
| **Mermaid image scale** | 1–4 resolution multiplier for the PNGs (default 2). |
| **Mermaid theme** | **Light** (best for Kindle), **Dark**, or **Match Obsidian**. |
| **Mermaid line width** | 1–3 multiplier for Mermaid connection lines (1 = normal). Node borders are unchanged. |
| **Mermaid high contrast** | Force Mermaid diagrams to black outlines, black lines and black text on a white background. |
| **Convert all SVG to images** | Also rasterize non-Mermaid SVGs (recommended for Kindle). |
| **Limit image edge** | Shrink embedded images (photos/screenshots) so their longest edge is ≤ this many px (`0` = no limit). Excludes Mermaid diagrams. |
| **Black & white + dither images** | Convert embedded images to dithered 1-bit B&W for better Kindle compression/contrast. Excludes Mermaid diagrams. |
| **Black & white cover** | Convert the cover to a dithered 1-bit B&W PNG for maximum contrast on Kindle. |
| **Palette PNG for diagrams** | Encode Mermaid/SVG diagrams as indexed (palette) PNGs — much smaller with no visible loss. |
| **JPEG quality** | Quality for resized photos (0.6–0.95, default 0.85). Lower = smaller. |
| **Max image width** | Cap exported image width (px); `0` = no cap. `~1200` matches a Kindle screen. |
| **Emoji & symbols as images** | Rasterize emoji/symbols (❌ ✅ ⚠ …) that Kindle's fonts lack into inline images so they always render. |
| **Internal links** | How `[[wiki-links]]` are handled: **Remove (plain text)**, **Keep `[[brackets]]`**, or **Link them** (clickable in the EPUB). |
| **Canvas sort priority** | Order of canvas images/groups: **Vertical (top-down)** or **Horizontal (left-to-right)**. |
| **Canvas grouping threshold** | Max gap (px) between ungrouped images before they're clustered into `Ungrouped NN` (50–1000, default 200). |

## Notes

- **Internal links** are removed (plain text), kept as `[[brackets]]`, or turned
  into clickable EPUB links, per the **Internal links** setting.
- **Footnotes** (`[^1]`, inline `^[text]`) are normalised into real EPUB footnotes.
- **Embedded images** can be resized, dithered to 1-bit B&W, palette-encoded, and
  width-capped via the image settings.
- Mermaid rendering is asynchronous; diagrams that don't render are left as code
  blocks.

## Sending to your Kindle

- **Over USB:** plug in your Kindle and run **Export … to Kindle (USB)**. The
  book is converted to MOBI and copied to the Kindle's `documents` folder
  (added if missing, replaced if already present). Requires Calibre.
- **Over the cloud:** use [Amazon's Send to Kindle](https://www.amazon.com/sendtokindle)
  (or email) to push the `.epub` to your device.

## AI usage

This plugin was developed with assistance from an AI coding agent;
the author reviewed and edited the generated code.
