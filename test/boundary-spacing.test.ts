/**
 * @fileoverview 囲み枠と隣の部分木の間隔の計算（boundary-spacing.ts）の単体テスト。
 * 回帰リスク: 囲み枠が隣の枝のトピックに重なること（間隔の不足）と、余白を固定で足して地図が必要以上に大きくなること（間隔の過剰）。
 */
import { describe, expect, it } from 'vitest';
import {
    BOUNDARY_MIN_GAP,
    boundaryOverhang,
    nestedInset,
    NO_OVERHANG,
    orgRowDrop,
    siblingGap,
    stackSiblings,
    subtreeOverhang
} from '../src/webview/boundary-spacing';

describe('siblingGap', () => {
    /** 囲み枠のない兄弟どうしの間隔を変えず、地図を大きくしないことを検証する。 */
    it('はみ出しがなければ通常の間隔のまま', () => {
        expect(siblingGap(0, 0, 12)).toBe(12);
    });

    /** 囲み枠の下辺（はみ出し 12）と次の兄弟の間に 6px だけ空け、それ以上は広げないことを検証する。 */
    it('はみ出しと最小の間隔の合計だけ空ける', () => {
        expect(siblingGap(12, 0, 12)).toBe(12 + BOUNDARY_MIN_GAP);
        // ラベル付きの囲み枠の上（12 + 18）
        expect(siblingGap(0, 30, 12)).toBe(30 + BOUNDARY_MIN_GAP);
    });

    /** 囲み枠どうしが隣り合う場合も、両方のはみ出しを足して重ならない間隔にすることを検証する。 */
    it('囲み枠どうしが隣り合っても重ならない', () => {
        expect(siblingGap(12, 30, 12)).toBe(12 + 30 + BOUNDARY_MIN_GAP);
    });

    /** 通常の間隔の方が大きい場合（組織図の 22px）は通常の間隔のまま広げないことを検証する。 */
    it('通常の間隔で足りれば広げない', () => {
        expect(siblingGap(12, 0, 22)).toBe(22);
    });
});

describe('stackSiblings', () => {
    /** 間隔は囲み枠のある境目だけで広がり、それ以外の境目は通常の間隔のままであることを検証する。 */
    it('囲み枠のある境目だけ間隔を広げる', () => {
        const result = stackSiblings([
            { lead: 0, size: 40, overhang: NO_OVERHANG },
            { lead: 0, size: 60, overhang: { before: 30, after: 12 } },
            { lead: 0, size: 40, overhang: NO_OVERHANG },
            { lead: 0, size: 40, overhang: NO_OVERHANG }
        ], 12);
        expect(result.gaps).toEqual([36, 18, 12]);
        expect(result.total).toBe(40 + 60 + 40 + 40 + 36 + 18 + 12);
    });

    /** トピックのラベルの大きさ（lead）を全体に含めることを検証する。 */
    it('ラベルの大きさを含める', () => {
        expect(stackSiblings([{ lead: 20, size: 30, overhang: NO_OVERHANG }], 12)).toEqual({ total: 50, gaps: [] });
    });

    /** 子のない場合は大きさ 0 で間隔もないことを検証する。 */
    it('空の並び', () => {
        expect(stackSiblings([], 12)).toEqual({ total: 0, gaps: [] });
    });
});

describe('subtreeOverhang', () => {
    /** 入れ子: 子の囲み枠のはみ出しのうち、部分木の領域の余りで吸収できない分を親の部分木のはみ出しとして伝えることを検証する。 */
    it('吸収できない子のはみ出しを伝える', () => {
        expect(subtreeOverhang(NO_OVERHANG, 30, 12, 10, 0)).toEqual({ before: 20, after: 12 });
    });

    /** 自身の囲み枠のはみ出しの方が大きければそれを使うことを検証する。 */
    it('自身の囲み枠のはみ出しを優先する', () => {
        expect(subtreeOverhang({ before: 30, after: 12 }, 12, 0, 0, 0)).toEqual({ before: 30, after: 12 });
    });

    /** 余りが十分あれば、はみ出しは 0 になる（負の値にならない）ことを検証する。 */
    it('余りで吸収できればはみ出さない', () => {
        expect(subtreeOverhang(NO_OVERHANG, 12, 12, 40, 40)).toEqual({ before: 0, after: 0 });
    });
});

describe('boundaryOverhang', () => {
    /**
     * 指摘の回帰: 目標のようにトピックの上にラベル（z z z、高さ 31px）があると、部分木の領域の上部に空きがあり、
     * 囲み枠とそのラベル（30px）はその空きに収まる。この場合ははみ出しを 0 にして、隣の枝との間隔を広げないことを検証する。
     */
    it('領域の中の空きに収まる分ははみ出さない', () => {
        expect(boundaryOverhang({ before: 30, after: 12 }, 31, 0)).toEqual({ before: 0, after: 12 });
    });

    /** 空きが足りない分だけはみ出すことを検証する。 */
    it('空きで足りない分だけはみ出す', () => {
        expect(boundaryOverhang({ before: 30, after: 12 }, 10, 4)).toEqual({ before: 20, after: 8 });
    });
});

describe('nestedInset', () => {
    /** トピック自身と端の子のうち、領域の端に近い方までの距離を返すことを検証する。 */
    it('近い方の描画までの距離を返す', () => {
        // 自身は前端から 50、最初の子の描画は前端から 31 + 0 + 0 = 31
        expect(nestedInset(50, 50, 31, 0, 0, 0)).toEqual({ before: 31, after: 0 });
        // 子の並びが短く中央にある場合は、自身（ラベルを含む）の方が端に近い
        expect(nestedInset(0, 0, 40, 40, 0, 0)).toEqual({ before: 0, after: 0 });
    });
});

describe('orgRowDrop', () => {
    /** 囲み枠のない行は下げず、地図を大きくしないことを検証する。 */
    it('囲み枠がなければ下げない', () => {
        expect(orgRowDrop([0, 0], 46)).toBe(0);
    });

    /** ラベル付きの囲み枠（はみ出し 30）は、親からの連結線（46 / 2 = 23）から 6px 離れるだけ下げることを検証する。 */
    it('ラベルが連結線から離れる分だけ下げる', () => {
        expect(orgRowDrop([0, 30], 46)).toBe(30 + BOUNDARY_MIN_GAP - 23);
    });

    /** ラベルのない囲み枠（はみ出し 12）は連結線より下に収まるため下げないことを検証する。 */
    it('ラベルのない囲み枠では下げない', () => {
        expect(orgRowDrop([12], 46)).toBe(0);
    });
});
