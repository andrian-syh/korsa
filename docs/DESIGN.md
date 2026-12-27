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
| `src/ui/web/js/form.js` | Every form: labels, drafts, errors, and submit |
| `src/ui/web/js/project.js` | The project whose memory is shown |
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

- **Plus Jakarta Sans** for all text.
- Each size has one job: 28px page title, 18px section title, 16px lead text, 15px body and labels, 14px help and messages below a label or field, and 13px facts about an item, such as its date. A size between two of these needs a new job, not a new value.
- Text, space, and control heights are in `rem`, so the text size setting scales the page as a whole. It works through the font size of `<html>`, which no other rule may set.
- The system monospace font for paths, code, and file contents.
- Weight and brightness mark the key phrase of a headline. Italics are not used.

The font ships with the package under the SIL Open Font License, and its license file sits beside it.

## Layout

- **One page edge.** Every screen fills the page column, up to `--page-max`. A card never sets its own maximum width. Only running text does, through `--reading-width`.
- **One row for controls.** `.control-row` puts the label and its help in a 16rem column and the control beside them. Forms and Settings both use it inside `.control-rows`, and it stacks when its container is narrow.
- **One control height.** Buttons, fields, and lists take `--control-height`. A field for several lines grows with its text.
- **Shared lines.** Items side by side share the lines of their parts, also when a name wraps. A row never ends with one item beside a hole. Choices fill one width in every setting, a file name stands under the name of its group, and an option stands under the text of its field.
- **One current row.** The current row of a list has its own surface, a bar in the accent color, and bolder text. A hovered row has only a surface, and a gap keeps the two apart.
- **Corners that nest.** A box inside another takes the outer radius less the space between them. Cards have 16px, fields 12px, rows 10px, and buttons and choices are pills.
- **A list that stays short.** Files groups each project by folder. With several projects each one starts closed, and the open file and every match of the filter open their groups. A title stands above the file name, and a skill has the name of its folder, because every skill file is a `SKILL.md`. A list on the Memory page shows ten rows and folds the rest away.
- **Small screens.** Below 56.25em the navigation moves to the top. Below 40em cards take less padding and buttons fill the row in equal halves. Every screen works from 320px.
- **One list style.** A choice between known values is a `<select>` in a `.select` wrapper, which draws the arrow. Do not use `<datalist>`: browsers do not let a page style its arrow or its list. Firefox and touch devices show their own open list.

## Motion

Motion explains what changed: a page or file that opened, a message that arrived, the page that is now current. Nothing moves on scroll, repeats, or delays input.

- Durations, easing, and distances are tokens in `tokens.css`. Entering takes 220ms, leaving 140ms.
- Reduced motion sets every moving token to rest in that one file. Fades stay, because they do not move.
- The router sets `data-enter` on `<main>` to the part that is new. A background refresh sets nothing, so the page stays still.
- The sliding navigation highlight, the opening height of a section, and the exit of a dialog need newer browser features. Without them the change is instant, and nothing else differs.

## Connections

The map has three columns: what points to the entry, the entry, and what it points to. It draws at most eight entries on each side. The lists below it hold all of them as links, so the map is hidden from screen readers and the keyboard, and it is left out where its text would be too small to read.

## Accessibility

- A button that waits uses `aria-disabled` and ignores clicks. `disabled` would drop the keyboard focus.
- A redraw returns focus to the same control or link, or else to the heading of the page.
- A required field that is empty gets its error below it, linked with `aria-describedby`, and the first one takes the focus.
- The confirmation dialog relies on native modal `<dialog>` with `closedby="closerequest"` and resets `returnValue` after close, without redundant ARIA modal roles.
- Pressing `/` outside editable fields focuses the active page search or filter input.
- Memory live search highlights matches with `CSS.highlights` (`::highlight(korsa-match)`) and falls back to `<mark>` where unsupported.
- The title of the tab names the open file or topic before the screen.
- `prefers-contrast: more` strengthens decorative lines and secondary text.

## Logo and icons

The logo is a K built from the idea of korsa: one upright stem, the vault, branches out to nodes, the agents that read it. `assets/logo.svg` is its only source. The build copies it for the dashboard and the Antigravity plugin. The Overview hero panel and empty states echo that same stem-and-nodes shape using `currentColor`.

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

- **A guide that leaves.** The first visit shows the first steps on Overview, with the controls of the Settings page. Closing it once hides it for good.
- **One verdict first.** Overview opens with the most serious condition and its action: errors, then conflicts, then agent files to update, then all clear.
- **Plain names.** The interface says Memory, Files, and Agent files. Internal terms such as Plane A stay out of it.
- **Text is never lost.** An unsaved edit stays in memory for each file or form while the user moves around, and closing the tab asks first. A failed save keeps the text and shows the reason beside it.
- **No silent overwrite.** A save sends the version it started from in `If-Match`. When the file changed on disk, the server answers 412 and the user picks a version.
- **Cancel means cancel.** Cancel on a form drops its text without a question.
- **Confirm only a loss.** Discarding text, resolving a conflict, and deleting a file ask first, name the file, and focus Cancel.
- **Sync shows itself.** The Sync page says when a sync runs, whoever started it, and lists what waits. On the Files page only a file that still needs a sync has a badge.
- **News is not a warning.** The number beside Changes has a neutral color, and it goes away only when the user marks the changes as seen.
- **A way back.** Saving, restoring, and deleting keep the earlier version on this device, and the message says where to find it.
- **Settings save at once.** The outcome appears beside the field, and an empty field returns to its default.
- **Messages stay.** Results and errors appear in the page until dismissed. Nothing disappears on a timer.
- **Every screen has a URL.** A file, a search, and a view can be bookmarked and survive a reload. A link to memory names its project.
- **Looking is not choosing.** The project on the Memory page belongs to the browser. Only Settings changes the default project, which agents and commands use.
- **A broken vault still opens.** Files keeps working when `korsa.yaml` cannot be read, so the mistake can be fixed there.

## Add a screen

1. Create `src/ui/web/js/views/<name>.js`. Export `load(route, app)` and `render(data, route, app)`, and draw a symbol with the same name in `icons.svg`.
2. Add it to `VIEWS` in `main.js` and its name to the locale files as `nav.<name>`. The navigation and the router read that table.
3. Add its data to `API_ROUTES` in `src/ui/api.ts` when no route has it yet.

`load` returns plain data and `render` returns one element. The router handles loading, errors, focus, and refresh. The Content Security Policy blocks inline styles and scripts, and `h()` inserts text as text, so file contents cannot run as code.

## Not included

There is no map of the whole memory: people lose the thread in drawings with more than 50 to 100 points, so Connections shows one entry and its neighbors. There is no command palette: `Ctrl+K` goes to the filter of the Files page, which already lists every file. There is also no free color picker, and no rendered preview of Markdown. The sync settings have their own page, and the default vault is changed with `korsa config`.
