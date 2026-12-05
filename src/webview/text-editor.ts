/**
 * @fileoverview トピックのテキストのインライン編集（開始・配置・確定・取り消し・途中経過の反映）と、保存の依頼。
 *
 * 実行境界: Webview。編集中のキーは VS Code へ転送させず編集欄で処理し、IME 変換中のキーは処理しない。
 * 不変条件: 保存の前に、編集中・入力待ちの内容をすべて文書へ反映する（反映前の内容が保存されないようにするため）。
 */
import { commitAnnotationEdit } from './annotations';
import { addChild, addSibling } from './commands';
import { annotationEditorEl, canvasEl, editorEl, isSaveKey, measureText, vscode } from './dom';
import { FONT_FAMILY, fontOf, LINE_HEIGHT_RATIO, MAX_TEXT_WIDTH } from './layout';
import { flushNote, flushProps } from './panels';
import { commit, updateSelectionVisual } from './render';
import { state, view } from './state';

/**
 * テキスト編集と注釈の入力を確定する。操作の前に入力途中の内容を失わないために呼ぶ。
 * @returns 続けてよければ true。注釈の入力が検証で拒否された場合は false（入力欄を維持する）。
 */
export function finishEditing(): boolean {
    if (state.annotationEditing && !commitAnnotationEdit()) return false;
    if (state.editing) commitEdit();
    return true;
}

/**
 * トピックのテキスト編集を開始する。編集中の別トピックと注釈の入力があれば先に確定する。編集中はトピック追加ボタンを隠す。
 * @param id - トピック ID。非表示なら何もしない。
 * @param initialText - 初期テキスト。指定時は置き換え入力としてカーソルを末尾に置く。
 * @param caret - initialText 省略時のカーソル。select は全選択（F2・新規トピック）、
 *                end は末尾に置いて追記する（XMind のダブルクリック・Space と同じ）。
 */
export function startEdit(id: string, initialText?: string, caret: 'select' | 'end' = 'select'): void {
    const info = state.layout.get(id);
    if (!info) return;
    if (state.editing) commitEdit();
    if (state.annotationEditing) commitAnnotationEdit();
    state.editing = { id, original: info.node.text, draftSynced: false };
    editorEl.value = initialText !== undefined ? initialText : info.node.text;
    editorEl.style.display = 'block';
    positionEditor();
    editorEl.focus();
    if (initialText !== undefined || caret === 'end') editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
    else editorEl.select();
    updateSelectionVisual();
}

/**
 * 編集欄を編集中トピックの位置と大きさに合わせる。入力中の文字数に応じて幅を広げる（折り返し幅まで）。
 */
export function positionEditor(): void {
    const info = state.editing ? state.layout.get(state.editing.id) : undefined;
    if (!info) return;
    const s = view.scale;
    const ls = info.ls;
    editorEl.style.font = ls.fontWeight + ' ' + ls.fontSize * s + 'px ' + FONT_FAMILY;
    editorEl.style.lineHeight = String(LINE_HEIGHT_RATIO);
    editorEl.style.padding = Math.max(2, ls.padY * s - 2) + 'px ' + Math.max(2, ls.padX * s - 2) + 'px';
    let textW = ls.fontSize * 2;
    for (const line of editorEl.value.split('\n')) textW = Math.max(textW, measureText(line, fontOf(ls)) + ls.fontSize);
    textW = Math.min(textW, MAX_TEXT_WIDTH + ls.fontSize);
    const width = Math.max(info.w, textW + ls.padX * 2) * s;
    let left = view.tx + info.x * s;
    if (info.side < 0) {
        left = view.tx + (info.x + info.w) * s - width;
    } else if (info.side === 0 && state.doc!.layout !== 'logic') {
        left = view.tx + (info.x + info.w / 2) * s - width / 2;
    }
    editorEl.style.left = left + 'px';
    editorEl.style.top = view.ty + info.y * s + 'px';
    editorEl.style.width = width + 'px';
    editorEl.style.height = 'auto';
    const textHeight = info.imageH ? info.textRowH + ls.padY * 2 : info.h;
    editorEl.style.height = Math.max(textHeight * s, editorEl.scrollHeight) + 'px';
}

/**
 * 編集を確定し、テキストが変わっていれば文書へ反映する。
 */
function commitEdit(): void {
    if (!state.editing) return;
    const id = state.editing.id;
    const refocus = shouldRefocusCanvas();
    state.editing = null;
    const value = editorEl.value;
    editorEl.style.display = 'none';
    const info = state.index.get(id);
    if (info && info.node.text !== value) {
        info.node.text = value;
        commit();
    } else {
        // 再描画しない場合も、編集中に隠したトピック追加ボタンを戻す
        updateSelectionVisual();
    }
    if (refocus) canvasEl.focus();
}

/**
 * 編集を破棄して編集欄を閉じる。途中経過を反映済みの場合の巻き戻しは revertEdit が行う。
 */
export function cancelEdit(): void {
    if (!state.editing) return;
    const refocus = shouldRefocusCanvas();
    state.editing = null;
    editorEl.style.display = 'none';
    updateSelectionVisual();
    if (refocus) canvasEl.focus();
}

/**
 * 編集終了時にキャンバスへフォーカスを戻すべきかを判定する。ユーザーが別の入力欄へ移動していれば戻さない。
 * @returns 戻すべきなら true。
 */
function shouldRefocusCanvas(): boolean {
    const a = document.activeElement;
    return !a || a === editorEl || a === document.body || a === canvasEl;
}

/**
 * 入力途中の内容（トピックの編集欄・メモ・プロパティパネル）を編集欄を閉じずに文書へ反映する。
 * 保存や Webview の非表示の前に呼び、反映前の内容が保存されたり失われたりしないようにする。
 */
export function flushPendingInput(): void {
    syncEditDraft();
    flushNote();
    flushProps();
}

/**
 * 編集中・入力待ちの内容をすべて反映してから保存を依頼する。
 * VS Code 標準の保存に任せると、反映前の内容が保存される場合があるため。
 */
export function requestSave(): void {
    if (!commitAnnotationEdit()) return;
    flushPendingInput();
    vscode.postMessage({ type: 'save' });
}

/**
 * 編集中のテキストを、編集欄を閉じずに文書へ反映する。
 */
function syncEditDraft(): void {
    const info = state.editing ? state.index.get(state.editing.id) : undefined;
    if (state.editing && info && info.node.text !== editorEl.value) {
        info.node.text = editorEl.value;
        state.editing.draftSynced = true;
        commit();
    }
}

/**
 * Esc による取り消し。途中経過を反映済みの場合は編集開始時のテキストへ戻す。
 */
function revertEdit(): void {
    if (!state.editing) return;
    const info = state.index.get(state.editing.id);
    const { original, draftSynced } = state.editing;
    cancelEdit();
    if (draftSynced && info && info.node.text !== original) {
        info.node.text = original;
        commit();
    }
}

/**
 * トピックの編集欄の操作を登録し、入力欄内の操作をキャンバスとクリップボード処理へ伝えないようにする。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installTextEditorHandlers(): void {
    editorEl.addEventListener('keydown',
        /**
         * 編集欄のキー操作。Enter で確定、Shift+Enter で改行、Esc で取り消し、Tab で確定して子（Shift+Tab は兄弟）を追加する。
         * 入力中のキー（Ctrl+Z 等を含む）は VS Code 側へ転送させずテキスト欄で処理させ、IME 変換中のキーは処理しない。
         * @param e - キーイベント。
         */
        (e) => {
            e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) return;
            if (isSaveKey(e)) {
                e.preventDefault();
                requestSave();
            } else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                commitEdit();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                revertEdit();
            } else if (e.key === 'Tab') {
                e.preventDefault();
                commitEdit();
                if (e.shiftKey) addSibling(false);
                else addChild();
            }
        });
    editorEl.addEventListener('input', positionEditor);
    editorEl.addEventListener('blur',
        /**
         * 編集欄からフォーカスが外れたら確定する。ウィンドウ切替などで一時的に外れた場合を除くため、次のタスクで判定する。
         * blur 時点の編集対象と同一の場合のみ確定し、直後に始まった別の編集は閉じない。
         */
        () => {
            const token = state.editing;
            setTimeout(() => {
                if (token && state.editing === token && document.activeElement !== editorEl) commitEdit();
            }, 0);
        });
    for (const el of [editorEl, annotationEditorEl]) {
        for (const type of ['pointerdown', 'wheel', 'dblclick', 'copy', 'cut', 'paste']) {
            // 入力欄内の操作をキャンバスやクリップボード処理へ伝えない
            el.addEventListener(type, (e) => e.stopPropagation());
        }
    }
}
