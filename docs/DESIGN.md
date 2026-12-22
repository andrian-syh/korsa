# Dashboard design

How the `korsa ui` dashboard looks and behaves, and why. Read it before changing anything under `src/ui/web/`.

The look is plain and modern: one sans-serif typeface, calm surfaces, and one accent color for actions. The dashboard is a working tool, so legibility wins over decoration.

## Files

| Path | Holds |
| --- | --- |
| `src/ui/web/css/tokens.css` | Every color, size, and font. The only file with raw color values |
| `src/ui/web/css/base.css` | Element defaults, focus ring, reduced motion |
| `src/ui/web/css/components.css` | Shell, buttons, cards, notices, file list, dialog |
| `src/ui/web/css/views.css` | Layout that belongs to one screen |
| `src/ui/web/js/main.js` | Router, refresh, and the `VIEWS` table |
| `src/ui/web/js/views/` | One module for each screen |
| `src/ui/web/js/i18n.js`, `js/locales/` | Translations. No other module holds text for the user |
| `src/ui/api.ts` | The `API_ROUTES` table behind the screens |
| `src/ui/mcp-app.ts` | The Antigravity inspector. It follows the host theme and falls back to the same colors |

There is no framework and no bundler. `scripts/copy-ui.mjs` copies `web/` next to the compiled server.

## Color and theme

Components use the semantic names in `tokens.css`. Each color is a `light-dark()` pair, so a component never needs to know the theme.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--surface-page` | `#f9f8f6` | `#10121c` | Page background |
| `--surface-card` | `#ffffff` | `#191c2a` | Cards, fields |
| `--surface-inverse` | `#0c1754` | `#242c57` | The verdict panel on Overview |
| `--text` | `#171417` | `#e8e7f0` | Body text |
| `--text-muted` | `#625c54` | `#aeacbf` | Secondary text |
| `--border` | `#f0e9e1` | `#2b2f44` | Decorative lines only |
| `--border-control` | `#8a847c` | `#8588a3` | Edges of fields and buttons |
| `--ok`, `--warn`, `--danger` | `#17693f`, `#8a5300`, `#a8231b` | `#82d6a6`, `#ecbd6d`, `#ffa399` | Status, always with a word or icon |

An accent sets three values: a fill that carries white text, its hover shade, and a link color for text. The choices are cobalt, teal, green, plum, and ember. They are fixed because `tests/ui-client.test.ts` computes the contrast of every pair in every accent and theme, and fails below the WCAG AA minimums of 4.5:1 for text and 3:1 for control edges. A free color picker could not keep that promise.

The user's choices are device settings (`ui.*`). The server writes them on `<html>` as `data-theme`, `data-accent`, `data-text`, and `data-density`, so the first paint is already right.

## Type

- **Plus Jakarta Sans** for all text: 15px body, 13px at the smallest, and bold 28px page titles. All sizes are in `rem`, so the text size setting scales every one.
- The system monospace font for paths, code, and file contents.
- Weight and brightness mark the key phrase of a headline. Italics are not used.

The font ships with the package under the SIL Open Font License, and its license file sits beside it. 
## Logo and icons

The logo is a K built from the idea of korsa: one upright stem, the vault, branches out to nodes, the agents that read it. `assets/logo.svg` is its only source. The build copies it for the dashboard and the Antigravity plugin.

The icons in `src/ui/web/icons.svg` were drawn for korsa and repeat that idea. They share four rules:

- A 24px grid with a 1.75px line and round ends.
- A soft fill, 16 percent of the text color, on the part that holds content.
- A solid dot for the source: the current fact, the file, the vault in the middle of a sync.
- Names by meaning. Each screen has the icon with its own name, and each status has `ok`, `warn`, `error`, `info`, or `off`.

Icons take the color of the text beside them and are hidden from screen readers, so the label always says the same thing.

## Text and translation

Every sentence is a message in `js/locales/en.js`. Views ask for it by key: `t('files.save')`, or `rich()` when the message marks a part as emphasis or code. Messages with a number have plural forms. Tests fail on a missing key, an unused message, or text written directly in a view.

To add a language, copy `en.js`, translate it, and add it to `LOCALES` in `i18n.js`. A setting to choose the language comes with the second one.

Errors from the server carry a `code`. A message named `error.<code>` replaces the English detail.

## Behavior

- **One verdict first.** Overview opens with the most serious condition and its action: errors, then conflicts, then agent files to update, then all clear.
- **Plain names.** The interface says Memory, Files, and Agent files. Internal terms such as Plane A stay out of it.
- **Text is never lost.** An unsaved edit stays in memory for each file while the user moves around, and closing the tab asks first. A failed save keeps the text and shows the reason beside it.
- **No silent overwrite.** A save sends the version it started from in `If-Match`. When the file changed on disk, the server answers 412 and the user picks a version.
- **Confirm only what cannot be undone.** Discarding text and resolving a conflict ask first, name the file, and focus Cancel.
- **Messages stay.** Results and errors appear in the page until dismissed. Nothing disappears on a timer.
- **Every screen has a URL.** A file, a search, and a view can be bookmarked and survive a reload.
- **A broken vault still opens.** Files keeps working when `korsa.yaml` cannot be read, so the mistake can be fixed there.

## Add a screen

1. Create `src/ui/web/js/views/<name>.js`. Export `load(route, app)` and `render(data, route, app)`, and draw a symbol with the same name in `icons.svg`.
2. Add it to `VIEWS` in `main.js` and its name to the locale files as `nav.<name>`. The navigation and the router read that table.
3. Add its data to `API_ROUTES` in `src/ui/api.ts` when no route has it yet.

`load` returns plain data and `render` returns one element. The router handles loading, errors, focus, and refresh. The Content Security Policy blocks inline styles and scripts, and `h()` inserts text as text, so file contents cannot run as code.

## Not included

There is no command palette and no free color picker.
