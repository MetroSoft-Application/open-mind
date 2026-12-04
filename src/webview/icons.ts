/**
 * @fileoverview ツールバーと書式バーのアイコン（16px の線画）を、HTML の data-icon 属性を持つ要素へ入れる。
 *
 * 実行境界: Webview（初期化時に toolbar.ts の installToolbar から 1 回だけ呼ぶ）。
 * 副作用: data-icon を持つ要素の先頭に SVG を挿入する。
 * セキュリティ: insertAdjacentHTML に渡すのは下の固定文字列だけで、利用者の入力を含めない。
 * 表示: currentColor で描くため、VS Code のテーマの文字色に従う。aria-hidden で読み上げから外す。
 */

/** アイコンの SVG 本体。キーは HTML の data-icon の値。 */
const ICONS: Readonly<Record<string, string>> = {
    undo: '<path d="M6 3 3 6l3 3"/><path d="M3 6h6.5a3.5 3.5 0 0 1 0 7H6"/>',
    redo: '<path d="m10 3 3 3-3 3"/><path d="M13 6H6.5a3.5 3.5 0 0 0 0 7H10"/>',
    child: '<rect x="1.5" y="5" width="6.5" height="6" rx="1.5"/><path d="M8 8h2.5"/><path d="M13 5.5v5M10.5 8h5"/>',
    sibling: '<rect x="3.5" y="1.5" width="9" height="5" rx="1.5"/><path d="M8 6.5v2"/><path d="M8 10v5M5.5 12.5h5"/>',
    parent: '<rect x="3.5" y="9.5" width="9" height="5" rx="1.5"/><path d="M8 9.5v-2"/><path d="M8 1v5M5.5 3.5h5"/>',
    floating: '<rect x="1.5" y="5" width="9" height="6.5" rx="1.5" stroke-dasharray="2 1.6"/><path d="M13 1.5v5M10.5 4h5"/>',
    del: '<path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.8 9.5h6.4l.8-9.5"/>',
    rel: '<path d="M2.5 12.5C3.5 6 9 3.5 13 5.5"/><path d="m10.2 3.6 2.8 1.9-1.6 2.9"/>',
    boundary: '<rect x="1.5" y="2.5" width="13" height="11" rx="3" stroke-dasharray="2.4 1.8"/>',
    summary: '<path d="M4 2c2 0 2 1.2 2 3v1.2C6 7.3 6.6 8 7.8 8 6.6 8 6 8.7 6 9.8V11c0 1.8 0 3-2 3"/><path d="M10 8h4.5"/>',
    label: '<path d="M1.5 3.5h6.5l6 4.5-6 4.5H1.5z"/><circle cx="5" cy="8" r="1.1"/>',
    link: '<path d="M6.8 9.2a3 3 0 0 0 4.3 0l2-2a3 3 0 0 0-4.3-4.3l-.9.9"/><path d="M9.2 6.8a3 3 0 0 0-4.3 0l-2 2a3 3 0 0 0 4.3 4.3l.9-.9"/>',
    note: '<rect x="2.5" y="1.5" width="11" height="13" rx="1.5"/><path d="M5 5h6M5 8h6M5 11h3.5"/>',
    image: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><circle cx="5.5" cy="6" r="1.2"/><path d="m2 12 4-4 3 3 2-2 3.5 3.5"/>',
    textColor: '<path d="M4 12 8 2.5 12 12M5.5 8.5h5"/>',
    search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 4 4"/>',
    next: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
    exp: '<path d="M8 2v8.5M5 7.5l3 3 3-3"/><path d="M2.5 11v3h11v-3"/>',
    panel: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M6 2.5v11"/>',
    fit: '<path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/>',
    layout: '<rect x="6" y="6" width="4" height="4" rx="1"/><path d="M10 8h2.5M6 8H3.5"/><rect x="12.5" y="6" width="2.5" height="4" rx=".8"/><rect x="1" y="6" width="2.5" height="4" rx=".8"/>',
    theme: '<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 0 0 0 12z" fill="currentColor"/>',
    minus: '<path d="M3.5 8h9"/>',
    plus: '<path d="M3.5 8h9M8 3.5v9"/>'
};

/**
 * data-icon を持つ要素の先頭に、対応する SVG アイコンを入れる。ラベル付きボタンでは文字の前に置く。未知のアイコン名は何もしない。
 * @param root - 探索する範囲。
 */
export function applyIcons(root: ParentNode): void {
    for (const el of root.querySelectorAll<HTMLElement>('[data-icon]')) {
        const body = ICONS[el.dataset.icon!];
        if (body) {
            el.insertAdjacentHTML('afterbegin', '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
                + 'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + body + '</svg>');
        }
    }
}
