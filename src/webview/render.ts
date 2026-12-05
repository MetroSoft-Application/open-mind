/**
 * @fileoverview 文書の確定（commit）と再描画（render）、トピック・接続線・注釈・選択枠・トピック追加ボタンの SVG 描画、画像の書き出し。
 *
 * 実行境界: Webview。配置は layout.ts が計算した state.layout を使い、このモジュールは DOM（SVG）への反映だけを行う。
 * 副作用: レイヤーの SVG を作り直し、Host へ edit・export・error を送る。
 * 不変条件: SVG の属性の順序は書き出しファイルの内容になるため変えない。利用者の入力は textContent と setAttribute だけで反映する。
 */
import { embedDrawioModel } from '../shared/drawio';
import { format } from '../shared/messages';
import { countDescendants, serializeDoc, type Topic, type TopicImage } from '../shared/model';
import { contrastText } from '../shared/themes';
import { summaryBracketGeometry } from './annotation-geometry';
import { clearRelationshipHover, positionAnnotationEditor, setRelationshipSource, updateRelationshipPreview } from './annotations';
import {
    $, canvasEl, consume, edgesLayer, isActivationKey, M, measureText, nodeElement, nodesLayer, overlayLayer, svg,
    vscode
} from './dom';
import { buildMindmapDrawioModel } from './drawio-export';
import { drawImageRemoveButton, drawImageResizeHandle, openImagePreview } from './images';
import {
    BOUNDARY_LABEL_OFFSET, BOUNDARY_PADDING, computeLayout, FONT_FAMILY, IMAGE_GAP, type NodeLayout,
    NOTE_ICON_SIZE, type Point, TOGGLE_RADIUS, TOPIC_LABEL_GAP, topicLabelFontSize
} from './layout';
import { updateNotePanel } from './panels';
import { select, selectedIds } from './selection';
import { ADD_BUTTON_RADIUS, routeCache, savedState, state, theme, view } from './state';
import { cancelEdit, finishEditing, positionEditor } from './text-editor';
import { updateToolbar } from './toolbar';
import { buildIndex, closestAncestor } from './topic-index';
import { applyTransform, fitView, positionContextBar } from './view';

/** 書き出し画像の余白（px）。 */
const EXPORT_MARGIN = 40;

/** 子トピック用ボタンとトピック・折りたたみトグルとの画面上の間隔（px）。 */
const ADD_BUTTON_GAP = 4;

/** 選択枠とトピックの間隔（px）。 */
const SELECTION_PAD = 4;

/** 初回描画で全体表示に合わせるか。保存済みの表示位置がある場合は合わせない。 */
let firstRender = !savedState.view;

/**
 * 変更を確定し、再描画して、内容が変わった場合のみ Host へ edit を送る。
 */
export function commit(): void {
    if (!state.doc) return;
    const text = serializeDoc(state.doc);
    render();
    if (text !== state.lastText) {
        state.lastText = text;
        vscode.postMessage({ type: 'edit', text });
    }
}

/**
 * 文書全体を再描画し、選択・ツールバー・メモ・編集欄を追従させる。
 * 選択中のトピックが折りたたみで非表示になった場合は、表示中の祖先を選択する。
 * 追加選択のうち削除・非表示になったものは選択から外し、主選択だけが消えた場合は残った追加選択の 1 つを主選択にする。
 */
export function render(): void {
    state.index = buildIndex(state.doc!);
    state.layout = computeLayout(state.doc!, state.index, theme(), measureText, state.imageResize, routeCache);
    if (state.selectedId && !state.layout.has(state.selectedId)) {
        state.selectedId = closestAncestor(state.index, state.selectedId, (e) => state.layout.has(e.node.id))?.node.id ?? null;
    }
    for (const id of [...state.extraSelected]) {
        if (!state.layout.has(id) || id === state.selectedId) state.extraSelected.delete(id);
    }
    if (!state.selectedId && state.extraSelected.size) {
        state.selectedId = state.extraSelected.values().next().value!;
        state.extraSelected.delete(state.selectedId);
    }
    canvasEl.style.background = theme().background;
    edgesLayer.textContent = '';
    nodesLayer.textContent = '';
    drawEdges(edgesLayer);
    drawAnnotations(edgesLayer, true);
    for (const info of state.layout.values()) drawNode(nodesLayer, info, false);
    if (state.relationshipSourceId && state.layout.has(state.relationshipSourceId)) {
        nodeElement(state.relationshipSourceId)?.classList.add('relationship-source');
    } else if (state.relationshipSourceId) {
        // 始点が削除または折りたたみで見えなくなったら、到達不能な作成モードを解除する
        setRelationshipSource(null);
    }
    if (firstRender) {
        firstRender = false;
        fitView(true);
    }
    applyTransform();
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
    if (state.annotationEditing) positionAnnotationEditor();
    if (state.editing) {
        if (!state.layout.has(state.editing.id)) cancelEdit();
        else positionEditor();
    }
}

/**
 * 表示中のすべての親子の接続線を描画する。
 * @param parentEl - 追加先。
 */
function drawEdges(parentEl: Element): void {
    for (const info of state.layout.values()) {
        for (const k of info.kids) {
            svg('path', {
                d: state.layout.edgePath(info, k), fill: 'none', stroke: k.colors.branch,
                'stroke-width': info.depth === 0 ? 2.5 : 1.5, 'stroke-linecap': 'round'
            }, parentEl);
        }
    }
}

/**
 * 囲み枠（起点の全子孫を含む）、要約、関連線を SVG に描く。操作画面のみクリック編集を有効にする。
 * 関連線は囲み枠・要約と区別できるよう、テーマの関連線専用の色で描く。
 * @param parentEl - 描画先。
 * @param interactive - true なら注釈をフォーカス可能な編集対象にする。
 */
function drawAnnotations(parentEl: Element, interactive = false): void {
    if (!state.doc) return;
    const color = theme().annotation;
    for (const item of state.doc.boundaries || []) {
        const b = state.layout.boundaryBoundsFor(item.topicIds);
        if (!b) continue;
        const topics = item.topicIds.map(topicAccessibleName).join(', ');
        const group = createAnnotationTarget(parentEl, 'boundary', item.id, `${M.toolbar.boundary}: ${item.text || topics}`, interactive);
        svg('rect', {
            class: 'boundary', x: b.x - BOUNDARY_PADDING, y: b.y - BOUNDARY_PADDING,
            width: b.w + BOUNDARY_PADDING * 2, height: b.h + BOUNDARY_PADDING * 2,
            rx: 14, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': '7 4',
            'pointer-events': interactive ? 'stroke' : 'none'
        }, group);
        if (item.text) drawAnnotationText(group, item.text, b.x, b.y - BOUNDARY_LABEL_OFFSET, color, 'start', interactive);
    }
    for (const item of state.doc.summaries || []) {
        const b = state.layout.boundsFor(item.topicIds);
        if (!b) continue;
        const bracket = summaryBracketGeometry(b);
        const topics = item.topicIds.map(topicAccessibleName).join(', ');
        const group = createAnnotationTarget(parentEl, 'summary', item.id, `${M.toolbar.summary}: ${item.text} (${topics})`, interactive);
        svg('path', {
            d: bracket.path, fill: 'none', stroke: color, 'stroke-width': 2, 'pointer-events': interactive ? 'stroke' : 'none'
        }, group);
        drawAnnotationText(group, item.text, bracket.labelX, b.y + b.h / 2, color, 'start', interactive);
    }
    const relationships = state.doc.relationships || [];
    const routes = state.layout.relationshipRoutes(relationships);
    const relationshipColor = theme().relationship;
    relationships.forEach((item, i) => {
        const route = routes[i];
        if (!route) return;
        const endpoints = `${topicAccessibleName(item.from)} - ${topicAccessibleName(item.to)}`;
        const group = createAnnotationTarget(parentEl, 'relationship', item.id,
            `${M.toolbar.relationship}: ${endpoints}${item.text ? ` (${item.text})` : ''}`, interactive);
        svg('path', {
            d: route.path, fill: 'none', stroke: relationshipColor, 'stroke-width': 2, 'stroke-dasharray': '4 3', 'pointer-events': 'none'
        }, group);
        if (interactive) {
            // 細い破線でもクリックしやすいよう、透明な太い線を当たり判定として重ねる
            svg('path', {
                d: route.path, fill: 'none', stroke: 'transparent', 'stroke-width': 6,
                'vector-effect': 'non-scaling-stroke', 'pointer-events': 'stroke'
            }, group);
        }
        if (item.text) drawAnnotationText(group, item.text, route.labelX, route.labelY, relationshipColor, route.labelAnchor, interactive);
    });
}

/**
 * 注釈のアクセシブル名に使うトピックの名前を返す。
 * @param id - トピック ID。
 * @returns 前後の空白を除いた本文。空または存在しない場合は ID。
 */
function topicAccessibleName(id: string): string {
    return state.index.get(id)?.node.text.trim() || id;
}

/**
 * 注釈の表示要素のグループを作る。操作画面ではキーボードとポインターから編集できるボタンにする。
 * @param parentEl - 追加先。
 * @param kind - 注釈の種類。
 * @param id - 注釈の ID。
 * @param label - アクセシブル名。
 * @param interactive - 操作画面なら true。書き出しでは属性を付けない。
 * @returns グループ要素。
 */
function createAnnotationTarget(parentEl: Element, kind: 'boundary' | 'summary' | 'relationship', id: string,
    label: string, interactive: boolean): SVGGElement {
    if (!interactive) return svg('g', { class: 'annotation-export' }, parentEl);
    return svg('g', {
        class: 'annotation-control', 'data-annotation-kind': kind, 'data-annotation-id': id, role: 'button', tabindex: 0, 'aria-label': label
    }, parentEl);
}

/**
 * 注釈の文言を HTML 解釈せず SVG テキストとして置く。
 * @param parentEl - 描画先。
 * @param value - SVG テキストとして表示する文言。
 * @param x - 文字の基準 X 座標。
 * @param y - 文字の中央の Y 座標。
 * @param color - 文字色。
 * @param anchor - x を文字列の左端・中央・右端のどれに合わせるか（SVG の text-anchor）。
 * @param interactive - true ならクリック編集できる文字として描く。
 */
function drawAnnotationText(parentEl: Element, value: string, x: number, y: number, color: string,
    anchor: 'start' | 'middle' | 'end', interactive: boolean): void {
    svg('text', {
        x, y, fill: color, 'font-size': 12, 'font-family': FONT_FAMILY,
        'text-anchor': anchor, 'dominant-baseline': 'central', 'pointer-events': interactive ? 'auto' : 'none',
        'data-annotation-text': interactive ? 'true' : null
    }, parentEl).textContent = value;
}

/**
 * トピックラベルを本文以上の大きさで、ノード上端から間隔を空けて描く。縁取りに背景色を使い、線と重なっても読めるようにする。
 * @param parentEl - トピックの SVG グループ。
 * @param info - ラベルを持つトピックの配置情報。
 * @param interactive - true なら表示中ラベルをクリック編集できるようにする。
 */
function drawTopicLabel(parentEl: Element, info: NodeLayout, interactive: boolean): void {
    const fontSize = topicLabelFontSize(info);
    svg('text', {
        class: interactive ? 'topic-label annotation-control' : 'topic-label',
        'data-annotation-kind': interactive ? 'label' : null,
        'data-annotation-id': interactive ? info.node.id : null,
        'data-annotation-text': interactive ? 'true' : null,
        role: interactive ? 'button' : null,
        tabindex: interactive ? 0 : null,
        'aria-label': interactive ? `${M.toolbar.label}: ${info.node.label} (${info.node.text})` : null,
        x: info.x + info.w / 2, y: info.y - TOPIC_LABEL_GAP - fontSize / 2,
        fill: info.colors.branch, stroke: theme().background, 'stroke-width': 3, 'stroke-linejoin': 'round', 'paint-order': 'stroke',
        'font-size': fontSize, 'font-weight': 600, 'font-family': FONT_FAMILY,
        'text-anchor': 'middle', 'dominant-baseline': 'central', 'pointer-events': interactive ? 'auto' : 'none'
    }, parentEl).textContent = info.node.label || '';
}

/**
 * メモアイコンを描画する。メモ本文はツールチップ（title）として表示する。
 * @param parentEl - 追加先。
 * @param x - 左端。
 * @param y - 上端。
 * @param s - 大きさ。
 * @param note - メモ本文。
 */
function drawNoteIcon(parentEl: Element, x: number, y: number, s: number, note: string): void {
    const g = svg('g', { class: 'note-icon' }, parentEl);
    svg('title', null, g).textContent = note;
    svg('rect', { x: x + 1, y: y + 0.5, width: s - 2, height: s - 1, rx: 1.5, fill: '#fff8c5', stroke: '#b59f3b', 'stroke-width': 1 }, g);
    for (let i = 0; i < 3; i++) {
        const ly = y + s * (0.3 + i * 0.2);
        svg('line', { x1: x + s * 0.28, y1: ly, x2: x + s * 0.72, y2: ly, stroke: '#b59f3b', 'stroke-width': 1 }, g);
    }
}

/**
 * Link マークの円形操作領域の半径を返す。画面上で最大 12 CSS px（直径 24）に保ち、近接するトピックや別の Link と重なる場合は
 * 余白に合わせて縮める。
 * @param info - Link を持つトピックの配置情報。
 * @returns 半径（マップ座標）。画面上で 2px 未満にはしない。
 */
function linkHitTargetRadius(info: NodeLayout): number {
    const markerX = info.x + info.w - 11;
    const markerY = info.y + 7;
    let nearestTopicGap = Infinity;
    let nearestLinkGap = Infinity;
    for (const other of state.layout.values()) {
        if (other.node.id === info.node.id) continue;
        const dx = Math.max(other.x - markerX, 0, markerX - (other.x + other.w));
        const dy = Math.max(other.y - markerY, 0, markerY - (other.y + other.h));
        nearestTopicGap = Math.min(nearestTopicGap, Math.hypot(dx, dy) * view.scale);
        if (other.node.link) {
            nearestLinkGap = Math.min(nearestLinkGap, Math.hypot(other.x + other.w - 11 - markerX, other.y + 7 - markerY) * view.scale);
        }
    }
    const radiusCss = Math.min(12, nearestTopicGap * 0.9, nearestLinkGap * 0.45);
    return Math.max(2, radiusCss) / view.scale;
}

/**
 * トピックを描画する。
 * @param parentEl - 追加先。
 * @param info - 配置情報。
 * @param exportMode - 書き出し用なら true。操作用の要素（画像の操作、Link の操作領域、折りたたみトグル）を描かない。
 * @returns トピックのグループ要素（data-id 付き）。
 */
function drawNode(parentEl: Element, info: NodeLayout, exportMode: boolean): SVGGElement {
    const node = info.node;
    const c = info.colors;
    const ls = info.ls;
    const g = svg('g', { class: 'node', 'data-id': node.id }, parentEl);
    svg('rect', {
        x: info.x, y: info.y, width: info.w, height: info.h, rx: ls.radius,
        fill: c.fill, stroke: c.stroke, 'stroke-width': c.stroke === 'none' ? 0 : 1.5
    }, g);
    const cx = info.x + ls.padX + Math.max(0, (info.w - ls.padX * 2 - info.contentW) / 2);
    const midY = info.imageH ? info.y + ls.padY + info.textRowH / 2 : info.y + info.h / 2;
    const text = svg('text', { fill: c.text, 'font-size': ls.fontSize, 'font-weight': ls.fontWeight, 'font-family': FONT_FAMILY }, g);
    let ly = midY - info.textH / 2 + info.lineH / 2;
    for (const line of info.lines) {
        svg('tspan', { x: cx, y: ly, 'dominant-baseline': 'central' }, text).textContent = line;
        ly += info.lineH;
    }
    if (node.image && info.imageH) drawNodeImage(g, info, node.image, exportMode);
    if (node.label) drawTopicLabel(g, info, !exportMode);
    if (node.link) drawLinkMark(g, info, node.link, exportMode);
    if (node.note) drawNoteIcon(g, cx + info.textW + 4, midY - NOTE_ICON_SIZE / 2, NOTE_ICON_SIZE, node.note);
    if (!exportMode && info.depth > 0 && node.children.length) drawToggle(g, info);
    return g;
}

/**
 * トピック内の画像を描く。操作画面では Enter / Space でプレビューを開けるようにし、削除ボタンとリサイズハンドルを置く。
 * @param g - トピックのグループ。
 * @param info - 配置情報。
 * @param image - 画像。
 * @param exportMode - 書き出し用なら true。
 */
function drawNodeImage(g: SVGGElement, info: NodeLayout, image: TopicImage, exportMode: boolean): void {
    const node = info.node;
    const imageX = info.x + (info.w - info.imageW) / 2;
    const imageY = info.y + info.ls.padY + info.textRowH + IMAGE_GAP;
    const imageGroup = svg('g', { class: exportMode ? null : 'topic-image' + (state.imageResize?.node === node ? ' resizing' : '') }, g);
    const imageEl = svg('image', {
        href: image.data, x: imageX, y: imageY,
        width: info.imageW, height: info.imageH, 'pointer-events': exportMode ? 'none' : 'all',
        class: exportMode ? null : 'topic-image-preview-target',
        role: exportMode ? null : 'button', tabindex: exportMode ? null : 0,
        'aria-label': exportMode ? null : M.props.previewImage
    }, imageGroup);
    if (exportMode) return;
    imageEl.addEventListener('keydown', (event) => {
        if (!isActivationKey(event)) return;
        consume(event);
        if (state.imageResize || state.pointer || !finishEditing()) return;
        select(node.id);
        openImagePreview(node.id);
    });
    drawImageRemoveButton(imageGroup, info, imageX, imageY);
    drawImageResizeHandle(imageGroup, info, imageX, imageY);
}

/**
 * リンクのツールチップと「L」の印を描く。操作画面では、画面倍率を打ち消した円形の操作領域を重ねる。
 * @param g - トピックのグループ。
 * @param info - 配置情報。
 * @param link - リンク先。
 * @param exportMode - 書き出し用なら true。
 */
function drawLinkMark(g: SVGGElement, info: NodeLayout, link: string, exportMode: boolean): void {
    svg('title', null, g).textContent = link;
    const linkMarkX = info.x + info.w - 11;
    const linkMarkY = info.y + 11;
    if (!exportMode) {
        svg('circle', {
            class: 'annotation-control link-edit-target',
            'data-annotation-kind': 'link', 'data-annotation-id': info.node.id,
            role: 'button', tabindex: 0, 'aria-label': `${M.toolbar.link}: ${info.node.text}`,
            cx: linkMarkX, cy: linkMarkY - 4, r: linkHitTargetRadius(info), 'stroke-width': 2 / view.scale,
            fill: 'transparent', stroke: 'transparent', 'pointer-events': 'all'
        }, g);
    }
    svg('text', {
        class: exportMode ? null : 'link-marker',
        'pointer-events': 'none', x: linkMarkX, y: linkMarkY,
        fill: info.colors.text, 'font-size': 10, 'font-family': FONT_FAMILY
    }, g).textContent = 'L';
}

/**
 * 折りたたみトグルを描く。展開中は「－」の円、折りたたみ中は子孫数のバッジにする。
 * @param g - トピックのグループ。
 * @param info - 子を持つトピックの配置情報。
 */
function drawToggle(g: SVGGElement, info: NodeLayout): void {
    const node = info.node;
    const branch = info.colors.branch;
    const p = state.layout.togglePosition(info);
    const tg = svg('g', { class: 'toggle' + (node.collapsed ? '' : ' expand'), 'data-toggle': node.id }, g);
    if (!node.collapsed) {
        svg('circle', { cx: p.x, cy: p.y, r: TOGGLE_RADIUS, fill: theme().background, stroke: branch, 'stroke-width': 1.2 }, tg);
        svg('line', { x1: p.x - 3.5, y1: p.y, x2: p.x + 3.5, y2: p.y, stroke: branch, 'stroke-width': 1.4 }, tg);
        return;
    }
    const rw = toggleWidth(node);
    const tx = state.doc!.layout === 'org' ? p.x - rw / 2 : (info.side > 0 ? p.x - TOGGLE_RADIUS : p.x + TOGGLE_RADIUS - rw);
    svg('rect', {
        x: tx, y: p.y - TOGGLE_RADIUS, width: rw, height: TOGGLE_RADIUS * 2, rx: TOGGLE_RADIUS,
        fill: theme().background, stroke: branch, 'stroke-width': 1.2
    }, tg);
    svg('text', {
        x: tx + rw / 2, y: p.y, fill: branch, 'font-size': 9, 'font-weight': 700, 'font-family': FONT_FAMILY,
        'text-anchor': 'middle', 'dominant-baseline': 'central'
    }, tg).textContent = collapsedBadgeLabel(node);
}

/**
 * 折りたたみバッジに表示する子孫数のラベルを返す。
 * @param node - 折りたたまれたトピック。
 * @returns 子孫数。100 以上は「99+」。
 */
function collapsedBadgeLabel(node: Topic): string {
    const n = countDescendants(node);
    return n > 99 ? '99+' : String(n);
}

/**
 * 折りたたみトグルの展開方向の幅を返す。トピック追加ボタンをトグルと重ならない位置に置くために使う。
 * @param node - 子を持つトピック。
 * @returns 展開中は円の直径、折りたたみ中はバッジの幅（px）。
 */
function toggleWidth(node: Topic): number {
    return node.collapsed ? Math.max(TOGGLE_RADIUS * 2, collapsedBadgeLabel(node).length * 6 + 6) : TOGGLE_RADIUS * 2;
}

/**
 * 選択中トピックの強調表示と選択枠を更新し、単一選択ならトピック追加ボタンを表示する。
 * 関連線モードで始点以外を選択している場合は、その中心へ仮線を引く。
 */
export function updateSelectionVisual(): void {
    overlayLayer.textContent = '';
    state.marqueeRect = null;
    state.relationshipPreviewLine = null;
    clearRelationshipHover();
    for (const el of nodesLayer.querySelectorAll('.node.selected')) el.classList.remove('selected');
    const ids = selectedIds();
    for (const id of ids) {
        const info = state.layout.get(id)!;
        nodeElement(id)?.classList.add('selected');
        svg('rect', {
            x: info.x - SELECTION_PAD, y: info.y - SELECTION_PAD,
            width: info.w + SELECTION_PAD * 2, height: info.h + SELECTION_PAD * 2,
            rx: info.ls.radius + 3, fill: 'none', stroke: theme().selection, 'stroke-width': 2, 'pointer-events': 'none'
        }, overlayLayer);
    }
    if (ids.length === 1) drawAddButtons(state.layout.get(ids[0])!);
    positionContextBar();
    const target = state.relationshipSourceId && state.selectedId && state.selectedId !== state.relationshipSourceId ? state.layout.get(state.selectedId) : undefined;
    if (target) {
        const rect = canvasEl.getBoundingClientRect();
        updateRelationshipPreview(rect.left + view.tx + (target.x + target.w / 2) * view.scale,
            rect.top + view.ty + (target.y + target.h / 2) * view.scale, state.selectedId);
    }
}

/**
 * トピック追加ボタンと書式バーを表示すべきかを判定する。
 * XMind と同じく、編集中・画像リサイズ中・ドラッグ中・Esc で隠した後は表示しない。
 * @returns 表示する場合は true。
 */
export function addButtonsVisible(): boolean {
    return !state.editing && !state.imageResize && !state.addButtonsHidden && !(state.pointer && state.pointer.mode === 'node' && state.pointer.dragging);
}

/**
 * 選択中のトピックにトピック追加ボタン（XMind の Add Topic Button）を描画する。
 * 子トピック用は展開方向の横（組織図では下）、兄弟トピック用はトピックの下の縁（組織図では右の縁）の上に置く。
 * 兄弟用を縁の上に置くのは、すぐ下（右）の兄弟トピックに重なってクリックを奪わないようにするため。
 * 中心トピックとフリートピックの最上位には兄弟がないため子トピック用だけを置く。折りたたみトグルがある場合はその外側に置く。
 * 初期の全体表示やズームで SVG 全体が縮んでも、ボタンは画面上で同じ大きさを保つ。
 * @param info - 選択中トピックの配置情報。
 */
function drawAddButtons(info: NodeLayout): void {
    if (!addButtonsVisible()) return;
    const radius = ADD_BUTTON_RADIUS / view.scale;
    const gap = ADD_BUTTON_GAP / view.scale;
    const toggleExtent = info.depth > 0 && info.node.children.length > 0 ? 1 + toggleWidth(info.node) : 0;
    let child: Point;
    let sibling: Point;
    if (state.doc!.layout === 'org') {
        child = { x: info.x + info.w / 2, y: info.y + info.h + toggleExtent + gap + radius };
        sibling = { x: info.x + info.w, y: info.y + info.h / 2 };
    } else {
        // 中心トピックは右側（ロジック図の展開方向、マインドマップで先に埋まる側）へ追加する
        const side = info.depth === 0 ? 1 : info.side;
        const edgeX = side > 0 ? info.x + info.w : info.x;
        child = { x: edgeX + side * (toggleExtent + gap + radius), y: info.y + info.h / 2 };
        sibling = { x: info.x + info.w / 2, y: info.y + info.h };
    }
    drawAddButton(child, 'child', M.addButton.child, radius);
    if (info.parentInfo) drawAddButton(sibling, 'sibling', M.addButton.sibling, radius);
}

/**
 * トピック追加ボタンを 1 つ描画する。クリックは svg の pointerdown で data-add を見て処理する。
 * @param p - ボタンの中心。
 * @param kind - child は子トピック、sibling は兄弟トピックを追加する。
 * @param label - ツールチップ。
 * @param radius - 現在の表示倍率を打ち消す文書座標上の半径。
 */
function drawAddButton(p: Point, kind: 'child' | 'sibling', label: string, radius: number): void {
    const color = theme().selection;
    const g = svg('g', { class: 'add-topic', 'data-add': kind }, overlayLayer);
    svg('title', null, g).textContent = label;
    svg('circle', { cx: p.x, cy: p.y, r: radius, fill: color, stroke: theme().background, 'stroke-width': 1.5 / view.scale }, g);
    const a = radius * 0.5;
    svg('path', {
        d: 'M' + (p.x - a) + ',' + p.y + ' H' + (p.x + a) + ' M' + p.x + ',' + (p.y - a) + ' V' + (p.y + a),
        stroke: contrastText(color), 'stroke-width': 1.8 / view.scale, 'stroke-linecap': 'round'
    }, g);
}

/**
 * 表示中のマインドマップを書き出し用の SVG にする。操作用の要素（選択枠・追加ボタン・折りたたみトグル）は含めない。
 * @returns SVG テキスト、画像の大きさ、画像の左上のマップ座標。
 */
function buildExportSvg(): { text: string; w: number; h: number; x: number; y: number } {
    const b = state.layout.bounds();
    const x = b.x - EXPORT_MARGIN;
    const y = b.y - EXPORT_MARGIN;
    const w = Math.ceil(b.w + EXPORT_MARGIN * 2);
    const h = Math.ceil(b.h + EXPORT_MARGIN * 2);
    const root = svg('svg', { width: w, height: h, viewBox: x + ' ' + y + ' ' + w + ' ' + h, version: '1.1' });
    svg('rect', { x, y, width: w, height: h, fill: theme().background }, root);
    drawEdges(svg('g', null, root));
    drawAnnotations(svg('g', null, root));
    const g = svg('g', null, root);
    for (const info of state.layout.values()) drawNode(g, info, true);
    return { text: new XMLSerializer().serializeToString(root), w, h, x, y };
}

/**
 * 画像を生成して Host へ書き出しを依頼する。PNG は SVG を 2 倍の解像度で Canvas に描いて作り、失敗した場合は Host へエラーを送る。
 * drawio は表示用の SVG に draw.io の図データを埋め込んだ `.drawio.svg` にする。
 * @param imageFormat - 画像形式。
 */
export function exportImage(imageFormat: 'png' | 'svg' | 'drawio'): void {
    if (!state.doc) return;
    const out = buildExportSvg();
    const xmlHeader = '<?xml version="1.0" encoding="UTF-8"?>\n';
    if (imageFormat === 'drawio') {
        const model = buildMindmapDrawioModel(state.layout, theme(), { x: out.x, y: out.y }, out);
        vscode.postMessage({ type: 'export', format: 'drawio', data: xmlHeader + embedDrawioModel(out.text, model) });
        return;
    }
    if (imageFormat === 'svg') {
        vscode.postMessage({ type: 'export', format: 'svg', data: xmlHeader + out.text });
        return;
    }
    const scale = 2;
    const img = new Image();
    img.onload = () => {
        try {
            const cv = document.createElement('canvas');
            cv.width = out.w * scale;
            cv.height = out.h * scale;
            const ctx = cv.getContext('2d')!;
            ctx.scale(scale, scale);
            ctx.drawImage(img, 0, 0, out.w, out.h);
            const dataUrl = cv.toDataURL('image/png');
            vscode.postMessage({ type: 'export', format: 'png', data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        } catch (err) {
            vscode.postMessage({ type: 'error', message: format(M.errors.pngFailedDetail, err) });
        }
    };
    img.onerror = () => vscode.postMessage({ type: 'error', message: M.errors.pngFailed });
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(out.text);
}
