/**
 * @fileoverview Extension Host と Webview で使う表示文言を、表示言語ごとに locales.json から引き当てる。
 *
 * 実行境界: shared（Extension Host と Webview の両方にバンドルされる）。DOM・VS Code API に依存しない。
 * 主要な入出力: 言語設定（openMind.language）と VS Code の表示言語 -> 表示言語 -> 文言辞書。
 * 不変条件: 全言語の辞書は同じキー構造を持つ（test/messages.test.ts で検査する）。
 *           言語の判定規則は参照元（Markdown Easy Visual Editor）の resolveLanguage と同じにする。
 */
import locales from './locales.json';

/**
 * 文言辞書を用意している言語コードの一覧。package.json の openMind.language の enum と一致させる。
 */
export const SUPPORTED_LANGUAGES = ['ja', 'en', 'zh-cn', 'ko', 'fr', 'de', 'es'] as const;

/**
 * 文言辞書を用意している言語コード。
 */
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/**
 * 表示文言の辞書。構造は locales.json の英語辞書から導出し、キーの追加漏れを型検査で検出する。
 */
export type Messages = (typeof locales)['en'];

/**
 * 言語設定と locale 文字列を比較用に正規化する。
 * @param value - 設定値または VS Code の locale 文字列。
 * @returns 前後の空白を除き、小文字にし、`_` を `-` に置き換えた文字列。未指定は空文字。
 */
function normalizeLanguage(value: string | undefined): string {
    return (value ?? '').trim().toLowerCase().replace(/_/g, '-');
}

/**
 * locale 文字列から対応する表示言語を選ぶ。
 * `zh` と `zh-cn` は簡体字中国語とし、それ以外は先頭の言語部分（`ja-jp` の `ja` など）で判定する。
 * @param value - 判定する locale 文字列。
 * @returns 対応する言語コード。対応しない locale では undefined。
 */
function languageFromLocale(value: string | undefined): SupportedLanguage | undefined {
    const normalized = normalizeLanguage(value);
    if (!normalized) {
        return undefined;
    }
    if (normalized === 'zh' || normalized.startsWith('zh-cn')) {
        return 'zh-cn';
    }
    const primary = normalized.split('-')[0];
    return (SUPPORTED_LANGUAGES as readonly string[]).includes(primary) ? (primary as SupportedLanguage) : undefined;
}

/**
 * 言語設定と VS Code の表示言語から、使用する表示言語を決める。
 * @param setting - openMind.language の値。`auto`・未指定なら VS Code の表示言語に従う。
 * @param vscodeLanguage - VS Code の表示言語（vscode.env.language）。
 * @returns 表示言語。明示した設定が不正な場合と、表示言語が未対応の場合は英語。
 */
export function resolveLanguage(setting: string | undefined, vscodeLanguage?: string): SupportedLanguage {
    const normalized = normalizeLanguage(setting);
    if (normalized && normalized !== 'auto') {
        return languageFromLocale(normalized) ?? 'en';
    }
    return languageFromLocale(vscodeLanguage) ?? 'en';
}

/**
 * 表示言語の文言辞書を返す。
 * @param language - 表示言語、または resolveLanguage へ渡す言語設定。
 * @returns 文言辞書。未対応の値では英語の辞書。
 */
export function getMessages(language: string | undefined): Messages {
    const resolved = resolveLanguage(language);
    return (locales as Record<SupportedLanguage, Messages>)[resolved];
}

/**
 * 文言の `{0}`、`{1}` … を引数で置き換える。
 * @param template - 置き換え位置を含む文言。
 * @param args - 位置ごとの値。文字列化して埋め込む。
 * @returns 置き換え後の文言。対応する引数がない位置はそのまま残す。
 */
export function format(template: string, ...args: unknown[]): string {
    return template.replace(/\{(\d+)\}/g, (whole, index: string) => {
        const i = Number(index);
        return i < args.length ? String(args[i]) : whole;
    });
}
