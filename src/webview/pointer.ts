/**
 * @fileoverview キャンバス上のマウス・ポインター操作（選択、ダブルクリック編集、ドラッグによる移動とフリートピック化、範囲選択、パン、ホイール）。
 *
 * 実行境界: Webview。pointerdown でしきい値（DRAG_THRESHOLD）を超えて動かしたときだけドラッグとして扱い、ドロップ位置を drag-geometry.ts で判定する。
 * 不変条件: 中心トピックは移動しない。兄弟の上へのドロップは並べ替えを優先し、兄弟の列から離れたときだけフリートピックにする。
 */
import { editExistingAnnotation, finishRelationshipAt, setRelationshipSource, updateRelationshipPreview } from './annotations';
import { addChild, addSibling, createFloatingTopic, moveNode, moveToFloating, toggleCollapse } from './commands';
import { canvasEl, consume, ghostEl, isActivationKey, M, overlayLayer, svg, svgEl, vscode } from './dom';
import { siblingDropZone, siblingSlot } from './drag-geometry';
import { finishImageResize, openImagePreview, updateImageResize } from './images';
import { type NodeLayout, ORG_H_GAP, V_GAP } from './layout';
import { closePopovers, openNotePanel } from './panels';
import { updateSelectionVisual } from './render';
import { select, selectedIds, selectMany, toggleSelection } from './selection';
import { type AnnotationKind, type DropTarget, type MarqueePointer, NO_NODE_DOWN, state, theme, view } from './state';
import { finishEditing, startEdit } from './text-editor';
import { isCentral, isDescendantOrSelf } from './topic-index';
import { applyTransform, canvasSize, toWorld, zoomAt } from './view';

/** クリックとドラッグを区別する移動量（px）。 */
const DRAG_THRESHOLD = 5;

/** ダブルクリックとみなす間隔（ms）。pointerdown を preventDefault するため dblclick イベントは使わない。 */
const DOUBLE_CLICK_MS = 400;

/**
 * 兄弟の上に落としたとき、子にする領域の割合。兄弟の展開方向側の端（左右展開では外側、組織図では下側）のこの割合だけを子にし、
 * 残りは並べ替えにする。
 */
const SIBLING_CHILD_ZONE = 0.3;

/**
 * 兄弟の列とみなす範囲を、列の外側へ広げる幅（画面上の px）。少し横にずれても並べ替えのままにする。
 * 表示倍率に左右されないよう、判定ではマインドマップの座標へ換算（view.scale で割る）して使う。
 */
const SIBLING_BAND_MARGIN = 24;

/** 未記録の背景クリック。背景のダブルクリック判定を打ち切るときに代入する（変更しない共有値）。 */
const NO_BLANK_DOWN = Object.freeze({ time: 0, x: 0, y: 0 });

/** 直前に Link マークで開いたトピックと時刻。ダブルクリックで同じリンクを二重に開かないために使う。 */
let lastLinkOpen: { id: string | null; time: number } = { id: null, time: 0 };

/** 直前に背景を押した時刻と位置。背景のダブルクリック（フリートピックの作成）の判定に使う。 */
let lastBlankDown: { time: number; x: number; y: number } = NO_BLANK_DOWN;

/**
 * ドラッグ中の位置にあるドロップ先を探す。ドラッグ中のトピック自身と子孫は除く。
 * 中心トピックとフリートピックの最上位は常に子として扱う。
 * ドラッグ中のトピックの兄弟の上では並べ替えを優先し、展開方向側の端（SIBLING_CHILD_ZONE の割合）に落としたときだけ子にする
 * （上下に動かして入れ替える操作が、子への移動に化けないようにするため）。それ以外のトピックでは、端 25% なら兄弟として前後、
 * 中央なら子として扱う。
 * @param wx - マインドマップの X 座標。
 * @param wy - マインドマップの Y 座標。
 * @param dragId - ドラッグ中のトピック ID。
 * @returns ドロップ先。該当なしなら null。
 */
function findDropTarget(wx: number, wy: number, dragId: string): DropTarget | null {
    const dragParent = state.index.get(dragId)?.parent || null;
    const org = state.doc!.layout === 'org';
    const pad = 4;
    for (const info of state.layout.values()) {
        if (isDescendantOrSelf(state.index, dragId, info.node.id)) continue;
        if (wx < info.x - pad || wx > info.x + info.w + pad || wy < info.y - pad || wy > info.y + info.h + pad) continue;
        // 中心トピックとフリートピックの最上位は兄弟を持たないため、子としてだけ受け付ける
        if (!info.parentInfo) return { id: info.node.id, zone: 'child' };
        if (dragParent && info.parentInfo.node === dragParent) {
            // 兄弟の上: 並ぶ方向の前半・後半で前後に入れ、展開方向側の端だけ子にする
            const box = { id: info.node.id, x: info.x, y: info.y, w: info.w, h: info.h, side: info.side };
            return { id: info.node.id, zone: siblingDropZone(box, wx, wy, org, SIBLING_CHILD_ZONE) };
        }
        const rel = org ? (wx - info.x) / info.w : (wy - info.y) / info.h;
        return { id: info.node.id, zone: rel < 0.25 ? 'before' : rel > 0.75 ? 'after' : 'child' };
    }
    return null;
}

/**
 * トピックの上でないドロップ位置を、兄弟の間への並べ替えとして解釈する（判定は drag-geometry の siblingSlot）。
 * 左右展開では同じ側の兄弟の縦の列、組織図では横の行を「列」とし、列から横へ離れたときだけフリートピックにする。
 * マインドマップの主トピックは同じ側の兄弟だけを列にする。中心トピックとフリートピックの最上位は対象外。
 * @param wx - ドロップ位置の X 座標（マインドマップの座標）。
 * @param wy - ドロップ位置の Y 座標。
 * @param dragId - ドラッグ中のトピック ID。
 * @returns 兄弟の前後のドロップ先。列の範囲内だが兄弟がいなければ 'stay'（何もしない）。列の範囲外なら null（フリートピックにする）。
 */
function siblingSlotTarget(wx: number, wy: number, dragId: string): DropTarget | 'stay' | null {
    const entry = state.index.get(dragId);
    const self = state.layout.get(dragId);
    if (!entry || !entry.parent || !self) return null;
    const column = entry.parent.children
        .map((c) => state.layout.get(c.id))
        .filter((info): info is NodeLayout => !!info && info.side === self.side)
        .map((info) => ({ id: info.node.id, x: info.x, y: info.y, w: info.w, h: info.h, side: info.side }));
    return siblingSlot(column, dragId, wx, wy, state.doc!.layout === 'org', SIBLING_BAND_MARGIN / view.scale);
}

/**
 * ドロップ先の表示を更新する。子なら枠、兄弟なら挿入位置の線を描く。
 * @param target - ドロップ先。null なら表示を消す。
 */
function drawDropIndicator(target: DropTarget | null): void {
    for (const el of overlayLayer.querySelectorAll('.drop-indicator')) el.remove();
    if (!target) return;
    const info = state.layout.get(target.id)!;
    const color = theme().selection;
    if (target.zone === 'child') {
        svg('rect', {
            class: 'drop-indicator', x: info.x - 6, y: info.y - 6, width: info.w + 12, height: info.h + 12, rx: 6,
            fill: color, 'fill-opacity': 0.12, stroke: color, 'stroke-width': 2, 'stroke-dasharray': '5 3', 'pointer-events': 'none'
        }, overlayLayer);
        return;
    }
    let x1: number, y1: number, x2: number, y2: number;
    if (state.doc!.layout === 'org') {
        x1 = x2 = target.zone === 'before' ? info.x - ORG_H_GAP / 2 : info.x + info.w + ORG_H_GAP / 2;
        y1 = info.y - 4;
        y2 = info.y + info.h + 4;
    } else {
        y1 = y2 = target.zone === 'before' ? info.y - V_GAP / 2 : info.y + info.h + V_GAP / 2;
        x1 = info.x - 4;
        x2 = info.x + info.w + 4;
    }
    svg('line', {
        class: 'drop-indicator', x1, y1, x2, y2, stroke: color, 'stroke-width': 3, 'stroke-linecap': 'round', 'pointer-events': 'none'
    }, overlayLayer);
}

/**
 * 描画済みの注釈・Link マークを押したときの処理。Link マークはリンク先を開き（ダブルクリックの 2 回目は無視して二重に開かない）、
 * それ以外は表示位置でインライン編集を始める。Link の編集はツールバーの Link から行う。
 * @param annotationEl - data-annotation-kind を持つ要素。
 * @param target - 押された要素。
 * @param clientX - 押した画面 X 座標。
 */
function pressAnnotation(annotationEl: Element, target: Element, clientX: number): void {
    const kind = annotationEl.getAttribute('data-annotation-kind') as AnnotationKind;
    const id = annotationEl.getAttribute('data-annotation-id');
    const link = kind === 'link' ? state.index.get(id || '')?.node.link : undefined;
    if (link) {
        const now = Date.now();
        if (lastLinkOpen.id !== id || now - lastLinkOpen.time >= DOUBLE_CLICK_MS) vscode.postMessage({ type: 'openLink', url: link });
        lastLinkOpen = { id, time: now };
    } else if (id) {
        editExistingAnnotation(kind, id, target, clientX);
    }
}

/**
 * トピックを左ボタンで押したときの処理。Alt+クリックはリンクを開き、Ctrl / Shift+クリックは選択に追加・解除する（ドラッグしない）。
 * 同じトピックの 2 回目のクリックは末尾への追記で編集を始める（画像のクリックは除く）。それ以外は選択してドラッグを準備する。
 * @param e - ポインタイベント。
 * @param id - トピック ID。
 * @param target - 押された要素。
 */
function pressNode(e: PointerEvent, id: string, target: Element): void {
    const link = state.index.get(id)?.node.link;
    if (e.altKey && link) {
        vscode.postMessage({ type: 'openLink', url: link });
        return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
        state.lastNodeDown = NO_NODE_DOWN;
        toggleSelection(id);
        return;
    }
    const previewImage = !e.altKey && !!target.closest('.topic-image-preview-target');
    const now = Date.now();
    const doubleClick = !previewImage && state.lastNodeDown.id === id && now - state.lastNodeDown.time < DOUBLE_CLICK_MS &&
        Math.hypot(e.clientX - state.lastNodeDown.x, e.clientY - state.lastNodeDown.y) < DRAG_THRESHOLD;
    state.lastNodeDown = NO_NODE_DOWN;
    select(id);
    if (doubleClick) {
        startEdit(id, undefined, 'end');
        return;
    }
    if (target.closest('.note-icon')) openNotePanel();
    state.pointer = {
        mode: 'node', id, previewImage, startX: e.clientX, startY: e.clientY,
        dragging: false, target: null, stay: false, pointerId: e.pointerId
    };
    svgEl.setPointerCapture(e.pointerId);
}

/**
 * 背景を押したときの処理。中ボタンはパン、左ボタンのダブルクリックはフリートピックの作成、それ以外は範囲選択を準備する。
 * @param e - ポインタイベント。
 */
function pressBlank(e: PointerEvent): void {
    e.preventDefault();
    state.lastNodeDown = NO_NODE_DOWN;
    if (e.button === 1) {
        lastBlankDown = NO_BLANK_DOWN;
        state.pointer = { mode: 'pan', lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId };
        canvasEl.classList.add('panning');
        svgEl.setPointerCapture(e.pointerId);
        return;
    }
    const start = toWorld(e.clientX, e.clientY);
    const now = Date.now();
    if (now - lastBlankDown.time < DOUBLE_CLICK_MS && Math.hypot(e.clientX - lastBlankDown.x, e.clientY - lastBlankDown.y) < DRAG_THRESHOLD) {
        lastBlankDown = NO_BLANK_DOWN;
        createFloatingTopic(toWorld(e.clientX, e.clientY));
        return;
    }
    lastBlankDown = { time: now, x: e.clientX, y: e.clientY };
    state.pointer = {
        mode: 'marquee', start, end: start, startClientX: e.clientX, startClientY: e.clientY,
        dragging: false, pointerId: e.pointerId, additive: e.ctrlKey || e.metaKey
    };
    svgEl.setPointerCapture(e.pointerId);
}

/**
 * ポインタ操作を終了する。範囲選択は範囲内のトピックを選択し（背景の単クリックは選択解除）、ドラッグなしのクリックは
 * ダブルクリック判定用に記録し、ドラッグはドロップ先へ移動する。トピックの上でなくても兄弟の列の範囲内なら並べ替え
 * （兄弟がいなければ何もしない）にし、列から離れた場所に落としたときだけ、ドロップ位置のフリートピックにする。
 * @param e - ポインタイベント。Esc キーによる中断では null。
 * @param cancelled - 中断なら true。移動もクリック記録も行わない。
 */
export function endPointer(e: PointerEvent | null, cancelled: boolean): void {
    if (!state.pointer || (e && e.pointerId !== state.pointer.pointerId)) return;
    const p = state.pointer;
    state.pointer = null;
    canvasEl.classList.remove('panning');
    canvasEl.classList.remove('selecting-area');
    ghostEl.style.display = 'none';
    drawDropIndicator(null);
    if (e && svgEl.hasPointerCapture(e.pointerId)) svgEl.releasePointerCapture(e.pointerId);
    if (p.mode === 'marquee') {
        if (p.dragging) lastBlankDown = NO_BLANK_DOWN;
        if (!cancelled && p.dragging) {
            const x1 = Math.min(p.start.x, p.end.x), x2 = Math.max(p.start.x, p.end.x);
            const y1 = Math.min(p.start.y, p.end.y), y2 = Math.max(p.start.y, p.end.y);
            const hits = [...state.layout.values()]
                .filter((item) => item.x < x2 && item.x + item.w > x1 && item.y < y2 && item.y + item.h > y1)
                .map((item) => item.node.id);
            if (hits.length) selectMany(p.additive ? [...new Set([...selectedIds(), ...hits])] : hits);
            else if (!p.additive) select(null);
        } else if (!cancelled && !p.additive) {
            select(null);
        }
        updateSelectionVisual();
        return;
    }
    if (p.mode !== 'node') return;
    if (!cancelled && !p.dragging && e) {
        if (p.previewImage) {
            state.lastNodeDown = NO_NODE_DOWN;
            if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < DRAG_THRESHOLD) openImagePreview(p.id);
            return;
        }
        state.lastNodeDown = { id: p.id, time: Date.now(), x: e.clientX, y: e.clientY };
    }
    if (!p.dragging) return;
    if (!cancelled && p.target) {
        moveNode(p.id, p.target.id, p.target.zone);
    } else if (!cancelled && e && !p.stay) {
        // 兄弟の列から離れた場所へのドロップ: XMind と同じくフリートピックにする（フリートピックなら位置を変える）
        moveToFloating(p.id, toWorld(e.clientX, e.clientY));
    } else {
        // 移動しなかったドラッグでは再描画されないため、隠したトピック追加ボタンを戻す
        updateSelectionVisual();
    }
}

/**
 * 範囲選択の矩形を更新する。ドラッグ中は矩形の属性だけを更新し、文書と既存ノード表示は変更しない。
 * @param p - 選択開始点と現在点を持つポインター状態。
 */
function drawMarquee(p: MarqueePointer): void {
    if (!state.marqueeRect) {
        state.marqueeRect = svg('rect', {
            class: 'selection-marquee', fill: theme().selection, 'fill-opacity': 0.12, stroke: theme().selection, 'stroke-width': 1,
            'pointer-events': 'none'
        }, overlayLayer);
    }
    state.marqueeRect.setAttribute('x', String(Math.min(p.start.x, p.end.x)));
    state.marqueeRect.setAttribute('y', String(Math.min(p.start.y, p.end.y)));
    state.marqueeRect.setAttribute('width', String(Math.abs(p.end.x - p.start.x)));
    state.marqueeRect.setAttribute('height', String(Math.abs(p.end.y - p.start.y)));
}

/**
 * キャンバスのポインター・キー（注釈のボタン操作）・ホイールの操作を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installPointerHandlers(): void {
    svgEl.addEventListener('pointerdown',
        /**
         * キャンバス上の押下。追加ボタンなら子・兄弟の追加、トグルなら折りたたみ、関連線モード中のトピックなら接続先の決定、
         * 注釈なら編集、トピックなら選択と移動準備、背景なら範囲選択・パン・フリートピックの作成を行う。
         * @param e - ポインタイベント。
         */
        (e) => {
            if (state.imageResize || (e.button !== 0 && e.button !== 1)) return;
            closePopovers();
            if (!finishEditing()) {
                e.preventDefault();
                return;
            }
            canvasEl.focus();
            const target = e.target as Element;
            const left = e.button === 0;
            const addEl = target.closest('[data-add]');
            const toggleEl = target.closest('[data-toggle]');
            const nodeEl = target.closest('[data-id]');
            const annotationEl = target.closest('[data-annotation-kind]');
            if (left && (addEl || toggleEl || (state.relationshipSourceId && nodeEl) || annotationEl)) e.preventDefault();
            if (left && addEl) {
                state.lastNodeDown = NO_NODE_DOWN;
                if (addEl.getAttribute('data-add') === 'sibling') addSibling(false);
                else addChild();
            } else if (left && toggleEl) {
                toggleCollapse(toggleEl.getAttribute('data-toggle')!);
            } else if (left && state.relationshipSourceId && nodeEl) {
                finishRelationshipAt(nodeEl.getAttribute('data-id')!);
            } else if (left && annotationEl) {
                pressAnnotation(annotationEl, target, e.clientX);
            } else {
                if (state.relationshipSourceId && !nodeEl) setRelationshipSource(null);
                if (nodeEl && left) {
                    e.preventDefault();
                    pressNode(e, nodeEl.getAttribute('data-id')!, target);
                } else {
                    pressBlank(e);
                }
            }
        });
    svgEl.addEventListener('keydown',
        /**
         * SVG 注釈にフォーカスがあるときの Enter / Space。表示位置でインライン編集を開始し、Link マークではリンク先を開く。
         * @param e - キーイベント。
         */
        (e) => {
            if (!isActivationKey(e)) return;
            const target = (e.target as Element).closest('[data-annotation-kind]');
            const id = target?.getAttribute('data-annotation-id');
            if (!target || !id) return;
            consume(e);
            const kind = target.getAttribute('data-annotation-kind') as AnnotationKind;
            const link = kind === 'link' ? state.index.get(id)?.node.link : undefined;
            if (link) vscode.postMessage({ type: 'openLink', url: link });
            else editExistingAnnotation(kind, id, target);
        });
    svgEl.addEventListener('pointermove',
        /**
         * 画像リサイズ中は寸法を更新し、関連線モードでは仮線を更新する。パン中は表示位置を動かし、範囲選択はしきい値後に矩形を描き、
         * トピック押下中はしきい値後にドラッグを始めて移動先を表示する。中心トピックは移動できないため、左ドラッグでは位置を変えない。
         * @param e - ポインタイベント。
         */
        (e) => {
            if (state.imageResize) {
                updateImageResize(e);
                return;
            }
            if (state.relationshipSourceId) {
                const hoveredNode = (e.target as Element).closest<SVGGElement>('.node[data-id]');
                updateRelationshipPreview(e.clientX, e.clientY, hoveredNode?.getAttribute('data-id') || null);
            }
            if (!state.pointer || e.pointerId !== state.pointer.pointerId) return;
            if (state.pointer.mode === 'marquee') {
                if (!state.pointer.dragging && Math.hypot(e.clientX - state.pointer.startClientX, e.clientY - state.pointer.startClientY) < DRAG_THRESHOLD) return;
                state.pointer.dragging = true;
                canvasEl.classList.add('selecting-area');
                state.pointer.end = toWorld(e.clientX, e.clientY);
                drawMarquee(state.pointer);
                return;
            }
            if (state.pointer.mode === 'pan') {
                view.tx += e.clientX - state.pointer.lastX;
                view.ty += e.clientY - state.pointer.lastY;
                state.pointer.lastX = e.clientX;
                state.pointer.lastY = e.clientY;
                applyTransform();
                return;
            }
            if (!state.pointer.dragging) {
                if (Math.hypot(e.clientX - state.pointer.startX, e.clientY - state.pointer.startY) < DRAG_THRESHOLD) return;
                const info = state.index.get(state.pointer.id);
                if (!info || isCentral(info)) {
                    // 中心トピックは移動できない。左ボタン操作でキャンバスのパンへ切り替えない
                    state.pointer = null;
                    state.lastNodeDown = NO_NODE_DOWN;
                    if (svgEl.hasPointerCapture(e.pointerId)) svgEl.releasePointerCapture(e.pointerId);
                    return;
                }
                state.pointer.dragging = true;
                ghostEl.textContent = info.node.text || M.topics.empty;
                ghostEl.style.display = 'block';
                // ドラッグ中はトピック追加ボタンを隠す
                updateSelectionVisual();
            }
            const c = canvasSize();
            ghostEl.style.left = e.clientX - c.left + 12 + 'px';
            ghostEl.style.top = e.clientY - c.top + 12 + 'px';
            const w = toWorld(e.clientX, e.clientY);
            // トピックの上ならそのトピックへ。そうでなければ兄弟の列の範囲内かを調べ、範囲内なら並べ替え（兄弟がいなければ何もしない）
            const direct = findDropTarget(w.x, w.y, state.pointer.id);
            const slot = direct ? null : siblingSlotTarget(w.x, w.y, state.pointer.id);
            state.pointer.target = direct || (slot && slot !== 'stay' ? slot : null);
            state.pointer.stay = slot === 'stay';
            drawDropIndicator(state.pointer.target);
        });
    svgEl.addEventListener('pointerup', (e) => {
        if (state.imageResize?.pointerId === e.pointerId) {
            updateImageResize(e);
            finishImageResize(false);
        } else {
            endPointer(e, false);
        }
    });
    svgEl.addEventListener('pointercancel', (e) => {
        if (state.imageResize?.pointerId === e.pointerId) finishImageResize(true);
        else endPointer(e, true);
    });
    svgEl.addEventListener('lostpointercapture', (e) => {
        if (state.imageResize?.pointerId === e.pointerId) finishImageResize(true);
    });
    canvasEl.addEventListener('wheel',
        /**
         * Ctrl / Cmd 付きならポインタ位置を中心に拡大縮小し、それ以外はスクロール量だけ表示位置を動かす。
         * Shift 付きの縦スクロールは横方向として扱う。ページの既定スクロールを止めるため passive: false で登録する。
         * @param e - ホイールイベント。
         */
        (e) => {
            e.preventDefault();
            if (state.imageResize) return;
            if (e.ctrlKey || e.metaKey) {
                const c = canvasSize();
                const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? c.h : 1);
                zoomAt(Math.exp(-delta * 0.0008), e.clientX - c.left, e.clientY - c.top);
            } else {
                const k = e.deltaMode === 1 ? 16 : 1;
                const horizontal = e.shiftKey && !e.deltaX;
                view.tx -= (horizontal ? e.deltaY : e.deltaX) * k;
                view.ty -= (horizontal ? 0 : e.deltaY) * k;
                applyTransform();
            }
        }, { passive: false });
}
