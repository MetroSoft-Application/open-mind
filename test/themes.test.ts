/**
 * @fileoverview テーマ配色の役割分離と文字コントラストを検証する単体テスト。
 * 対象環境: Node / Vitest。ブラウザーや VS Code を起動しない。
 * 回帰リスク: テーマ切替後に注釈が選択色と混同されること、明るい枝色の上で文字が読みにくくなること。
 */
import { describe, expect, it } from 'vitest';
import { THEME_IDS } from '../src/shared/model';
import { THEMES, colorContrastRatio, contrastText, mixColor } from '../src/shared/themes';

describe('theme palettes', () => {
    it('全テーマの注釈色と選択色を背景から識別できる', () => {
        for (const id of THEME_IDS) {
            const palette = THEMES[id];
            expect(palette.annotation, id).not.toBe(palette.selection);
            expect(colorContrastRatio(palette.annotation, palette.background), id).toBeGreaterThanOrEqual(4.5);
            expect(colorContrastRatio(palette.selection, palette.background), id).toBeGreaterThanOrEqual(3);
        }
    });

    /** 関連線が囲み枠・要約・選択表示・枝と同じ色にならず、背景に対して読める色であることを検証する（同色で区別できなかった回帰）。 */
    it('全テーマの関連線の色を注釈・選択・枝の色と区別でき、背景から識別できる', () => {
        for (const id of THEME_IDS) {
            const palette = THEMES[id];
            expect(palette.relationship, id).not.toBe(palette.annotation);
            expect(palette.relationship, id).not.toBe(palette.selection);
            expect(palette.branchColors || [palette.line], id).not.toContain(palette.relationship);
            expect(colorContrastRatio(palette.relationship, palette.background), id).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('テーマ既定の塗り色に対するノード文字色が WCAG AA の比率を満たす', () => {
        for (const id of THEME_IDS) {
            const palette = THEMES[id];
            expect(colorContrastRatio(palette.rootText, palette.rootFill), `${id} root`).toBeGreaterThanOrEqual(4.5);
            if (palette.mainFill) {
                expect(colorContrastRatio(palette.mainText, palette.mainFill), `${id} main`).toBeGreaterThanOrEqual(4.5);
            } else {
                for (const branch of palette.branchColors || [palette.line]) {
                    expect(colorContrastRatio(contrastText(branch), branch), `${id} ${branch}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it('明るい枝色には黒、暗い枝色には白を選び、不正な色は安全な文字色へ戻す', () => {
        expect(contrastText('#d4a40c')).toBe('#000000');
        expect(contrastText('#2d2f3a')).toBe('#ffffff');
        expect(contrastText(undefined)).toBe('#1a1a1a');
    });
});

/** 子トピックの塗りを背景色へ近づけるときの混色を検証する（割合どおりに混ざり、範囲外の割合や不正な色で崩れない）。 */
describe('mixColor', () => {
    it('割合 0 と 1 でそれぞれ混合元と混合先を返す', () => {
        expect(mixColor('#e5534b', '#fbfbfd', 0)).toBe('#e5534b');
        expect(mixColor('#e5534b', '#fbfbfd', 1)).toBe('#fbfbfd');
    });

    it('中間の割合で成分ごとに線形に混ぜる', () => {
        expect(mixColor('#000000', '#ffffff', 0.5)).toBe('#808080');
        expect(mixColor('#5f7fd6', '#ffffff', 0.2)).toBe('#7f99de');
    });

    it('範囲外の割合を丸め、不正な色では混合元を返す', () => {
        expect(mixColor('#000000', '#ffffff', 2)).toBe('#ffffff');
        expect(mixColor('#000000', '#ffffff', -1)).toBe('#000000');
        expect(mixColor('none', '#ffffff', 0.5)).toBe('none');
        expect(mixColor('#123456', 'red', 0.5)).toBe('#123456');
    });
});
