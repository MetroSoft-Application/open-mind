/**
 * @fileoverview トピックの選択（単一・複数・追加と解除）と、選択中のトピックの取得。
 *
 * 実行境界: Webview。主選択は state.selectedId、それ以外の選択は state.extraSelected に持つ。表示中のトピックだけを選択として扱う。
 */
import { updateNotePanel } from './panels';
import { updateSelectionVisual } from './render';
import { state } from './state';
import { updateToolbar } from './toolbar';
import { type IndexEntry, isCentral, isDescendantOrSelf } from './topic-index';
import { ensureVisible } from './view';

/**
 * 選択中のトピック ID を、主選択を先頭にして返す。表示中のものだけを含む。
 * @returns 選択中のトピック ID。未選択なら空配列。
 */
export function selectedIds(): string[] {
    const ids = state.selectedId && state.layout.has(state.selectedId) ? [state.selectedId] : [];
    for (const id of state.extraSelected) {
        if (state.layout.has(id) && id !== state.selectedId) ids.push(id);
    }
    return ids;
}

/**
 * 選択の変更を表示へ反映する。Esc で隠したトピック追加ボタンも再表示する。
 */
function refreshSelection(): void {
    state.addButtonsHidden = false;
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
}

/**
 * トピックを選択する。存在しない ID や null は選択解除として扱う。
 * @param id - トピック ID。
 * @param scroll - true なら選択したトピックが見えるよう表示位置を動かす。
 */
export function select(id: string | null, scroll?: boolean): void {
    state.selectedId = id && state.index.has(id) ? id : null;
    state.extraSelected = new Set();
    refreshSelection();
    if (scroll && state.selectedId) ensureVisible(state.selectedId);
}

/**
 * Ctrl / Shift+クリックで選択に追加し、選択済みなら外す（XMind の複数選択）。
 * 追加したトピックを主選択にする。主選択を外した場合は残りの 1 つを主選択にする。
 * @param id - トピック ID。
 */
export function toggleSelection(id: string): void {
    if (!state.index.has(id)) return;
    const ids = new Set(selectedIds());
    if (ids.has(id)) {
        ids.delete(id);
        if (state.selectedId === id) state.selectedId = ids.size ? ids.values().next().value! : null;
    } else {
        if (state.selectedId) ids.add(state.selectedId);
        state.selectedId = id;
    }
    ids.delete(state.selectedId || '');
    state.extraSelected = ids;
    refreshSelection();
}

/**
 * 複数のトピックをまとめて選択する（Ctrl+A など）。先頭を主選択にする。
 * @param ids - 選択するトピック ID。空なら何もしない。
 */
export function selectMany(ids: string[]): void {
    if (!ids.length) return;
    state.selectedId = ids[0];
    state.extraSelected = new Set(ids.slice(1));
    refreshSelection();
}

/**
 * 選択をトピック 1 つだけにする。追加・削除・移動などで選択先を決めた後に使う。描画は呼び出し側の commit で行う。
 * @param id - 選択するトピック ID。
 */
export function setSingleSelection(id: string): void {
    state.selectedId = id;
    state.extraSelected = new Set();
    state.addButtonsHidden = false;
}

/**
 * 主選択の木構造上の位置を返す。
 * @returns 主選択の位置。未選択なら null。
 */
export function selected(): IndexEntry | null {
    return state.selectedId ? state.index.get(state.selectedId) || null : null;
}

/**
 * 選択中のすべてのトピックの木構造上の位置を返す。
 * @returns 主選択を先頭にした位置の一覧。
 */
export function selectedEntries(): IndexEntry[] {
    return selectedIds().map((id) => state.index.get(id)!).filter((e) => !!e);
}

/**
 * 選択中のトピックのうち、ほかの選択中トピックの子孫でないものを返す。親と子を同時に削除したときに二重に処理しないために使う。
 * 中心トピックは削除できないため祖先として扱わない（Ctrl+A の後の Delete で中心以外をすべて削除できるようにする）。
 * @returns 位置の一覧。
 */
export function selectedTopmostEntries(): IndexEntry[] {
    const entries = selectedEntries();
    return entries.filter((e) => !entries.some((o) => o !== e && !isCentral(o) && isDescendantOrSelf(state.index, o.node.id, e.node.id)));
}
