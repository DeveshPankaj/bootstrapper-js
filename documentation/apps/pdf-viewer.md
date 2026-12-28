# PDF Viewer

Reads PDF files from the vfs. File: `docs/public/mount/opt/apps/pdf-viewer/main.js` (React through
`execString`), command `ui.pdf-viewer`, registry id `pdf-viewer`. It's a default app, and `.pdf` is
in the kernel's system file handlers (`SYSTEM_FILE_HANDLERS`, `src/shared/index.ts`), so a
double-click on a PDF in Files or on the desktop opens it here. Before this, a PDF opened in
Notepad as binary text.

## PDF.js

Pages are drawn by Mozilla's PDF.js (`pdfjs-dist` 6.5.438, Apache-2.0), vendored by
`scripts/vendor-pdfjs.mjs` into `docs/public/vendor/pdfjs/<version>/`:

| File | What it is |
|---|---|
| `pdf.min.mjs` | The API (`pdfjsLib`). |
| `pdf.worker.min.mjs` | Parsing and decoding, in a module worker. |
| `pdf_viewer.mjs` | The viewer components: `PDFViewer`, `PDFFindController`, `PDFLinkService`, `EventBus`. It reads the API from `globalThis.pdfjsLib`. |
| `pdf_viewer.css` | Their styles. The script rewrites image URLs to absolute ones, since the window's base URL is the OS page. |
| `cmaps/`, `iccs/`, `standard_fonts/`, `wasm/`, `images/` | Data fetched on demand: CJK character maps, colour profiles, the 14 standard fonts, the JPEG 2000 and JBIG2 decoders, and the CSS images. |

- **Integrity:** the three scripts and the stylesheet are fetched with Subresource Integrity
  (the `*_SRI` constants in `main.js`), so altered bytes never run.
- **Loading:** they're ES modules, imported from blob URLs of the checked text. The import goes
  through `new Function('url', 'return import(url)')`, because the Babel transform would turn a plain
  `import()` into `require()`.
- **Once per page:** the API and the components load once. Each document starts its own worker,
  from a blob URL of the worker text, and `loadingTask.destroy()` ends it when the document closes
  (another file, or the window closes).
- **Updating:** bump `pdfjs-dist`, run `node scripts/vendor-pdfjs.mjs`, and paste the printed
  `PDFJS_BASE` and `*_SRI` constants into `main.js`.

## The window

- **Toolbar:**
  - Pages and Outline toggle the side bar.
  - Page field, Zoom out and in, a zoom menu (Automatic, Page width, Whole page, 50–400%), Rotate.
  - Find: a match count, ↑ / ↓, Enter / ⇧Enter. Matches are highlighted in the text layer.
  - Open… uses the system file dialog, PDFs only. Download saves a copy to the computer.
  - Print… (⌘P): PDF.js draws every page into an image at 150 dpi (at most 16 MP a page), as the view
    shows it (rotation included), on the first page's paper size (`@page`). The images go into a
    container only print media shows, and the window prints. Chrome's own PDF viewer isn't used, so PDF
    scripts still never run. The status bar counts pages while they're drawn.
- **Side bar:** page thumbnails are drawn as they scroll into view, and the current page is marked.
  The outline is the PDF's bookmarks, as a tree.
- **Text:** a text layer makes it selectable and copyable.
- **Keys:** ⌘F find, ⌘O open, ⌘P print, ⌘= / ⌘− / ⌘0 zoom. Esc in the find field clears it. Arrows, Page
  Up / Down, Home and End scroll.
- **Drop:** a PDF dragged from Files onto the window opens there.
- **One window per file** (`meta.reuseWindow`): opening a file that's already open brings its
  window to the front.
- **Follows the file:** it's checked every 2 s. A change reloads it on the same page and zoom; a
  deleted file is flagged in the status bar, and the pages stay.
- **Password-protected PDFs** ask in the window (wrong passwords ask again). The password is passed
  to PDF.js and never stored.
- **Errors:** a damaged or non-PDF file says so; a missing file says it doesn't exist.

## Saved state

`~/.local/share/pdf-viewer/state.json`:
- `files`: each file's page and zoom, the 50 most recent;
- `sidebar`: `pages`, `outline` or `null`.

## A PDF is untrusted data

- **No PDF scripts:** there's no scripting manager, so the JavaScript a PDF carries never runs. XFA
  forms are off (`enableXfa: false`). Form fields are drawn but not editable
  (`AnnotationMode.ENABLE`).
- **Links:** PDF.js makes only http(s), mailto, tel and ftp URIs into links. The link service opens
  them in a new tab with `rel="noopener noreferrer nofollow"`. A `javascript:` URI never becomes a
  link. Outline entries with a URL open only for http(s) and mailto.
- **Fonts:** they load into the window's own document (`ownerDocument`), not the desktop's.
- **Colour scheme:** the PDF.js stylesheet asks for `color-scheme: light dark`, and the app sets
  `normal` back. A scheme unlike the desktop's makes Chrome paint the frame opaque.

## Tests

`testing/scripts/test-pdf-viewer.mjs` (in `perf/run-regressions.mjs`) runs on PDFs that
`testing/scripts/lib/make-pdf.mjs` writes by hand: text pages, an outline, link annotations, and
optionally RC4 encryption with a password. It covers:
- the default app, the file handler and the desktop icon;
- drawing, the text layer, links, find, the page field, zoom and rotate;
- the outline and thumbnails, one window per file, the saved page, and reload on change;
- passwords, a damaged file, Open… through the file dialog, and a drop from Files;
- light mode, no requests to other origins, and a tampered `pdf.min.mjs` that is refused.

Selectors: `.pv-root`, `[data-action]` (`pages`, `outline`, `zoom-in`, `zoom-out`, `rotate`,
`open`, `download`, `find-prev`, `find-next`, `open-empty`, `unlock`), `[data-control]` (`page`,
`zoom`, `find`, `password`), `[data-status]` (`page`, `pages`, `zoom`, `find`, `missing`,
`error`), `.pv-thumb[data-page]`, `.pv-outline-title`, and PDF.js's own `.pdfViewer .page`,
`.textLayer` and `.annotationLayer`.
