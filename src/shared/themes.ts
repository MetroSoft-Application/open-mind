/**
 * @fileoverview マインドマップのテーマ別配色とコントラスト計算を定義する。
 * 実行境界: shared。Extension Host と Webview が同じテーマ ID を使い、Webview の描画と出力色を選ぶ。
 * 入出力: ThemeId をキーにした不変の配色表と、#RRGGBB 文字列からのコントラスト計算。
 * 副作用: なし。
 * 不変条件: 注釈色・関連線の色・選択色はキャンバス背景に対して識別でき、関連線の色は注釈色・選択色と異なり、塗り色に応じて選ぶ文字色は黒系か白のうち高コントラスト側になる。
 */
import type { ThemeId } from './model';

/** テーマ選択時にノード・注釈・操作表示へ適用する配色。 */
export interface Theme {
    /** キャンバスの背景色。 */
    background: string;
    /** 中心トピックの塗り色。 */
    rootFill: string;
    /** 中心トピックの文字色。 */
    rootText: string;
    /** 主トピックの塗り色。現在は描画に使用せず、主トピックはどのテーマでも枝の色で塗る。 */
    mainFill: string | null;
    /** 主トピックの文字色。現在は描画に使用せず、文字色は枝の色に対するコントラスト値から決める。 */
    mainText: string;
    /** 主トピックの枠線色。現在は描画に使用せず、主トピックは枠線なしで描く。 */
    mainStroke: string;
    /** サブトピックの文字色。 */
    subText: string;
    /** 既定の枝の色。branchColors がないテーマでは、主トピックとサブトピックの塗りの基準色にも使う。 */
    line: string;
    /** 主トピックごとに順番に割り当てる枝の色。null の場合は line を使う。 */
    branchColors: readonly string[] | null;
    /** 選択枠・選択操作の色。 */
    selection: string;
    /** 囲み枠・要約の色。 */
    annotation: string;
    /**
     * 関連線とそのラベルの色。囲み枠・要約と見分けられるよう、annotation・selection・枝の色とは異なる色相にする。
     * キャンバス背景に対してコントラスト比 4.5 以上を保つ。
     */
    relationship: string;
}

/** テーマ選択でマップ要素をまとめて切り替える配色表。 */
export const THEMES: Record<ThemeId, Theme> = {
    classic: {
        background: '#ffffff',
        rootFill: '#2f5bd3',
        rootText: '#ffffff',
        mainFill: '#e8eefc',
        mainText: '#1c2950',
        mainStroke: '#2f5bd3',
        subText: '#2a2a2a',
        line: '#5f7fd6',
        branchColors: null,
        selection: '#b45309',
        annotation: '#2f5bd3',
        relationship: '#0f766e'
    },
    rainbow: {
        background: '#fbfbfd',
        rootFill: '#2d2f3a',
        rootText: '#ffffff',
        mainFill: null,
        mainText: '#ffffff',
        mainStroke: 'none',
        subText: '#2a2a2a',
        line: '#888888',
        branchColors: ['#e5534b', '#f08c2e', '#d4a40c', '#3fae5a', '#2b9ac8', '#5a6fd6', '#9a5bc4'],
        selection: '#0369a1',
        annotation: '#176b91',
        relationship: '#be185d'
    },
    business: {
        background: '#f6f5f2',
        rootFill: '#1f3a5f',
        rootText: '#ffffff',
        mainFill: '#ffffff',
        mainText: '#1f3a5f',
        mainStroke: '#1f3a5f',
        subText: '#333333',
        line: '#6b7c93',
        branchColors: null,
        selection: '#c2410c',
        annotation: '#1f3a5f',
        relationship: '#0f766e'
    },
    dark: {
        background: '#1f2128',
        rootFill: '#f2b134',
        rootText: '#1f2128',
        mainFill: '#2f3340',
        mainText: '#e8e8ea',
        mainStroke: '#f2b134',
        subText: '#d6d6da',
        line: '#8d93a8',
        branchColors: null,
        selection: '#4fc3f7',
        annotation: '#f2b134',
        relationship: '#c084fc'
    }
};

/**
 * sRGB の色成分を線形化し、相対輝度を求める。
 * @param hex - #RRGGBB 形式の色。
 * @returns WCAG 相対輝度。形式が不正な場合は 0。
 */
function relativeLuminance(hex: string): number {
    const match = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!match) return 0;
    const channels = [0, 2, 4].map((offset) => parseInt(match[1].slice(offset, offset + 2), 16) / 255);
    const linear = channels.map((channel) => channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/**
 * 2色間の WCAG コントラスト比を返す。
 * @param foreground - 前景色（#RRGGBB）。
 * @param background - 背景色（#RRGGBB）。
 * @returns 1 から 21 の比率。不正な色は黒相当として計算する。
 */
export function colorContrastRatio(foreground: string, background: string): number {
    const a = relativeLuminance(foreground);
    const b = relativeLuminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * 2色を指定の比率で混ぜる。
 * @param from - 混合元の色（#RRGGBB）。
 * @param to - 混合先の色（#RRGGBB）。
 * @param ratio - 混合先の割合（0 で from、1 で to）。範囲外は 0 から 1 に丸める。
 * @returns 混ぜた色（#rrggbb）。どちらかの形式が不正な場合は from をそのまま返す。
 */
export function mixColor(from: string, to: string, ratio: number): string {
    const a = /^#([0-9a-f]{6})$/i.exec(from);
    const b = /^#([0-9a-f]{6})$/i.exec(to);
    if (!a || !b) return from;
    const r = Math.min(1, Math.max(0, ratio));
    let out = '#';
    for (const offset of [0, 2, 4]) {
        const x = parseInt(a[1].slice(offset, offset + 2), 16);
        const y = parseInt(b[1].slice(offset, offset + 2), 16);
        out += Math.round(x + (y - x) * r).toString(16).padStart(2, '0');
    }
    return out;
}

/**
 * 塗り色に対して黒系または白のうち読みやすい方を返す。
 * @param hex - 背景色（#RRGGBB）。不正な色は黒系へフォールバックする。
 * @returns コントラスト比が高い方の文字色。
 */
export function contrastText(hex: string | undefined): string {
    if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return '#1a1a1a';
    return colorContrastRatio('#ffffff', hex) > colorContrastRatio('#000000', hex)
        ? '#ffffff'
        : '#000000';
}
