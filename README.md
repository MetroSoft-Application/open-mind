# Open-Mind

Open-Mind is a Visual Studio Code extension for editing mind maps in `.mindmap` files. Organize ideas with the keyboard or mouse, then save the map as a plain JSON file that can also be reviewed in a text editor.

<img src="./resources/image1.png" alt="Open-Mind editor showing a selected topic, properties panel, and Rainbow mind map" width="800">

## Get started

1. In the Explorer, right-click a folder or file and choose **New Mind Map...**. Enter a name; `.mindmap` is optional. You can also run **Open-Mind: Create a new mind map** from the Command Palette.
2. Open the new `.mindmap` file. Open-Mind opens it as a visual editor.
3. Select a topic and press `Tab` to add a subtopic, or `Enter` to add a sibling. Double-click the background to add a floating topic.
4. Save with the usual VS Code command. To inspect the JSON, right-click the editor tab and choose **Reopen Editor With... > Text Editor**.

Requires VS Code 1.75 or later. The interface is available in Japanese, English, Simplified Chinese, Korean, French, German, and Spanish. Set `openMind.language` to a language code or leave it at `auto` to follow VS Code.

## Choose a layout

Use the layout selector in the toolbar. These diagrams illustrate the three available arrangements; they are explanatory examples, not editor screenshots.

### Mind Map

Branches spread to both sides of the central topic. Use this layout to explore several areas at once.

![Illustration of the Mind Map layout, with topics on both sides](./resources/readme-mindmap.svg)

### Logic Chart

Branches proceed from left to right. Use it to show a sequence or breakdown in one direction.

![Illustration of the Logic Chart layout, with topics to the right](./resources/readme-logic.svg)

### Org Chart

Branches descend from the central topic. Use it for a hierarchy or organizational structure.

![Illustration of the Org Chart layout, with topics below the root](./resources/readme-org.svg)

Choose **Classic**, **Rainbow**, **Business**, or **Dark** in the theme selector. The layout and theme are stored with the map.

## Build and arrange topics

Select a topic to show its nearby **+** buttons. Add a subtopic or sibling there, or use the keyboard. The small format bar beside the last selected topic provides fill color, text color, notes, label, and link. The properties panel also edits the last selected topic and shows its ID and subtopic counts.

Drag a topic to reorder it or move it under another topic. Drag it away from its siblings to make it floating; drag a floating topic onto another topic to attach it. Double-clicking an empty area also creates a floating topic.

Drop onto the middle of another topic to make a subtopic. Drop near its edge to insert before or after it. In Mind Map, drop a main topic on a topic across the center to move the branch to that side. In Org Chart, sibling order runs left to right.

![Illustration of a floating idea kept separate from the main map](./resources/readme-floating.svg)

Select several topics with `Ctrl`+click or `Shift`+click, or drag across the background to select an area. Deletion, colors, folding, copying, and cutting can apply to multiple topics. Paste indented text or a bullet list to turn it into a topic hierarchy.

The properties panel edits only the topic selected last. When you paste several topics, they are added below that topic. Undo and redo use VS Code's standard commands.

## Add context and connections

Select topics and use **Boundary** to enclose a group, **Summary** to add a bracketed conclusion, or **Relationship** to connect exactly two topics. Each annotation appears immediately with temporary text; click it to replace the text or remove it. A boundary includes descendants of its selected topics.

![Illustration of a boundary, summary, and relationship](./resources/readme-annotations.svg)

Use **Label** for a short tag and **Notes** for longer details. Add a link with **Link**, then `Alt`+click its topic to open it. Links support `http://`, `https://`, and `mailto:`. Search looks through topic text, labels, and notes.

## Export a map

Open the export menu in the toolbar and choose a format:

| Format | Result |
| --- | --- |
| PNG | A bitmap image rendered at twice the map's resolution. |
| SVG | A scalable image of the visible map. |
| draw.io SVG (`.drawio.svg`) | A diagram that keeps topics, connectors, labels, boundaries, summaries, and relationships as editable draw.io shapes. Notes become tooltips and links remain clickable. |

The editor asks where to save the exported file. For a map to try, open [the sample mind map](./sample/sample.mindmap).

## Keyboard and mouse reference

On macOS, use `Cmd` in place of `Ctrl` where applicable. Hover over a toolbar button for its description and shortcut.

| Action | Shortcut or gesture |
| --- | --- |
| Subtopic / sibling after / sibling before | `Tab` or `Insert` / `Enter` / `Shift+Enter` |
| Parent topic / floating topic | `Ctrl+Enter` / double-click the background |
| Edit selected topic / append text | `F2` / `Space` or double-click |
| New line / confirm / cancel while editing | `Shift+Enter` / `Enter` / `Esc` |
| Delete a topic and its descendants | `Delete` or `Backspace` |
| Delete only a topic, keeping its descendants | `Ctrl+Delete` or `Ctrl+Backspace` |
| Move selection / select multiple | Arrow keys / `Ctrl`+click or `Shift`+click |
| Go to the central topic | `Ctrl+R` or `Ctrl+Home` |
| Select all / siblings / subtopics | `Ctrl+A` / `Ctrl+Shift+A` / `Ctrl+Alt+A` |
| Reorder siblings | `Alt+Up` / `Alt+Down`; also `Alt+Left` / `Alt+Right` in Org Chart |
| Fold / unfold / toggle | `-` / `+` / `Ctrl+/` |
| Fold / unfold everything below the selection | `/` / `*` |
| Search / notes | `Ctrl+F` / `F4` |
| Copy / cut / paste | `Ctrl+C` / `Ctrl+X` / `Ctrl+V` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Y` |
| Zoom in / out / actual size | `Ctrl+=` / `Ctrl+-` (5 percentage points per press) / `Ctrl+0`, or `Ctrl`+mouse wheel |
| Pan | Middle-button drag or mouse wheel |

The toolbar scrolls horizontally when the editor is narrow. The **+** buttons appear when exactly one topic is selected and you are not editing or dragging; press `Esc` to hide them until you select another topic.

## Settings

| Setting | Default | Values |
| --- | --- | --- |
| `openMind.language` | `auto` | `auto` follows VS Code; `ja`, `en`, `zh-cn`, `ko`, `fr`, `de`, and `es` select a language. Unsupported display languages fall back to English. Open editors update when this setting changes. |

## File format

`.mindmap` files are JSON. A small map looks like this:

```json
{
  "version": 1,
  "layout": "mindmap",
  "theme": "rainbow",
  "root": {
    "id": "n1",
    "text": "Project",
    "children": [{ "id": "n2", "text": "Plan", "children": [] }]
  },
  "floating": []
}
```

The `floating` array holds topics outside the main tree. Topics may also have notes, labels, links, and colors. Boundaries, summaries, and relationships refer to topic IDs. The included [JSON schema](./schema/mindmap.schema.json) provides completion and validation when you open a map as text. Older `markers` data is retained on save, although markers are no longer shown or edited.

## License

MIT. See [LICENSE.md](./LICENSE.md).
