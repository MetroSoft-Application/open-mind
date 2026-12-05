/**
 * @fileoverview 文書の構造を変える操作（追加・削除・挿入・移動・折りたたみ・フリートピック・レイアウト・テーマ・スタイル・検索）と、矢印キーの選択移動。
 *
 * 実行境界: Webview。操作は文書（state.doc）を直接変更して commit し、選択先を XMind と同じ規則で決める。
 * 不変条件: 中心トピックは削除・移動・折りたたみ・兄弟の追加をしない。索引は commit まで変更前の文書を指すため、変更途中は木を走査する。
 */
import {
    insertParentTopic, isThemeId, type LayoutId, LAYOUTS, newNode, removeTopicKeepChildren, setCollapsedDeep,
    type Topic, type TopicStyle
} from '../shared/model';
import { M, measureText, searchInput } from './dom';
import { type DragDropZone } from './drag-geometry';
import { measureNode, type NodeLayout, type Point } from './layout';
import { commit } from './render';
import { select, selected, selectedEntries, setSingleSelection } from './selection';
import { type Direction, state, view } from './state';
import { startEdit } from './text-editor';
import { closestAncestor, findParent, type IndexEntry, isCentral, isDescendantOrSelf, isFloatingRoot } from './topic-index';
import { applyTransform, canvasSize, ensureVisible, fitView } from './view';

/**
 * トピックの個別スタイルの色を設定する。値が空なら削除し、スタイルが空になればキーごと削除する。
 * @param node - 対象のトピック。
 * @param key - fill または color。
 * @param value - `#rrggbb` 形式の色。null なら既定に戻す。
 */
export function applyStyleColor(node: Topic, key: 'fill' | 'color', value: string | null): void {
    const style: TopicStyle = Object.assign({}, node.style || {});
    if (value) style[key] = value;
    else delete style[key];
    if (Object.keys(style).length) node.style = style;
    else delete node.style;
}

/**
 * 検索語（本文・ラベル・メモ、大文字小文字を区別しない）に一致する次のトピックを選択する。折りたたみ中なら祖先を展開する。
 */
export function findNext(): void {
    if (!state.doc) return;
    const term = searchInput.value.trim().toLocaleLowerCase();
    if (!term) return;
    const matches = [...state.index.values()].filter((entry) =>
        (entry.node.text + ' ' + (entry.node.label || '') + ' ' + (entry.node.note || '')).toLocaleLowerCase().includes(term));
    if (!matches.length) return;
    const current = matches.findIndex((entry) => entry.node.id === state.selectedId);
    const target = matches[(current + 1) % matches.length];
    for (let ancestor = target.parent; ancestor; ancestor = state.index.get(ancestor.id)?.parent || null) ancestor.collapsed = false;
    setSingleSelection(target.node.id);
    commit();
    ensureVisible(target.node.id);
}

/**
 * 新規トピックの既定テキストを返す。
 * @param depth - 新規トピックの深さ。
 * @returns 深さ 1 は主トピック、それ以外はサブトピックの既定テキスト（表示言語に合わせる）。
 */
function defaultTextFor(depth: number): string {
    return depth === 1 ? M.topics.main : M.topics.sub;
}

/**
 * 新しいトピックを選択して文書へ反映し、見える位置へ動かして編集を開始する。
 * @param id - 追加したトピック ID。
 */
function selectAndEditNew(id: string): void {
    setSingleSelection(id);
    commit();
    ensureVisible(id);
    startEdit(id);
}

/**
 * 選択中トピックの末尾に子を追加し、編集を開始する。折りたたみ中なら展開する。
 */
export function addChild(): void {
    const sel = selected();
    if (!sel) return;
    const n = newNode(defaultTextFor(sel.depth + 1));
    sel.node.children.push(n);
    sel.node.collapsed = false;
    selectAndEditNew(n.id);
}

/**
 * 選択中トピックの前後に兄弟を追加し、編集を開始する。中心トピックとフリートピックの最上位では子を追加する。
 * @param before - true なら前、false なら後。
 */
export function addSibling(before: boolean): void {
    const sel = selected();
    if (!sel) return;
    if (!sel.parent) {
        addChild();
        return;
    }
    const n = newNode(defaultTextFor(sel.depth));
    const arr = sel.container!;
    const idx = arr.indexOf(sel.node);
    arr.splice(before ? idx : idx + 1, 0, n);
    selectAndEditNew(n.id);
}

/**
 * トピックを子孫ごと削除し、選択を移す。中心トピックは対象外。フリートピックの最上位も削除できる。
 * 選択は先頭のトピックの後ろ・前の兄弟のうち削除されずに残ったもの、なければ親（フリートピックなら中心トピック）へ移す。
 * @param entries - 削除するトピックの位置。先頭の位置を基準に次の選択を決める。
 */
export function deleteTopics(entries: IndexEntry[]): void {
    const targets = entries.filter((e) => !isCentral(e));
    if (!targets.length) return;
    const first = targets[0];
    const siblings = first.parent ? first.parent.children.slice() : [];
    const idx = siblings.indexOf(first.node);
    const removed = new Set(targets.map((e) => e.node));
    for (const e of targets) e.container!.splice(e.container!.indexOf(e.node), 1);
    const next = siblings.slice(idx + 1).find((n) => !removed.has(n))
        ?? siblings.slice(0, Math.max(idx, 0)).reverse().find((n) => !removed.has(n))
        ?? first.parent ?? state.doc!.root;
    setSingleSelection(next.id);
    commit();
}

/**
 * 選択中のトピックだけを削除し、その子を同じ位置へ繰り上げる（XMind の Ctrl+Delete）。中心トピックは対象外。
 * フリートピックの最上位では、子をそれぞれ現在の表示位置のフリートピックにする。
 * 選択は繰り上げた最初の子、なければ削除されずに残った最も近い祖先へ移す。子のないトピック 1 つだけなら通常の削除と同じ。
 */
export function deleteSelectedSingle(): void {
    const targets = selectedEntries().filter((e) => !isCentral(e));
    if (!targets.length) return;
    const first = targets[0];
    if (targets.length === 1 && !first.node.children.length) {
        deleteTopics([first]);
        return;
    }
    for (const e of targets) {
        if (isFloatingRoot(e)) {
            const list = state.doc!.floating!;
            const promoted = e.node.children.map((c) => {
                const info = state.layout.get(c.id);
                c.position = info ? { x: info.x, y: info.y + info.h / 2 } : { ...(e.node.position || { x: 0, y: 0 }) };
                return c;
            });
            list.splice(list.indexOf(e.node), 1, ...promoted);
        } else {
            // 親が同じ選択で先に削除されていても、繰り上げ後の現在の親を索引ではなく走査で求める
            const parent = findParent(state.doc!.root, e.node);
            if (parent) removeTopicKeepChildren(parent, e.node);
        }
    }
    const removed = new Set(targets.map((e) => e.node));
    const next = first.node.children.find((c) => !removed.has(c)) ?? closestAncestor(state.index, first.node.id, (e) => !removed.has(e.node))?.node;
    setSingleSelection((next || state.doc!.root).id);
    commit();
}

/**
 * 主選択とその親の間に親トピックを挿入し、編集を開始する（XMind の Ctrl+Enter）。中心トピックは対象外。
 * フリートピックの最上位では、同じ位置に新しいフリートピックを置き、元のトピックをその子にする。
 */
export function insertParent(): void {
    const sel = selected();
    if (!sel || isCentral(sel)) return;
    const n = newNode(defaultTextFor(sel.depth));
    if (isFloatingRoot(sel)) {
        const list = sel.container!;
        n.position = sel.node.position;
        delete sel.node.position;
        list.splice(list.indexOf(sel.node), 1, n);
        n.children.push(sel.node);
    } else if (!insertParentTopic(sel.parent!, sel.node, n)) {
        return;
    }
    selectAndEditNew(n.id);
}

/**
 * 選択中のトピックを折りたたむ・展開する（XMind の + / - / * / /）。中心トピック自身は折りたたまない。
 * @param mode - expand は展開、collapse は折りたたみ、expandAll は子孫すべて展開、collapseAll は子孫すべて折りたたみ。
 */
export function foldSelected(mode: 'expand' | 'collapse' | 'expandAll' | 'collapseAll'): void {
    let changed = false;
    for (const e of selectedEntries()) {
        const isRoot = isCentral(e);
        if (mode === 'expand' || mode === 'collapse') {
            const v = mode === 'collapse';
            if (!isRoot && e.node.children.length && !!e.node.collapsed !== v) {
                e.node.collapsed = v;
                changed = true;
            }
        } else if (setCollapsedDeep(e.node, mode === 'collapseAll', !isRoot)) {
            changed = true;
        }
    }
    if (changed) commit();
}

/**
 * 中心トピックを選択して画面中央に表示する（XMind の Ctrl+R / Ctrl+Home）。
 */
export function goToCentralTopic(): void {
    select(state.doc!.root.id);
    const info = state.layout.get(state.doc!.root.id);
    if (!info) return;
    const c = canvasSize();
    view.tx = c.w / 2 - (info.x + info.w / 2) * view.scale;
    view.ty = c.h / 2 - (info.y + info.h / 2) * view.scale;
    applyTransform();
}

/**
 * 折りたたみを切り替える。中心トピックと子のないトピックは対象外。
 * 折りたたみで選択中の子孫が隠れる場合は、折りたたんだトピックを選択する。
 * @param id - トピック ID。
 */
export function toggleCollapse(id: string): void {
    const info = state.index.get(id);
    if (!info || isCentral(info) || !info.node.children.length) return;
    info.node.collapsed = !info.node.collapsed;
    if (info.node.collapsed && state.selectedId && state.selectedId !== id && isDescendantOrSelf(state.index, id, state.selectedId)) state.selectedId = id;
    commit();
}

/**
 * 選択中トピックを兄弟の中で移動する。範囲外への移動は何もしない。
 * 中心トピックとフリートピックの最上位は兄弟を持たないため対象外。
 * @param delta - 移動量（-1 は前、1 は後）。
 */
export function moveAmongSiblings(delta: number): void {
    const sel = selected();
    if (!sel || !sel.parent) return;
    const arr = sel.container!;
    const idx = arr.indexOf(sel.node);
    const to = idx + delta;
    if (to < 0 || to >= arr.length) return;
    arr.splice(idx, 1);
    arr.splice(to, 0, sel.node);
    commit();
    ensureVisible(sel.node.id);
}

/**
 * トピックを移動する。中心トピックの移動、自身や子孫への移動、兄弟を持たないトピック（中心・フリートピックの最上位）の
 * 兄弟への移動は行わない。フリートピックの最上位を移動すると、通常のトピックになる（位置は捨てる）。
 * @param id - 移動するトピック ID。
 * @param targetId - 移動先のトピック ID。
 * @param zone - 子として末尾（child）、兄弟として前（before）・後（after）。
 */
export function moveNode(id: string, targetId: string, zone: DragDropZone): void {
    const src = state.index.get(id);
    const tgt = state.index.get(targetId);
    if (!src || !tgt || isCentral(src) || isDescendantOrSelf(state.index, id, targetId)) return;
    if (zone !== 'child' && !tgt.parent) return;
    src.container!.splice(src.container!.indexOf(src.node), 1);
    delete src.node.position;
    if (zone === 'child') {
        tgt.node.children.push(src.node);
        tgt.node.collapsed = false;
    } else {
        const arr = tgt.parent!.children;
        arr.splice(arr.indexOf(tgt.node) + (zone === 'after' ? 1 : 0), 0, src.node);
    }
    setSingleSelection(id);
    commit();
}

/**
 * トピックをフリートピックにする、またはフリートピックの位置を変える（XMind で空白へドラッグしたときの動作）。
 * 中心トピックは対象外。トピックの中央がドロップ位置に来るように置く。
 * @param id - 対象のトピック ID。
 * @param p - ドロップ位置（マインドマップの座標）。
 */
export function moveToFloating(id: string, p: Point): void {
    const src = state.index.get(id);
    if (!src || isCentral(src)) return;
    const info = state.layout.get(id);
    src.node.position = { x: p.x - (info ? info.w / 2 : 0), y: p.y };
    if (!isFloatingRoot(src)) {
        src.container!.splice(src.container!.indexOf(src.node), 1);
        (state.doc!.floating = state.doc!.floating || []).push(src.node);
    }
    setSingleSelection(id);
    commit();
}

/**
 * フリートピックを作成し、編集を開始する（XMind で背景をダブルクリックしたときの動作）。
 * トピックの中央が指定位置に来るように、作成前に大きさを測って位置を決める。
 * @param p - 作成位置（マインドマップの座標）。
 */
export function createFloatingTopic(p: Point): void {
    if (!state.doc) return;
    const n = newNode(M.topics.floating);
    n.position = { x: p.x - measureNode(n, null, 1, '', measureText, state.imageResize).w / 2, y: p.y };
    (state.doc.floating = state.doc.floating || []).push(n);
    selectAndEditNew(n.id);
}

/**
 * レイアウトを変更し、全体表示に合わせる。
 * @param v - レイアウト ID。不正値や同じ値は何もしない。
 */
export function setLayout(v: string): void {
    if (!(LAYOUTS as readonly string[]).includes(v) || state.doc!.layout === v) return;
    state.doc!.layout = v as LayoutId;
    commit();
    fitView(true);
}

/**
 * テーマを変更する。
 * @param v - テーマ ID。不正値や同じ値は何もしない。
 */
export function setTheme(v: string): void {
    if (!isThemeId(v) || state.doc!.theme === v) return;
    state.doc!.theme = v;
    commit();
}

/**
 * 選択中のすべてのトピックの個別スタイルの色を設定する。
 * @param key - fill または color。
 * @param value - `#rrggbb` 形式の色。null なら既定に戻す。
 */
export function setStyle(key: 'fill' | 'color', value: string | null): void {
    const entries = selectedEntries();
    if (!entries.length) return;
    for (const sel of entries) applyStyleColor(sel.node, key, value);
    commit();
}

/**
 * 矢印キーで選択を移動する。展開方向は木構造に沿って子・親へ、それ以外は画面上で最も近いトピックへ移る。
 * 子方向で子が折りたたまれている場合は展開する。
 * @param dir - 方向。
 */
export function navigate(dir: Direction): void {
    const d = state.doc!;
    if (!state.selectedId || !state.layout.has(state.selectedId)) {
        select(d.root.id, true);
        return;
    }
    const cur = state.layout.get(state.selectedId)!;
    const ccx = cur.x + cur.w / 2;
    const ccy = cur.y + cur.h / 2;
    const isOrg = d.layout === 'org';
    // 親子方向は木構造に沿って移動する
    let childDirs: Direction[];
    let parentDir: Direction | null = null;
    if (isOrg) {
        childDirs = ['down'];
        parentDir = 'up';
    } else if (cur.depth === 0) {
        childDirs = d.layout === 'mindmap' ? ['left', 'right'] : ['right'];
    } else {
        childDirs = [cur.side > 0 ? 'right' : 'left'];
        parentDir = cur.side > 0 ? 'left' : 'right';
    }
    if (childDirs.includes(dir)) {
        const kids = cur.depth === 0 && !isOrg ? cur.kids.filter((k) => (dir === 'right' ? k.side > 0 : k.side < 0)) : cur.kids;
        if (kids.length) {
            /**
             * 子と現在のトピックの、並ぶ方向の中心の距離。
             * @param k - 子の配置情報。
             * @returns 距離。
             */
            const distance = (k: NodeLayout): number => isOrg ? Math.abs(k.x + k.w / 2 - ccx) : Math.abs(k.y + k.h / 2 - ccy);
            select(kids.reduce((best, k) => distance(k) < distance(best) ? k : best).node.id, true);
            return;
        }
        if (cur.node.collapsed && cur.node.children.length) {
            toggleCollapse(cur.node.id);
            return;
        }
    }
    if (dir === parentDir && cur.parentInfo) {
        select(cur.parentInfo.node.id, true);
        return;
    }
    // それ以外は画面上で、その方向にあり（1px 超）、横のずれを 3 倍に重み付けした距離が最小のトピックへ
    let best: NodeLayout | null = null;
    let bestScore = Infinity;
    for (const info of state.layout.values()) {
        if (info === cur) continue;
        const dx = info.x + info.w / 2 - ccx;
        const dy = info.y + info.h / 2 - ccy;
        const vertical = dir === 'up' || dir === 'down';
        const primary = vertical ? (dir === 'up' ? -dy : dy) : (dir === 'left' ? -dx : dx);
        if (primary <= 1) continue;
        const score = primary + Math.abs(vertical ? dx : dy) * 3;
        if (score < bestScore) {
            bestScore = score;
            best = info;
        }
    }
    if (best) select(best.node.id, true);
}
