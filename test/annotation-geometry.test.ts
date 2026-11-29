/**
 * @fileoverview Webview 注釈の幾何計算に関する回帰テスト。
 * 要約括弧の向きと、関連線の経路（トピックを避ける最短のレーン、横の縁からの経路、平行な線の間隔、交差の隙間）を検証する。
 */
import { describe, expect, it } from 'vitest';
import {
    nearestFreeCenter,
    relationshipRouteGeometries,
    summaryBracketGeometry,
    type RelationshipTopic
} from '../src/webview/annotation-geometry';

/**
 * テスト用のトピックを作る。
 * @param id - トピック ID。
 * @param x - 左端。
 * @param y - 上端。
 * @param w - 幅。
 * @param h - 高さ。
 * @returns トピック。
 */
function topic(id: string, x: number, y: number, w = 40, h = 20): RelationshipTopic {
    return { id, rect: { x, y, w, h } };
}

/**
 * 端点の上側を塞ぐ大きなトピック。上の縁から出す経路を遠回りにして、下側のレーンの判定を検証できるようにする。
 * 上の縁から出す経路は 200px 以上遠回りになるため、下側の経路の長さが 600px 未満の場合は下側が選ばれる。
 */
const CEILING = topic('ceiling', -100, -300, 600, 270);

describe('summaryBracketGeometry', () => {
    /** 右側の括弧の横棒が左の対象矩形を向き、ラベルが縦線の右に配置されることを確認する。 */
    it('対象トピック側へ開き、ラベルを括弧の右に置く', () => {
        const geometry = summaryBracketGeometry({ x: 100, y: 20, w: 80, h: 50 });

        expect(geometry).toEqual({
            path: 'M190,16 H198 V74 H190',
            lineX: 198,
            labelX: 212,
            topY: 16,
            bottomY: 74
        });
    });
});

describe('nearestFreeCenter', () => {
    /** 望ましい位置が空いていればそのまま返すことを検証する。 */
    it('空いていれば望ましい位置', () => {
        expect(nearestFreeCenter([[0, 10]], 0, 100, 50)).toBe(50);
    });

    /** 望ましい位置が区間の内側なら、区間の端のうち近い方を返し、等距離なら左を選ぶことを検証する。 */
    it('最も近い区間の端を返す', () => {
        expect(nearestFreeCenter([[40, 70]], 0, 100, 50)).toBe(40);
        expect(nearestFreeCenter([[30, 70]], 0, 100, 50)).toBe(30);
        expect(nearestFreeCenter([[45, 70]], 0, 100, 50)).toBe(45);
    });

    /** 重なる区間はまとめて扱い、範囲の外の端は使わないことを検証する。 */
    it('重なる区間をまとめ、範囲の外は選ばない', () => {
        expect(nearestFreeCenter([[-10, 60], [55, 90]], 0, 100, 50)).toBe(90);
        expect(nearestFreeCenter([[-10, 60], [55, 120]], 0, 100, 50)).toBeNull();
    });
});

describe('relationshipRouteGeometries', () => {
    /**
     * 不具合の再現: 以前は地図全体の最下端より下まで大回りしていた。間の下にある深いトピックより上を通る、
     * 端点に最も近いレーン（端点の下端 + 24px）でつなぐことを検証する。
     */
    it('間に障害物がなければ端点のすぐ下のレーンでつなぐ', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const deep = topic('deep', 100, 120);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, deep]);
        expect(route!.points).toEqual([{ x: 20, y: 20 }, { x: 20, y: 44 }, { x: 220, y: 44 }, { x: 220, y: 20 }]);
        expect(route!.path).toBe('M20,20 L20,44 L220,44 L220,20');
        expect(route!.startSide).toBe('bottom');
        expect(route!.endSide).toBe('bottom');
    });

    /** レーンの高さに他のトピックがある場合は、そのトピックから 14px 離れた下を通ることを検証する。 */
    it('レーン上のトピックを避けて、その向こう側を通る', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const middle = topic('m', 100, 30);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, middle, CEILING]);
        expect(route!.points[1]).toEqual({ x: 20, y: 64 });
    });

    /**
     * ラベルはレーンの外側（下）に置く。中央の下にトピックがある場合は、レーンを動かさずにレーンに沿って空いている位置へずらす
     * ことを検証する（以前は深いトピックの下まで大回りしていた）。
     */
    it('外側の中央が塞がれていれば、レーンに沿ってずらしてラベルを置く', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const below = topic('below', 100, 64);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 60 }], [a, b, below, CEILING]);
        // 下のトピックの 14px 手前（x = 86）より左に収まる、中央に最も近い位置（中心 56）へずらす
        expect(route!.points[1].y).toBe(44);
        expect(route!.labelAnchor).toBe('middle');
        expect(route!.labelX).toBe(56);
        expect(route!.labelY).toBe(62);
    });

    /** 外側のどこにもラベルを置けない場合は、レーンを動かさずに内側（端点とレーンの間）へ置くことを検証する。 */
    it('外側に置けなければ内側に置き、レーンは動かさない', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const floor = topic('floor', -50, 64, 300, 20);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 60 }], [a, b, floor, CEILING]);
        expect(route!.points[1].y).toBe(44);
        expect(route!.labelX).toBe(120);
        expect(route!.labelY).toBe(26);
    });

    /** 下側のレーンがトピックで遠くなる場合は、上側が空いていれば上の縁から出す短い経路を選ぶことを検証する。 */
    it('下が塞がれていれば上の縁から出す', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const middle = topic('m', 100, 30);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 20 }], [a, b, middle]);
        expect(route!.startSide).toBe('top');
        expect(route!.points).toEqual([{ x: 20, y: 0 }, { x: 20, y: -24 }, { x: 220, y: -24 }, { x: 220, y: 0 }]);
        expect(route!.labelY).toBe(-42);
    });

    /** 縦に並ぶトピックどうしは、上下の縁から出すと相手を横切るため、右の縁から出す経路を選ぶことを検証する。 */
    it('縦に並ぶトピックは横の縁から出して相手を横切らない', () => {
        const upper = topic('u', 0, 0, 100, 20);
        const lower = topic('l', 0, 60, 100, 20);
        const [route] = relationshipRouteGeometries([{ from: upper, to: lower, labelWidth: 30 }], [upper, lower]);
        expect(route!.startSide).toBe('right');
        expect(route!.points).toEqual([{ x: 100, y: 10 }, { x: 124, y: 10 }, { x: 124, y: 70 }, { x: 100, y: 70 }]);
        expect(route!.labelAnchor).toBe('start');
        expect(route!.labelX).toBe(132);
        expect(route!.labelY).toBe(40);
    });

    /** 同じ X に並ぶ端点は、2 本の脚が重ならないよう左右へずらすことを検証する。 */
    it('同じ X の端点の脚を左右へずらす', () => {
        const a = topic('a', 0, 0, 100, 20);
        const b = topic('b', 0, 200, 100, 20);
        const wall = topic('w', 120, -100, 20, 400);
        const left = topic('wl', -40, -100, 20, 400);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, wall, left]);
        const xs = route!.points.map((p) => p.x);
        expect(new Set(xs).size).toBeGreaterThan(1);
    });

    /** 同じ範囲にかかる線は、近い線を内側にし、レーンを 32px 離して重ねないことを検証する。 */
    it('平行な線のレーンを離し、近い線を内側に置く', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 100, 0);
        const c = topic('c', 300, 0);
        const routes = relationshipRouteGeometries([
            { from: a, to: c, labelWidth: 0 },
            { from: a, to: b, labelWidth: 0 }
        ], [a, b, c, CEILING]);
        expect(routes[1]!.points[1].y).toBe(44);
        expect(routes[0]!.points[1].y).toBe(76);
    });

    /** 縦の線分が他の線の横の線分と交わる位置にだけ 8px の隙間を空け、交差を接続と区別できることを検証する。 */
    it('交差する位置の縦の線分に隙間を空ける', () => {
        const a = topic('a', 30, 0);
        const b = topic('b', 230, 0);
        const c = topic('c', 130, 0);
        const d = topic('d', 330, 0);
        const routes = relationshipRouteGeometries([
            { from: a, to: b, labelWidth: 0 },
            { from: c, to: d, labelWidth: 0 }
        ], [a, b, c, d, CEILING]);
        expect(routes[0]!.path).toBe('M50,20 L50,44 L250,44 L250,20');
        expect(routes[1]!.path).toBe('M150,20 L150,40 M150,48 L150,76 L350,76 L350,20');
    });

    /** 端点が表示されない線は null のまま残し、他の線の結果の順番を変えないことを検証する。 */
    it('表示できない線を null のまま入力の順に返す', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const routes = relationshipRouteGeometries([null, { from: a, to: b, labelWidth: 0 }], [a, b]);
        expect(routes[0]).toBeNull();
        expect(routes[1]!.path).toBe('M20,20 L20,44 L220,44 L220,20');
    });

    /** 外接矩形が線とラベルの全体を含むことを検証する（Fit と書き出しの範囲に使う）。 */
    it('外接矩形に線とラベルを含める', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 300 }], [a, b]);
        expect(route!.bounds.x).toBeLessThanOrEqual(120 - 150);
        expect(route!.bounds.x + route!.bounds.w).toBeGreaterThanOrEqual(120 + 150);
        expect(route!.bounds.y + route!.bounds.h).toBeGreaterThanOrEqual(route!.labelY + 8);
    });

    /** 組織図で子への接続線が付く下の縁の中央からは出さず、相手側へ 10px（幅 40px の 1/4）ずらすことを検証する。 */
    it('接続線の付く点から線を出さない', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, CEILING],
            { segments: [], anchors: [{ x: 20, y: 20 }] });
        expect(route!.points[0]).toEqual({ x: 30, y: 20 });
        expect(route!.points[3]).toEqual({ x: 220, y: 20 });
    });

    /** レーンと平行な接続線（組織図の横の連結線）から 10px 以上離れた位置にレーンを置くことを検証する。 */
    it('平行な接続線にレーンを重ねない', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, CEILING],
            { segments: [[{ x: 0, y: 44 }, { x: 240, y: 44 }]], anchors: [] });
        expect(route!.points[1].y).toBe(54);
    });

    /** 長さ 0 の接続線（子が 1 つの組織図の横の連結線）はレーンの判定に使わないことを検証する。 */
    it('長さ 0 の接続線を無視する', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, CEILING],
            { segments: [[{ x: 120, y: 44 }, { x: 120, y: 44 }]], anchors: [] });
        expect(route!.points[1].y).toBe(44);
    });

    /**
     * 親子の接続線と交差する経路は長く扱い、少し遠回りでも交差しない経路を選ぶことを検証する
     * （ロジック図で、接続線の集まる左側ではなく右側を回る回帰）。
     */
    it('親子の接続線と交差しない経路を選ぶ', () => {
        const a = topic('a', 100, 0);
        const b = topic('b', 100, 100);
        // 左側（x = 76 付近）を縦に通る経路と交差する、左から伸びる 2 本の接続線
        const edges = [[{ x: 0, y: 30 }, { x: 100, y: 30 }], [{ x: 0, y: 70 }, { x: 100, y: 70 }]];
        const blockers = [topic('top', 0, -200, 300, 170), topic('bottom', 0, 150, 300, 170)];
        const withoutEdges = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, ...blockers]);
        const withEdges = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, ...blockers],
            { segments: [], anchors: [], edges });
        // 接続線がなければ左右は同じ長さのため右（候補の順で先）を選び、接続線があっても右のまま、左は選ばない
        expect(withoutEdges[0]!.startSide).toBe('right');
        expect(withEdges[0]!.startSide).toBe('right');
        // 右側にだけ接続線がある場合は、左側を選ぶ
        const rightEdges = [[{ x: 140, y: 30 }, { x: 300, y: 30 }], [{ x: 140, y: 70 }, { x: 300, y: 70 }]];
        const avoidRight = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, ...blockers],
            { segments: [], anchors: [], edges: rightEdges });
        expect(avoidRight[0]!.startSide).toBe('left');
    });

    /** 接続線がトピックの縁に付く点で関連線と接するだけの場合は、交差に数えないことを検証する。 */
    it('端点で接するだけの接続線は交差に数えない', () => {
        const a = topic('a', 0, 0);
        const b = topic('b', 200, 0);
        // 左から来て、経路の始点（a の下の縁の中央）でちょうど終わる接続線
        const touching = [[{ x: -60, y: 20 }, { x: 20, y: 20 }]];
        const [route] = relationshipRouteGeometries([{ from: a, to: b, labelWidth: 0 }], [a, b, CEILING],
            { segments: [], anchors: [], edges: touching });
        expect(route!.startSide).toBe('bottom');
        expect(route!.points[1].y).toBe(44);
    });

    /** 同じトピックの同じ縁から出る 2 本の線は、出入口をずらして脚が重ならないことを検証する。 */
    it('同じトピックから出る線の出入口を分ける', () => {
        const a = topic('a', 0, 0, 80, 20);
        const b = topic('b', 200, 0);
        const c = topic('c', 300, 0);
        const routes = relationshipRouteGeometries([
            { from: a, to: b, labelWidth: 0 },
            { from: a, to: c, labelWidth: 0 }
        ], [a, b, c, CEILING]);
        expect(routes[0]!.points[0]).toEqual({ x: 40, y: 20 });
        expect(routes[1]!.points[0]).toEqual({ x: 56, y: 20 });
    });
});
