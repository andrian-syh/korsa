# Dashboard design

How the `korsa ui` dashboard looks and behaves, and why. Read it before changing anything under `src/ui/web/`.

The style is editorial: a warm cream page, serif headlines with one italic phrase, deep navy for weight, and one bright blue for actions. The dashboard is a working tool, so density and legibility win whenever the two disagree.

## Files

| Path | Holds |
| --- | --- |
| `src/ui/web/css/tokens.css` | Every colour, size, and font. The only file with raw colour values |
| `src/ui/web/css/base.css` | Element defaults, focus ring, reduced motion |
| `src/ui/web/css/components.css` | Shell, buttons, cards, notices, file list, dialog |
| `src/ui/web/css/views.css` | Layout that belongs to one screen |
| `src/ui/web/js/main.js` | Router, refresh, and the `VIEWS` table |
| `src/ui/web/js/views/` | One module for each screen |
| `src/ui/api.ts` | The `API_ROUTES` table behind the screens |
| `src/ui/mcp-app.ts` | The Antigravity inspector. It follows the host theme and falls back to the same colours |

There is no framework and no bundler. `scripts/copy-ui.mjs` copies `web/` next to the compiled server.

## Colour

Components use the semantic names. A new theme changes `tokens.css` and nothing else.

| Token | Value | Use |
| --- | --- | --- |
| `--surface-page` | `#f9f8f6` | Page background |
| `--surface-card` | `#ffffff` | Cards, fields |
| `--surface-inverse` | `#0c1754` | The verdict panel on Overview |
| `--surface-selected` | `#eaebf8` | Current item, neutral badge |
| `--text` | `#171417` | Body text |
| `--text-heading` | `#0c1754` | Headings |
| `--text-muted` | `#6b655d` | Secondary text |
| `--action` | `#2545ff` | Primary button, links, focus ring |
| `--border` | `#f0e9e1` | Decorative lines only |
| `--border-control` | `#8a847c` | Edges of fields and buttons |
| `--ok`, `--warn`, `--danger` | `#17693f`, `#8a5300`, `#a8231b` | Status, always with a word or icon |

The style reference used `#969696` for muted text and `#cccccc` for field borders. On the cream page they reach 2.79:1 and 1.51:1, below the WCAG AA minimums of 4.5:1 for text and 3:1 for control edges, so warmer and darker values replace them. `tests/ui-client.test.ts` computes the contrast of each pair and fails when one drops below its minimum.

## Type

- **Instrument Serif**, regular and italic, for page titles, the verdict, and empty states. One phrase in the verdict is italic.
- **Inter** for everything else, 14px by default. Figures in a column use tabular numerals.
- The system monospace font for paths, code, and file contents.

The reference fonts, Martina Plantijn and ABC Favorit, need a commercial licence and cannot ship in a public package. Both replacements use the SIL Open Font License, and their licence files sit beside them in `src/ui/web/fonts/`. Icons come from Lucide (ISC).

## Behaviour

- **One verdict first.** Overview opens with the most serious condition and its action: errors, then conflicts, then files to sync, then all clear.
- **Plain names.** The interface says Files, Search, and Agent files. Internal terms such as Plane A stay out of it.
- **Text is never lost.** An unsaved edit stays in memory for each file while the user moves around, and closing the tab asks first. A failed save keeps the text and shows the reason beside it.
- **No silent overwrite.** A save sends the version it started from in `If-Match`. When the file changed on disk, the server answers 412 and the user picks a version.
- **Confirm only what cannot be undone.** Discarding text and resolving a conflict ask first, name the file, and focus Cancel.
- **Messages stay.** Results and errors appear in the page until dismissed. Nothing disappears on a timer.
- **Every screen has a URL.** A file, a search, and a view can be bookmarked and survive a reload.
- **A broken vault still opens.** Files keeps working when `korsa.yaml` cannot be read, so the mistake can be fixed there.

## Add a screen

1. Create `src/ui/web/js/views/<name>.js`. Export `title`, `icon` (a symbol in `icons.svg`), `load(route, app)`, and `render(data, route, app)`.
2. Add it to `VIEWS` in `main.js`. The navigation and the router read that table.
3. Add its data to `API_ROUTES` in `src/ui/api.ts` when no route has it yet.

`load` returns plain data and `render` returns one element. The router handles loading, errors, focus, and refresh. The Content Security Policy blocks inline styles and scripts, and `h()` inserts text as text, so file contents cannot run as code.

## Not included

There is no dark theme, command palette, or in-browser file creation. Add one when users ask for it.
