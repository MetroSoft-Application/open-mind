# Open-Mind

Open-Mind is a VS Code extension for editing mind maps stored in `.mindmap` files. Its keyboard shortcuts and mouse actions follow XMind, so you can build a map without leaving the keyboard. The file stays plain JSON, so you can also review and edit it as text.

<img src="./resources/image1.png" alt="Open-Mind editing a mind map in the Rainbow theme" width="800">

## Features

- Add subtopics, sibling topics, and parent topics with XMind shortcuts or the **+** buttons shown beside the selected topic.
- Add floating topics anywhere on the map, and turn any topic into a floating topic by dragging it sideways away from its siblings.
- Edit each topic's text, notes, colors, folding, and position in the properties panel on the left.
- Choose from three layouts: mind map (both sides), logic chart (right), and org chart.
- Choose from four themes: Classic, Rainbow, Business, and Dark.
- Set fill and text colors, and write notes for each topic.
- Select several topics at once and delete, color, fold, or unfold them together.
- Drag a selection rectangle, then add boundaries, summaries, or a relationship between two selected topics.
- Add a label or external link to a topic, and search topic text, labels, and notes.
- Drag topics to change their parent or order.
- Copy topics as indented text, and paste indented text or bullet lists as topics.
- Export the map as PNG (2x resolution), SVG, or draw.io SVG (`.drawio.svg`). A draw.io SVG shows the same picture and can be edited in draw.io, with topics, connectors, labels, boundaries, summaries, and relationships as separate shapes; notes become tooltips (draw.io shows them on one line) and links stay clickable.
- Undo and redo with VS Code's standard commands.
- Use the editor in Japanese, English, Chinese (Simplified), Korean, French, German, or Spanish.

## Requirements

- Visual Studio Code 1.75 or later.

## Get started

1. In the Explorer, right-click a folder and choose **New Mind Map...**, then enter a name (the `.mindmap` extension is optional). If you right-click a file, the new map is created in the same folder. You can also run **Open-Mind: Create a new mind map** from the Command Palette and choose where to save the file.
2. To open an existing map, open any `*.mindmap` file. It opens in Open-Mind.
3. To view the file as text, right-click its editor tab and choose **Reopen Editor With... > Text Editor**.

## Keyboard shortcuts

The shortcuts follow XMind. On macOS, use `Cmd` instead of `Ctrl`.

The toolbar is a single 30-pixel row of buttons, each with an icon and a text label (zoom in and zoom out show icons only); hover over a button to see its description and, where available, its shortcut. When the editor is too narrow, labels of buttons with familiar icons (such as Undo and Delete) are hidden first; if the row still doesn't fit, scroll it horizontally. While topics are selected, a small format bar appears next to the topic you selected last (above, below, or to the right, so that it doesn't cover other topics) for fill color, text color, notes, label, and link. Fill and text colors apply to all selected topics.

| Action | Keys and mouse |
| --- | --- |
| Add a subtopic | `Tab`, `Insert`, or the **+** beside the selected topic |
| Add a sibling topic after / before | `Enter` / `Shift+Enter`, or the **+** below the selected topic (to the right in the org chart) |
| Insert a parent topic | `Ctrl+Enter`, or **Parent Topic** on the toolbar |
| Add a floating topic | Double-click the background, or **Floating Topic** on the toolbar |
| Reorder among siblings by dragging | Drag the topic up or down (left or right in the org chart) |
| Make a topic floating / move a floating topic | Drag it sideways away from its siblings (up or down in the org chart), or drag a floating topic anywhere |
| Attach a floating topic to the map | Drag it onto another topic |
| Edit text (select all) | `F2` |
| Edit text (append to the end) | `Space`, or double-click the topic |
| Edit text (replace) | Start typing (except `+`, `-`, `*`, and `/`, which fold and unfold) |
| New line / confirm / cancel while editing | `Shift+Enter` / `Enter` / `Esc` |
| Delete a topic and its subtopics | `Delete`, `Backspace` |
| Delete only the topic and keep its subtopics | `Ctrl+Delete`, `Ctrl+Backspace` |
| Unfold / fold | `+` / `-`, click the fold button, or `Ctrl+/` to toggle |
| Unfold all / fold all below the selection | `*` / `/` |
| Move the selection | Arrow keys |
| Go to the central topic | `Ctrl+R`, `Ctrl+Home` |
| Select several topics | `Ctrl`+click, `Shift`+click |
| Select an area | Drag the background (`Ctrl` / `Cmd`+drag adds to the selection) |
| Add or edit a boundary or summary | Select topics, then use **Boundary** or **Summary** on the toolbar |
| Add or edit a relationship | Select exactly two topics, then use **Relationship** on the toolbar |
| Edit a topic label or link | Select a topic, then use **Label** or **Link** on the toolbar; empty input removes the value |
| Remove an existing boundary, summary, or relationship | Select the same topics, reopen its dialog, then choose **Remove** |
| Open a topic link | `Alt`+click the topic |
| Search and select the next match | `Ctrl+F`, type a query, then `Enter` |
| Select all / siblings / subtopics | `Ctrl+A` / `Ctrl+Shift+A` / `Ctrl+Alt+A` |
| Open notes | `F4`, or **Notes** on the toolbar |
| Close or reopen the properties panel | **Close** in the panel header, or **Properties** on the toolbar |
| Reorder among siblings | `Alt+Up` / `Alt+Down` (also `Alt+Left` / `Alt+Right` in the org chart) |
| Copy / cut / paste | `Ctrl+C` / `Ctrl+X` / `Ctrl+V` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Y`, or the toolbar |
| Zoom in / zoom out / actual size | `Ctrl+=` / `Ctrl+-` / `Ctrl+0`, `Ctrl`+mouse wheel, or the toolbar |
| Pan | Middle-click (wheel click) and drag, or use the mouse wheel |
| Hide the **+** buttons | `Esc` (they appear again when you select another topic) |

- The **+** buttons appear when exactly one topic is selected and you are not editing or dragging.
- When several topics are selected, delete, copy, cut, colors, and folding apply to all of them. Paste adds the topics under the topic you selected last.
- Dragging a topic up or down (left or right in the org chart) reorders it among its siblings, even when you drop it in the gap between them or far above or below them. Dropped on a sibling, it goes before or after that sibling; it becomes the sibling's subtopic only when you drop it on the outer 30% of the sibling (the bottom 30% in the org chart).
- A topic becomes a floating topic only when you drag it sideways out of its siblings' column (up or down out of the row in the org chart). A topic without siblings stays where it is when dragged up or down.
- On other topics, drop on the middle to make a subtopic, or on the top or bottom edge (left or right edge in the org chart) to place it before or after that topic. In the mind map layout, to move a main topic to the other side of the central topic, drop it on a topic on that side.
- The properties panel edits only the topic you selected last, so you can maintain each topic individually. IDs, subtopic counts, and keys that the extension doesn't use are shown read-only.
- Pasted text indented with tabs or spaces becomes nested topics. Bullets such as `-`, `*`, `+`, and `1.` are removed.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `openMind.language` | `auto` | Language of the editor and its messages: `auto` (follow VS Code's display language), `ja`, `en`, `zh-cn`, `ko`, `fr`, `de`, or `es`. Languages that aren't supported fall back to English. Open editors switch language when you change this setting. |

## File format

A `.mindmap` file is JSON:

```json
{
  "version": 1,
  "layout": "mindmap",
  "theme": "classic",
  "root": {
    "id": "n1",
    "text": "Central topic",
    "children": [
      { "id": "n2", "text": "Main topic", "note": "Note", "style": { "fill": "#fff3bf" } }
    ]
  },
  "floating": [
    { "id": "n3", "text": "Floating topic", "position": { "x": -240, "y": 160 } }
  ]
}
```

`floating` holds floating topics. `position` is the left edge and vertical center of the topic, relative to the center of the central topic.

Existing `markers` fields are retained when opening and saving older maps, but the editor no longer displays or edits markers.

Topics can also have `label` and `link` fields. A link must start with `http://`, `https://`, or `mailto:`. Top-level `boundaries` and `summaries` contain an ID, a list of topic IDs, and text; `relationships` contain an ID, `from`, `to`, and text. A boundary automatically includes the descendants of its selected topics. The editor skips references to topics that are no longer visible.

The extension includes a JSON schema (`schema/mindmap.schema.json`), so completion and validation also work when you open the file as text.

## Development

The extension is written in TypeScript and bundled into `dist/` with esbuild. You need Node.js 22.12 or later and npm.

```powershell
npm install
npm run build
```

Press `F5` (**Open-Mind を実行**) to build the extension and open `sample/sample.mindmap` in an Extension Development Host. The **(watch)** configuration rebuilds on every save and writes source maps, so you can set breakpoints in `.ts` files. The default configuration minifies the output and writes no source maps.

| Command | Description |
| --- | --- |
| `npm run build` | Build `dist/extension.js` and `dist/webview.js`. |
| `npm run watch` | Rebuild on changes, with source maps and without minification. |
| `npm run check` | Type-check the extension host and webview code, check documentation comments in tracked source files, and check `CHANGELOG.md`. |
| `npm test` | Run the Vitest unit tests (`test/*.test.ts`). |
| `npm run test:extension` | Start VS Code and run the integration tests (`test/integration/`). The first run downloads VS Code into `.vscode-test/`. |
| `npm run package` | Type-check, test, and create `open-mind-0.1.0.vsix`. |

| Folder | Contents |
| --- | --- |
| `src/extension/` | Extension host code: custom editor, document sync, save, and image export. |
| `src/webview/` | Webview code: rendering, layout, and editing operations. |
| `src/shared/` | Document model and message types shared by both sides. |
| `media/` | Webview HTML and CSS. |

`.npmrc` sets `legacy-peer-deps=true` to work around an npm 10 error when it resolves Vitest's peer dependencies.

To install a packaged build, run **Extensions: Install from VSIX...** from the Command Palette and choose the `.vsix` file.

## License

MIT. See [LICENSE.md](LICENSE.md).
