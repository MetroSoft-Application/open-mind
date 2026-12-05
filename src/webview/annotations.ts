/**
 * @fileoverview 注釈（囲み枠・要約・関連線・ラベル・リンク）のキャンバス上での直接編集と、関連線モード（接続先を選んで関連線を作る）。
 *
 * 実行境界: Webview。表示中の文字の位置に一行入力欄を重ね、Enter またはフォーカス移動で保存し、Esc で取り消す。
 * 不変条件: 新規の囲み枠・要約・関連線は種類名を仮の文言として即時保存する。不正なリンクは保存せずエラーを Host へ送る。
 */
import { genId, isSafeLink, type MapAnnotation, type MapRelationship } from '../shared/model';
import { summaryBracketGeometry } from './annotation-geometry';
import {
    $, annotationEditorEl, annotationRemoveEl, canvasEl, clamp, consume, isSaveKey, M, measureText, nodeElement,
    nodesLayer, overlayLayer, svg, vscode
} from './dom';
import { BOUNDARY_LABEL_OFFSET, FONT_FAMILY, TOPIC_LABEL_GAP, topicLabelFontSize } from './layout';
import { commit } from './render';
import { selected, selectedIds, selectMany } from './selection';
import { type AnnotationEditorAnchor, type AnnotationKind, state, theme, view } from './state';
import { finishEditing, requestSave } from './text-editor';
import { updateToolbar } from './toolbar';
import { type IndexEntry } from './topic-index';
import { canvasSize, toWorld } from './view';

/**
 * 注釈入力欄を既存の表示位置に重ね、クリック位置へカーソルを置く。
 * @param title - 入力欄のアクセシブル名。
 * @param initial - 編集開始時の文言。
 * @param anchor - マップ上の入力位置と既存 SVG テキスト。
 * @param save - Enter またはフォーカス移動時の保存処理。拒否する場合は false を返す。
 * @param remove - 既存項目を削除する処理。削除できない場合は省略する。
 * @param clickX - ポインター操作ならクリックした画面 X 座標。
 */
function editAnnotation(title: string, initial: string, anchor: AnnotationEditorAnchor,
    save: (text: string) => boolean, remove?: () => void, clickX?: number): void {
    if (!finishEditing()) return;
    state.annotationEditing = { ...anchor, save, remove: remove || null };
    annotationEditorEl.value = initial;
    annotationEditorEl.setAttribute('aria-label', title);
    annotationEditorEl.hidden = false;
    annotationRemoveEl.hidden = !remove;
    annotationRemoveEl.setAttribute('aria-label', M.dialog.remove);
    positionAnnotationEditor();
    annotationEditorEl.focus();
    const caret = anchor.textTarget && typeof clickX === 'number' ? annotationCaretOffset(initial, anchor.textTarget, clickX) : initial.length;
    annotationEditorEl.setSelectionRange(caret, caret);
}

/**
 * SVG テキストの表示幅とクリック位置から入力カーソルの位置を求める。文字の中央より左なら前、右なら後に置く。
 * @param value - 文言。
 * @param target - 表示中の SVG テキスト。
 * @param clientX - クリックした画面 X 座標。
 * @returns UTF-16 のオフセット。
 */
function annotationCaretOffset(value: string, target: SVGTextElement, clientX: number): number {
    const rect = target.getBoundingClientRect();
    const style = window.getComputedStyle(target);
    const font = `${style.fontWeight || '400'} ${(Number.parseFloat(style.fontSize) || 12) * view.scale}px ${style.fontFamily || FONT_FAMILY}`;
    const x = clamp(clientX - rect.left, 0, rect.width);
    let prefix = '';
    let offset = 0;
    let previousWidth = 0;
    for (const character of Array.from(value)) {
        prefix += character;
        const nextWidth = measureText(prefix, font);
        if (x < (previousWidth + nextWidth) / 2) return offset;
        offset += character.length;
        previousWidth = nextWidth;
    }
    return value.length;
}

/**
 * 注釈欄と削除ボタンを表示位置に置く。既存の SVG テキストが表示中ならその矩形に重ね、
 * 再描画で切り離された場合や新規項目では保存済みのマップ座標を使う。キャンバスの外へは出さない。
 */
export function positionAnnotationEditor(): void {
    const current = state.annotationEditing;
    if (!current) return;
    const c = canvasSize();
    const zoom = view.scale;
    const target = current.textTarget?.isConnected ? current.textTarget : null;
    const rect = target?.getBoundingClientRect();
    const style = target ? window.getComputedStyle(target) : null;
    const fontSize = (Number.parseFloat(style?.fontSize || '') || 12) * zoom;
    const font = `${style?.fontWeight || '400'} ${fontSize}px ${style?.fontFamily || FONT_FAMILY}`;
    annotationEditorEl.style.font = font;
    const textWidth = measureText(annotationEditorEl.value, font);
    let left: number;
    let top: number;
    let width: number;
    let height: number;
    if (rect && rect.width > 0 && rect.height > 0) {
        width = Math.max(rect.width + 8, Math.min(360, textWidth + 18));
        left = current.align === 'middle' ? rect.left - c.left + rect.width / 2 - width / 2 : rect.left - c.left - 4;
        top = rect.top - c.top - 3;
        height = Math.max(22, rect.height + 6);
    } else {
        width = Math.max(100, Math.min(360, textWidth + 22));
        height = Math.max(22, fontSize + 8);
        left = view.tx + current.point.x * zoom - (current.align === 'middle' ? width / 2 : 0);
        top = view.ty + current.point.y * zoom - height / 2;
    }
    annotationEditorEl.style.textAlign = current.align === 'middle' ? 'center' : 'left';
    width = Math.min(width, Math.max(48, c.w - 8));
    left = clamp(left, 4, Math.max(4, c.w - width - 4));
    top = clamp(top, 4, Math.max(4, c.h - height - 4));
    annotationEditorEl.style.left = `${left}px`;
    annotationEditorEl.style.top = `${top}px`;
    annotationEditorEl.style.width = `${width}px`;
    annotationEditorEl.style.height = `${height}px`;
    if (!annotationRemoveEl.hidden) {
        const removeWidth = annotationRemoveEl.offsetWidth || 52;
        let removeLeft = left + width + 4;
        if (removeLeft + removeWidth > c.w - 4) removeLeft = Math.max(4, left - removeWidth - 4);
        annotationRemoveEl.style.left = `${removeLeft}px`;
        annotationRemoveEl.style.top = `${top}px`;
    }
}

/**
 * 注釈の入力欄と削除ボタンを閉じる。
 */
function closeAnnotationEditor(): void {
    state.annotationEditing = null;
    annotationEditorEl.hidden = true;
    annotationRemoveEl.hidden = true;
}

/**
 * 入力内容を保存する。検証失敗時は入力欄を維持する。
 * @param restoreCanvasFocus - true ならキャンバスへフォーカスを戻し、false なら現在の移動先を保つ。
 * @returns 保存した（または入力中でなかった）場合は true。
 */
export function commitAnnotationEdit(restoreCanvasFocus = true): boolean {
    const current = state.annotationEditing;
    if (!current) return true;
    if (!current.save(annotationEditorEl.value.trim())) {
        annotationEditorEl.focus();
        return false;
    }
    closeAnnotationEditor();
    if (restoreCanvasFocus) canvasEl.focus();
    return true;
}

/**
 * 入力中の変更を破棄して、キャンバスへ戻る。
 */
function cancelAnnotationEdit(): void {
    if (!state.annotationEditing) return;
    closeAnnotationEditor();
    canvasEl.focus();
}

/**
 * 入力中の既存注釈を削除し、キャンバスへ戻る。
 */
function removeAnnotationEdit(): void {
    const remove = state.annotationEditing?.remove;
    if (!remove) return;
    closeAnnotationEditor();
    remove();
    canvasEl.focus();
}

/**
 * 注釈の入力欄・削除ボタンからフォーカスが外れたら、次のタスクで入力を保存する。
 * 入力欄と削除ボタンの間の移動では保存しない。blur 時点と別の入力が始まっていれば何もしない。
 */
function commitAnnotationOnBlur(): void {
    const token = state.annotationEditing;
    setTimeout(() => {
        if (token && state.annotationEditing === token && document.activeElement !== annotationEditorEl &&
            document.activeElement !== annotationRemoveEl) commitAnnotationEdit(false);
    }, 0);
}

/**
 * 囲み枠・要約を選択集合へ付ける。新規項目は種類名を仮の文言として即時保存し、既存項目は編集欄を開く。
 * 同じトピック集合に既存の項目があれば、それを編集する。
 * @param kind - 保存先の囲み枠または要約の配列。
 * @param existing - クリックされた既存項目。省略時は現在の選択集合を対象にする。
 * @param target - クリックされた要素。既存文言の位置にカーソルを置くために使う。
 * @param clickX - クリックした画面 X 座標。
 */
export function editGroupAnnotation(kind: 'boundaries' | 'summaries', existing?: MapAnnotation, target?: Element, clickX?: number): void {
    if (!state.doc || !finishEditing()) return;
    const ids = existing ? existing.topicIds : selectedIds();
    if (!ids.length) return;
    const list = state.doc[kind] || [];
    const same = existing || list.find((item) => item.topicIds.length === ids.length && item.topicIds.every((id) => ids.includes(id)));
    const anchor = groupAnnotationAnchor(kind, ids);
    if (!anchor) return;
    const title = kind === 'boundaries' ? M.toolbar.boundary : M.toolbar.summary;
    if (!same) {
        (state.doc[kind] || (state.doc[kind] = [])).push({ id: genId(), topicIds: ids, text: title });
        commit();
        return;
    }
    anchor.textTarget = annotationTextTarget(target, kind);
    editAnnotation(title, same.text, anchor, (text) => {
        same.text = text;
        commit();
        return true;
    }, () => {
        state.doc![kind] = list.filter((item) => item !== same);
        commit();
    }, clickX);
}

/**
 * 2 トピック間の関連線を作成または編集する。新規項目は種類名を仮の文言として即時保存し、既存項目は編集欄を開く。
 * 向きを問わず同じ 2 トピックを結ぶ既存の線があれば、それを編集する。
 * @param ids - 接続する 2 つのトピック ID。省略時は選択中の 2 トピックを使う。
 * @param existing - クリックされた既存の関連線。
 * @param target - クリックされた要素。
 * @param clickX - クリックした画面 X 座標。
 */
function editRelationship(ids = selectedIds(), existing?: MapRelationship, target?: Element, clickX?: number): void {
    if (!state.doc || !finishEditing() || ids.length !== 2) return;
    const list = state.doc.relationships || [];
    const same = existing || list.find((item) => item.from === ids[0] && item.to === ids[1] || item.from === ids[1] && item.to === ids[0]);
    const anchor = relationshipAnnotationAnchor(ids, same);
    if (!anchor) return;
    if (!same) {
        (state.doc.relationships || (state.doc.relationships = [])).push({ id: genId(), from: ids[0], to: ids[1], text: M.toolbar.relationship });
        commit();
        return;
    }
    anchor.textTarget = annotationTextTarget(target, 'relationship');
    editAnnotation(M.toolbar.relationship, same.text, anchor, (text) => {
        same.text = text;
        commit();
        return true;
    }, () => {
        state.doc!.relationships = list.filter((item) => item !== same);
        commit();
    }, clickX);
}

/**
 * トピックのラベルまたはリンクを編集する。空欄を保存すると属性を削除し、不正なリンクはエラーを表示して入力欄を維持する。
 * @param kind - 編集するトピック属性。
 * @param topicId - クリックされたトピック ID。省略時は主選択を使う。
 * @param target - クリックされた要素。
 * @param clickX - クリックした画面 X 座標。
 */
export function editTopicDetail(kind: 'label' | 'link', topicId?: string, target?: Element, clickX?: number): void {
    const entry = topicId ? state.index.get(topicId) || null : selected();
    if (!entry) return;
    const anchor = topicDetailAnchor(kind, entry);
    if (!anchor) return;
    anchor.textTarget = annotationTextTarget(target, kind);
    editAnnotation(M.toolbar[kind], entry.node[kind] || '', anchor, (text) => {
        if (kind === 'link' && text && !isSafeLink(text)) {
            vscode.postMessage({ type: 'error', message: M.errors.invalidLink });
            return false;
        }
        if (text) entry.node[kind] = text;
        else delete entry.node[kind];
        commit();
        return true;
    }, entry.node[kind] ? () => {
        delete entry.node[kind];
        commit();
    } : undefined, clickX);
}

/**
 * 囲み枠・要約の入力欄を置く位置を返す。囲み枠はラベルの位置、要約は括弧の右のラベルの位置。
 * @param kind - 囲み枠または要約。
 * @param ids - 対象トピック ID。
 * @returns 位置。対象が表示されていなければ null。
 */
function groupAnnotationAnchor(kind: 'boundaries' | 'summaries', ids: string[]): AnnotationEditorAnchor | null {
    const bounds = kind === 'boundaries' ? state.layout.boundaryBoundsFor(ids) : state.layout.boundsFor(ids);
    if (!bounds) return null;
    if (kind === 'boundaries') return { point: { x: bounds.x, y: bounds.y - BOUNDARY_LABEL_OFFSET }, align: 'start', textTarget: null };
    return { point: { x: summaryBracketGeometry(bounds).labelX, y: bounds.y + bounds.h / 2 }, align: 'start', textTarget: null };
}

/**
 * 関連線の現在のラベル位置、または作成予定の線のラベル位置を返す。
 * 左の縁から出す経路のラベルは右端揃えのため、その場合の編集欄は中央揃えで線の近くに出す。
 * @param ids - 接続する 2 つのトピック ID。
 * @param existing - 既存の関連線。
 * @returns 位置。経路を求められなければ null。
 */
function relationshipAnnotationAnchor(ids: string[], existing?: MapRelationship): AnnotationEditorAnchor | null {
    if (!state.doc || ids.length !== 2) return null;
    const list = state.doc.relationships || [];
    const items = existing ? list : [...list, { id: 'annotation-draft', from: ids[0], to: ids[1], text: '' }];
    const route = state.layout.relationshipRoutes(items)[existing ? list.indexOf(existing) : items.length - 1];
    if (!route) return null;
    return { point: { x: route.labelX, y: route.labelY }, align: route.labelAnchor === 'start' ? 'start' : 'middle', textTarget: null };
}

/**
 * トピックのラベル位置、または他の注釈と重なりにくいリンク入力位置（トピックの右）を返す。
 * @param kind - ラベルまたはリンク。
 * @param entry - 対象のトピック。
 * @returns 位置。トピックが表示されていなければ null。
 */
function topicDetailAnchor(kind: 'label' | 'link', entry: IndexEntry): AnnotationEditorAnchor | null {
    const info = state.layout.get(entry.node.id);
    if (!info) return null;
    if (kind === 'label') {
        const point = { x: info.x + info.w / 2, y: info.y - TOPIC_LABEL_GAP - topicLabelFontSize(info) / 2 };
        return { point, align: 'middle', textTarget: null };
    }
    return { point: { x: info.x + info.w + 8, y: info.y + info.h / 2 }, align: 'start', textTarget: null };
}

/**
 * クリック対象に含まれる既存注釈の SVG テキストを返す。リンクの記号は URL の入力位置ではないため対象外。
 * @param target - クリックされた要素。
 * @param kind - 注釈の種類。
 * @returns SVG テキスト。なければ null。
 */
function annotationTextTarget(target: Element | undefined, kind: string): SVGTextElement | null {
    if (!target || kind === 'link') return null;
    const text = target.matches('[data-annotation-text]') ? target :
        target.closest('[data-annotation-kind]')?.querySelector('[data-annotation-text]');
    return text instanceof SVGTextElement ? text : null;
}

/**
 * 描画された注釈をクリックまたはキーボードで開き、同じ項目を表示位置で編集・削除する。
 * @param kind - 注釈の種類。
 * @param id - 注釈の ID（ラベル・リンクではトピック ID）。
 * @param target - 操作された要素。
 * @param clickX - クリックした画面 X 座標。
 */
export function editExistingAnnotation(kind: AnnotationKind, id: string, target?: Element, clickX?: number): void {
    if (!state.doc) return;
    if (kind === 'label' || kind === 'link') {
        editTopicDetail(kind, id, target, clickX);
    } else if (kind === 'relationship') {
        const item = state.doc.relationships?.find((entry) => entry.id === id);
        if (item) editRelationship([item.from, item.to], item, target, clickX);
    } else {
        const collection = kind === 'boundary' ? 'boundaries' : 'summaries';
        const item = state.doc[collection]?.find((entry) => entry.id === id);
        if (item) editGroupAnnotation(collection, item, target, clickX);
    }
}

/**
 * 関連線モードの始点を設定し、押下状態とキャンバス操作状態へ反映する。
 * @param id - 始点のトピック ID。null ならモードを終了する。
 */
export function setRelationshipSource(id: string | null): void {
    clearRelationshipPreview();
    for (const el of nodesLayer.querySelectorAll('.node.relationship-source')) el.classList.remove('relationship-source');
    state.relationshipSourceId = id;
    $('btn-relationship').setAttribute('aria-pressed', String(id !== null));
    canvasEl.classList.toggle('relationship-mode', id !== null);
    if (id) nodeElement(id)?.classList.add('relationship-source');
    updateToolbar();
}

/**
 * 関連線モードの仮線（始点トピックの縁からポインターまで）を更新し、始点以外のホバー中トピックを終点候補として強調する。
 * @param clientX - ポインターの画面 X 座標。
 * @param clientY - ポインターの画面 Y 座標。
 * @param targetId - ホバー中のトピック ID。
 */
export function updateRelationshipPreview(clientX: number, clientY: number, targetId: string | null): void {
    const source = state.relationshipSourceId ? state.layout.get(state.relationshipSourceId) : undefined;
    if (!source) return;
    const dash = `${6 / view.scale} ${4 / view.scale}`;
    if (!state.relationshipPreviewLine || state.relationshipPreviewLine.parentNode !== overlayLayer) {
        state.relationshipPreviewLine = svg('path', {
            class: 'relationship-preview', fill: 'none', stroke: theme().selection, 'stroke-linecap': 'round',
            'stroke-width': 2 / view.scale, 'stroke-dasharray': dash, 'pointer-events': 'none'
        }, overlayLayer);
    }
    const centerX = source.x + source.w / 2;
    const centerY = source.y + source.h / 2;
    const end = toWorld(clientX, clientY);
    const dx = end.x - centerX;
    const dy = end.y - centerY;
    const edgeScale = Math.min(dx === 0 ? Infinity : source.w / 2 / Math.abs(dx), dy === 0 ? Infinity : source.h / 2 / Math.abs(dy));
    const offset = Number.isFinite(edgeScale) ? edgeScale : 0;
    state.relationshipPreviewLine.setAttribute('d', `M${centerX + dx * offset},${centerY + dy * offset} L${end.x},${end.y}`);
    state.relationshipPreviewLine.setAttribute('stroke-width', String(2 / view.scale));
    state.relationshipPreviewLine.setAttribute('stroke-dasharray', dash);
    const candidateId = targetId && targetId !== state.relationshipSourceId ? targetId : null;
    if (state.relationshipHoverId !== candidateId) {
        clearRelationshipHover();
        if (candidateId) {
            nodeElement(candidateId)?.classList.add('relationship-target');
            state.relationshipHoverId = candidateId;
        }
    }
}

/**
 * 関連線の終点候補に付けたホバー強調を解除する。
 */
export function clearRelationshipHover(): void {
    if (!state.relationshipHoverId) return;
    nodeElement(state.relationshipHoverId)?.classList.remove('relationship-target');
    state.relationshipHoverId = null;
}

/**
 * 関連線モードの仮線と終点強調を破棄する。
 */
function clearRelationshipPreview(): void {
    state.relationshipPreviewLine?.remove();
    state.relationshipPreviewLine = null;
    clearRelationshipHover();
}

/**
 * 関連線コマンド。モード中なら終了し、単一選択なら接続先待ちにし、2 件選択なら関連線を作成または既存の編集欄を開く。
 */
export function startOrEditRelationship(): void {
    if (state.relationshipSourceId) {
        setRelationshipSource(null);
        return;
    }
    const ids = selectedIds();
    if (ids.length === 1) {
        setRelationshipSource(ids[0]);
        canvasEl.focus();
    } else if (ids.length === 2) {
        editRelationship(ids);
    }
}

/**
 * 関連線モード中に接続先を選んだとき、関連線を作成または既存の編集欄を開いてモードを終了する。
 * @param targetId - 接続先のトピック ID。始点と同じなら何も作らない。
 */
export function finishRelationshipAt(targetId: string): void {
    const sourceId = state.relationshipSourceId;
    setRelationshipSource(null);
    if (!sourceId || sourceId === targetId) return;
    selectMany([sourceId, targetId]);
    editRelationship([sourceId, targetId]);
}

/**
 * 注釈の入力欄と削除ボタンの操作を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installAnnotationEditorHandlers(): void {
    annotationEditorEl.addEventListener('input', positionAnnotationEditor);
    annotationEditorEl.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) return;
        if (isSaveKey(event)) {
            event.preventDefault();
            requestSave();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            commitAnnotationEdit();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelAnnotationEdit();
        }
    });
    annotationEditorEl.addEventListener('blur', commitAnnotationOnBlur);
    annotationRemoveEl.addEventListener('pointerdown', consume);
    annotationRemoveEl.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (isSaveKey(event)) {
            event.preventDefault();
            requestSave();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelAnnotationEdit();
        }
    });
    annotationRemoveEl.addEventListener('blur', commitAnnotationOnBlur);
    annotationRemoveEl.addEventListener('click', (event) => {
        consume(event);
        removeAnnotationEdit();
    });
}
