# Open-Mind

Map ideas as they take shape: build branches with XMind-style shortcuts, rearrange topics by dragging, and mark connections as you go.

<img src="./resources/image1.png" alt="Selected topic and properties panel in a Rainbow mind map" width="800">

## Start with a map

Right-click a folder or file in the Explorer and choose **New Mind Map...**, or run **Open-Mind: Create a new mind map** from the Command Palette. Open an existing `.openmind` file to edit it.

## Choose a layout

Choose a layout and theme from the toolbar. These screenshots show the three arrangements.

**Mind Map** — branches on both sides

![Mind Map layout with branches on both sides](./resources/readme-mindmap.png)

**Logic Chart** — branches to the right

![Logic Chart layout with branches to the right](./resources/readme-logic.png)

**Org Chart** — hierarchy from top to bottom

![Org Chart layout with topics arranged top to bottom](./resources/readme-org.png)

New maps use the **Rainbow** theme. **Classic**, **Business**, and **Dark** are also available. Layout and theme are saved with the map. Topics below the main topics are filled with a lighter shade of their parent topic's color, getting lighter at each level.

## Build and rearrange topics

Select a topic and press `Tab` to add a child, `Enter` to add a sibling, or `Ctrl+Enter` to insert a parent. The **+** buttons provide the same child and sibling actions.

Drag a topic onto another to make it a child; drop near an edge to place it before or after that topic. Drag topics to reorder them. Double-click the canvas to add an unconnected topic, or drag a topic sideways from its siblings (vertically in Org Chart) to detach it.

![A floating topic separated from the main map](./resources/readme-floating.png)

Use `Ctrl` or `Shift`+click, or drag across the canvas, to select multiple topics. Paste an indented outline or bullet list to create a branch. Edit topic text in the properties panel or press `F2`.

Copy an image (including a screenshot), select a topic and press `Ctrl+V` to embed it below the topic text, or click **Image** on the toolbar or the formatting bar to choose an image file (PNG, JPEG, WebP, GIF or BMP, up to 20 MB). Images are saved in the `.openmind` file, resized to at most 1024 pixels on the longest side and displayed proportionally. Pasting or inserting another image replaces it. Hover over the image and drag its lower-right handle to resize it proportionally (up to 1024 map pixels on the longest side). Press `Esc` to cancel the drag. The displayed size is saved without changing the stored PNG. Click the image to open a larger preview fitted to the editor, and close it with `Esc`, the close button, or a click outside the preview. Previewing does not change the saved size. Click the × in the upper-right corner to remove the image, or use the properties panel.

![A topic with an embedded chart image below its text](./resources/readme-image.png)

## Add notes and connections

Select topics and choose **Boundary** or **Summary**. A boundary also includes the selected topics' descendants. Annotations are created with starter text, so you can place them first and edit the text afterward.

For a **Relationship**, select two topics and click **Relationship**, or select one topic, click **Relationship**, then select the other topic. Click an annotation's text to edit it.

![Boundary around topics, summary, and relationship](./resources/readme-annotations.png)

Edit **Notes** in the properties panel. Add a **Label** or **Link** from the toolbar; links accept `http`, `https`, and `mailto` URLs. Click a topic's link mark (`L`), or `Alt`+click the topic, to open its link; edit the link from the toolbar. Search with `Ctrl+F` to find topic text, labels, and notes.

## Export and edit the file

Export from the toolbar as **PNG**, **SVG**, **draw.io SVG** (`.drawio.svg`), or **Markdown** (`.md`). The draw.io file keeps map elements editable in draw.io.

Markdown uses a title for the central topic, second-level headings for main topics, and nested lists for deeper topics. Notes, labels, links, and images are included. Boundaries and summaries become blockquotes referencing their target topics, and relationships become links under their source topics. Only referenced topics receive HTML anchors; renderers that disable HTML may not support those links. Floating topics have their own section and folded branches are included. Visual styling, positions, and image display sizes are not exported.

Embedded images are written as PNG files to `assets/<filename>` in the Markdown document's folder, with relative links in the document. Exporting again to the same file replaces images with the same name in that folder. Keep the Markdown file and its assets together.

Mind maps are JSON files. To edit one as text, choose **Reopen Editor With... > Text Editor**. The [JSON schema](./schema/mindmap.schema.json) provides validation and completion.

## Keyboard and mouse

On macOS, use `Cmd` in place of `Ctrl` where applicable.

| Action | Shortcut or gesture |
| --- | --- |
| Add child / sibling / parent | `Tab` / `Enter` / `Ctrl+Enter` |
| Edit / confirm / new line / cancel | `F2` / `Enter` / `Shift+Enter` / `Esc` |
| Delete topic and descendants / keep its children | `Delete` / `Ctrl+Delete` |
| Reorder siblings | `Alt+Up` / `Alt+Down`; in Org Chart, `Alt+Left` / `Alt+Right` |
| Fold / unfold selected topic | `-` / `+` |
| Search | `Ctrl+F` |
| Copy / cut / paste | `Ctrl+C` / `Ctrl+X` / `Ctrl+V` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Y` |
| Zoom in / out / reset | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Pan / zoom at pointer | Mouse wheel / `Ctrl`+mouse wheel |

Zoom buttons and `Ctrl+=` / `Ctrl+-` change scale in 5 percentage-point steps. Middle-button drag pans the map.

## Language and requirements

Set `openMind.language` to `auto` or choose `ja`, `en`, `zh-cn`, `ko`, `fr`, `de`, or `es`.

Requires VS Code 1.75 or later. Licensed under [MIT](./LICENSE.md).
