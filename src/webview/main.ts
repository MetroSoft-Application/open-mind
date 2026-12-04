/**
 * @fileoverview マインドマップエディタの Webview のエントリポイント。各モジュールの操作を初期化し、Host から届いた文書を読み込む。
 * 操作体系（キー割り当て、トピック追加ボタン、複数選択、編集開始時のカーソル位置）は XMind に合わせる。
 *
 * モジュールの構成（src/webview/）:
 * - state.ts: 共有する状態（文書・索引・配置・選択・編集・ポインター操作）、dom.ts: DOM の参照と補助関数
 * - layout.ts / topic-index.ts: 配置の計算と木構造の索引（DOM に依存しない）
 * - render.ts: 確定・再描画・SVG の描画・書き出し、view.ts: パン・ズームと書式バー、images.ts: トピック内の画像
 * - selection.ts: 選択、commands.ts: 文書の構造を変える操作、text-editor.ts: テキストの編集、annotations.ts: 注釈の編集と関連線モード
 * - pointer.ts / keyboard.ts / clipboard.ts: 入力、toolbar.ts / panels.ts: ツールバー・メモ・プロパティ・ポップオーバー
 *
 * モジュール間の依存: state.ts と dom.ts 以外のモジュールは互いに関数を呼び合う（循環 import がある）。安全に初期化するための前提として、
 *   これらのモジュールは関数だけを export し、読み込み時（トップレベル）に他モジュールの関数や値を使わない。共有する定数と状態は
 *   state.ts と dom.ts に置き、イベントの登録は各モジュールの install*() にまとめて、すべての読み込み後にこのファイルから呼ぶ。
 *
 * 実行境界: Webview（esbuild で dist/webview.js へ IIFE としてバンドルし、media/index.html から nonce 付きで読み込む）。
 * 主要な入出力: Host からの update（文書テキスト）を受けて描画し、操作ごとに edit（文書全体のテキスト）を送る。
 * 不変条件: 文書の正本は Host 側の TextDocument。lastText と同じテキストの update は自分の編集の反映として無視する。
 *           外部入力（トピックのテキスト・メモ・色）は textContent と setAttribute だけで DOM へ反映し、HTML として解釈しない。
 */
import { format } from '../shared/messages';
import { createDefaultDoc, MindmapFormatError, normalizeDoc, normalizeLineEndings, type MindmapDoc } from '../shared/model';
import type { HostToWebviewMessage } from '../shared/protocol';
import { installAnnotationEditorHandlers } from './annotations';
import { installClipboardHandlers } from './clipboard';
import { M, errorMessage, errorOverlay, imagePreview, vscode } from './dom';
import { finishImageResize, installImageHandlers } from './images';
import { installKeyboardHandlers } from './keyboard';
import { installPanels, resetPanelInputs, updatePropertyPanel } from './panels';
import { installPointerHandlers } from './pointer';
import { commit, render } from './render';
import { emptyLayout, state } from './state';
import { cancelEdit, installTextEditorHandlers, positionEditor } from './text-editor';
import { installToolbar } from './toolbar';
import { positionContextBar } from './view';

/**
 * 読み込みに失敗したときに、文書に依存する状態（索引・配置・入力待ちのメモとプロパティ・編集）を破棄する。
 */
function resetDocumentState(): void {
    state.doc = null;
    state.index = new Map();
    state.layout = emptyLayout();
    resetPanelInputs();
    cancelEdit();
}

/**
 * Host から受け取った文書テキストを読み込んで描画する。
 * 自分の編集と同じテキスト（CRLF の差を除く）は無視する。空のファイルは既定の内容で初期化して Host へ送る。
 * 解析に失敗した場合は編集状態を破棄し、テキストエディタで開き直す案内を表示する。
 * @param rawText - 文書テキスト。
 */
function loadText(rawText: string): void {
    const text = normalizeLineEndings(rawText);
    if (text === state.lastText) return;
    if (state.imageResize) finishImageResize(true);
    if (imagePreview.open) imagePreview.close();
    if (!text.trim()) {
        state.doc = createDefaultDoc({ central: M.topics.central, main: (n) => format(M.topics.mainNumbered, n) });
        errorOverlay.hidden = true;
        state.selectedId = state.doc.root.id;
        state.lastText = null;
        commit();
        return;
    }
    let parsed: MindmapDoc;
    try {
        parsed = normalizeDoc(JSON.parse(text));
    } catch (err) {
        state.lastText = text;
        resetDocumentState();
        // 形式の誤りは表示言語の文言で、JSON の構文エラーは実行環境のメッセージで示す
        errorMessage.textContent = err instanceof MindmapFormatError
            ? M.errors[err.code]
            : String(err && (err as Error).message ? (err as Error).message : err);
        errorOverlay.hidden = false;
        return;
    }
    errorOverlay.hidden = true;
    state.lastText = text;
    state.doc = parsed;
    if (state.editing) cancelEdit();
    if (!state.selectedId) state.selectedId = state.doc.root.id;
    render();
}

// 操作の登録。ツールバーの初期化（文言とアイコンの適用）は最初の描画（ready への応答）より前に済ませる。
// 同じ要素・同じ種類のイベントに複数の処理を登録した場合は登録順に呼ばれるため、この順序を変えるときは影響を確認する
installImageHandlers();
installAnnotationEditorHandlers();
installTextEditorHandlers();
installPointerHandlers();
installKeyboardHandlers();
installClipboardHandlers();
installToolbar();
installPanels();

window.addEventListener('message',
    /**
     * Host からのメッセージを受け取る。update 以外と形式が不正なものは無視する。
     * @param e - メッセージイベント。
     */
    (e: MessageEvent<HostToWebviewMessage | undefined>) => {
        const msg = e.data;
        if (msg && msg.type === 'update' && typeof msg.text === 'string') loadText(msg.text);
    });

window.addEventListener('resize', () => {
    if (state.editing) positionEditor();
    positionContextBar();
});

// 初回描画の前に保存済みのパネル表示状態を反映する
updatePropertyPanel();
vscode.postMessage({ type: 'ready' });
