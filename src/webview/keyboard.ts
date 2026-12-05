/**
 * @fileoverview キャンバスにフォーカスがあるときのキーボード操作（XMind と同じキー割り当て）と、Webview の非表示時の入力内容の反映。
 *
 * 実行境界: Webview。処理したキーは VS Code のワークベンチへ転送させず、処理しないキー（Ctrl+Z / Ctrl+S など）は転送させる。
 */
import { finishRelationshipAt, setRelationshipSource } from './annotations';
import {
    addChild, addSibling, deleteSelectedSingle, deleteTopics, foldSelected, goToCentralTopic, insertParent,
    moveAmongSiblings, navigate, toggleCollapse
} from './commands';
import { canvasEl, consume, isTextInput, noteText, searchInput } from './dom';
import { finishImageResize } from './images';
import { closePopovers, openNotePanel } from './panels';
import { endPointer } from './pointer';
import { updateSelectionVisual } from './render';
import { select, selected, selectedTopmostEntries, selectMany } from './selection';
import { type Direction, state, view } from './state';
import { flushPendingInput, startEdit } from './text-editor';
import { stepZoom, zoomCenter } from './view';

/**
 * キャンバスがフォーカス中のキー操作を処理する。入力欄・他の操作部品・IME 変換中は介入しない。
 * 文字キーや IME の最初のキーでは、選択中トピックの置き換え編集を開始する。
 * @param e - キーイベント。
 * @returns 処理した（既定動作と VS Code への転送を止めるべき）場合は true。IME の最初のキーは既定動作を残すため false。
 */
function handleCanvasKey(e: KeyboardEvent): boolean {
    if (!state.doc || state.editing || document.activeElement !== canvasEl || isTextInput(e.target) || e.isComposing) return false;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    const letter = key.toLowerCase();
    if (state.imageResize) {
        if (key === 'Escape') finishImageResize(true);
        return true;
    }
    if (mod && !e.altKey && letter === 'f') {
        searchInput.focus();
        searchInput.select();
        return true;
    }
    if (key === 'Escape') {
        if (state.pointer) endPointer(null, true);
        if (state.relationshipSourceId) setRelationshipSource(null);
        closePopovers();
        // XMind と同じく、Esc でトピック追加ボタンを隠す
        state.addButtonsHidden = true;
        updateSelectionVisual();
        return true;
    }
    if (state.relationshipSourceId && !mod && !e.altKey && key === 'Enter') {
        if (state.selectedId && state.selectedId !== state.relationshipSourceId) finishRelationshipAt(state.selectedId);
        else setRelationshipSource(null);
        return true;
    }
    // 選択に依存しない操作
    if (mod && !e.altKey) {
        if (key === '+' || key === '=' || e.code === 'NumpadAdd') return handled(() => stepZoom(1));
        if (key === '-' || e.code === 'NumpadSubtract') return handled(() => stepZoom(-1));
        if (key === '0' || e.code === 'Numpad0') return handled(() => zoomCenter(1 / view.scale));
        if (!e.shiftKey && (letter === 'r' || key === 'Home')) return handled(goToCentralTopic);
        if (!e.shiftKey && letter === 'a') return handled(() => selectMany([...state.layout.keys()]));
    }
    if (!state.selectedId) {
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'].includes(key) && !mod) {
            select(state.doc.root.id, true);
            return true;
        }
        return false;
    }
    const sel = selected();
    if (mod && e.shiftKey && !e.altKey && letter === 'a') {
        // 兄弟トピックをすべて選択する
        if (sel && sel.parent) selectMany([sel.node.id, ...sel.container!.filter((c) => c !== sel.node && state.layout.has(c.id)).map((c) => c.id)]);
        return true;
    }
    if (mod && e.altKey && !e.shiftKey && (letter === 'a' || e.code === 'KeyA')) {
        // 表示中の子トピックをすべて選択する
        if (sel && !sel.node.collapsed) selectMany(sel.node.children.filter((c) => state.layout.has(c.id)).map((c) => c.id));
        return true;
    }
    const id = state.selectedId;
    if (key === 'Tab' && !mod) return handled(() => e.shiftKey ? addSibling(false) : addChild());
    if (key === 'Insert' && !mod && !e.shiftKey && !e.altKey) return handled(addChild);
    if (key === 'Enter' && mod && !e.altKey && !e.shiftKey) return handled(insertParent);
    if (key === 'Enter' && !mod && !e.altKey) return handled(() => addSibling(e.shiftKey));
    if ((key === 'Delete' || key === 'Backspace') && mod && !e.altKey) return handled(deleteSelectedSingle);
    if ((key === 'Delete' || key === 'Backspace') && !mod) return handled(() => deleteTopics(selectedTopmostEntries()));
    if (key === 'F2' && !mod) return handled(() => startEdit(id));
    // XMind と同じく、Space は既存テキストの末尾へ追記する
    if (key === ' ' && !mod) return handled(() => startEdit(id, undefined, 'end'));
    if (key === 'F4' && !mod) {
        openNotePanel();
        noteText.focus();
        return true;
    }
    if (mod && (key === '/' || e.code === 'Slash')) {
        if (sel && sel.parent && sel.node.children.length) toggleCollapse(state.selectedId);
        return true;
    }
    if (!mod && !e.altKey && (key === '+' || key === '-' || key === '*' || key === '/')) {
        // XMind の展開 (+)・折りたたみ (-)・すべて展開 (*)・すべて折りたたみ (/)
        foldSelected(key === '+' ? 'expand' : key === '-' ? 'collapse' : key === '*' ? 'expandAll' : 'collapseAll');
        return true;
    }
    if (e.altKey && !mod && (key === 'ArrowUp' || key === 'ArrowDown')) return handled(() => moveAmongSiblings(key === 'ArrowUp' ? -1 : 1));
    if (e.altKey && !mod && state.doc.layout === 'org' && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        return handled(() => moveAmongSiblings(key === 'ArrowLeft' ? -1 : 1));
    }
    if (key.startsWith('Arrow') && !mod && !e.altKey) return handled(() => navigate(key.slice(5).toLowerCase() as Direction));
    if ((e.keyCode === 229 || key === 'Process') && !mod && !e.altKey) {
        // IME 有効時の最初のキー: 既定動作は止めず、テキスト欄へ同期的にフォーカスを移して変換を受ける
        startEdit(id, '');
        return false;
    }
    // 文字入力でそのまま編集を開始する（XMind と同様に置き換え）
    if (key.length === 1 && !mod && !e.altKey && key !== ' ') return handled(() => startEdit(id, key));
    return false;
}

/**
 * キー操作の処理を実行し、処理済み（既定動作と VS Code への転送を止める）として true を返す。
 * @param action - 実行する処理。
 * @returns 常に true。
 */
function handled(action: () => void): true {
    action();
    return true;
}

/**
 * キャンバスのキー操作と、Webview の外へフォーカスが移る・非表示になるときの入力内容の反映を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installKeyboardHandlers(): void {
    document.addEventListener('keydown',
        /**
         * キャンバスにフォーカスがあるときだけキー操作を処理する。処理したキーは preventDefault と stopPropagation を行い、
         * VS Code の Webview が window で受けてワークベンチへ転送するショートカット（Ctrl+R、Ctrl+= など）と二重に動かないようにする。
         * 処理しないキー（Ctrl+Z / Ctrl+Y / Ctrl+S など）は従来どおり VS Code へ転送させる。
         * @param e - キーイベント。
         */
        (e) => {
            if (handleCanvasKey(e)) consume(e);
        });
    // Webview の外（タブの閉じるボタン、他のエディタ等）へフォーカスが移る際と非表示になる際に、入力途中の内容を反映する
    window.addEventListener('blur', () => {
        if (state.imageResize) finishImageResize(true);
        flushPendingInput();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushPendingInput();
    });
}
