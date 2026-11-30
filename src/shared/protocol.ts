/**
 * @fileoverview Extension Host と Webview の間で postMessage により交換するメッセージの型定義。
 *
 * 実行境界: shared（型のみ。実行時コードを持たない）。
 * 不変条件: Webview から届く値は信頼できないため、受信側（Extension Host）は型に頼らず実行時に検査する。
 * 互換性: type 文字列は既存の Webview と Host で共有しているため、変更時は送信側と受信側を同時に更新する。
 */

/** Host から Webview へ送るメッセージ。 */
export type HostToWebviewMessage =
    /** 文書全体の最新テキスト。改行は LF に統一済み。 */
    | { type: 'update'; text: string };

/** Webview から Host へ送るメッセージ。 */
export type WebviewToHostMessage =
    /** Webview の初期化完了。Host は最新テキストを update で返す。 */
    | { type: 'ready' }
    /** 文書全体の置き換え。text は LF 改行の保存形式。 */
    | { type: 'edit'; text: string }
    /** 先行する edit の適用後に保存する依頼。 */
    | { type: 'save' }
    /** VS Code 標準の元に戻す。 */
    | { type: 'undo' }
    /** VS Code 標準のやり直し。 */
    | { type: 'redo' }
    /** 画像のエクスポート。png の data は Base64、svg と drawio（draw.io の図データを埋め込んだ .drawio.svg）の data は XML テキスト。 */
    | { type: 'export'; format: 'png' | 'svg' | 'drawio'; data: string }
    /** 正本を Markdown と PNG 画像へ書き出す依頼。 */
    | { type: 'exportMarkdown' }
    /** 文書をテキストエディタで開き直す依頼。 */
    | { type: 'openAsText' }
    /** 検証済みの外部リンクを VS Code で開く依頼。Host でも URL を検証する。 */
    | { type: 'openLink'; url: string }
    /** 利用者へ表示するエラー。 */
    | { type: 'error'; message: string };
