/**
 * @fileoverview Webview の注釈に使う SVG 幾何を生成する。入力の矩形だけを使い、DOM や保存データは変更しない。
 * 要約括弧、要約ラベル、関連線の経路（トピックを避ける直角の折れ線）を描画側とテスト側で共有する。
 */

/** 要約括弧の縦線とラベルを配置する固定間隔（px）。 */
const SUMMARY_BRACKET_OFFSET = 18;
/** 対象トピック側へ伸ばす括弧の横棒の長さ（px）。 */
const SUMMARY_BRACKET_ARM = 8;
/** 括弧の縦線と要約ラベルの間隔（px）。 */
const SUMMARY_LABEL_GAP = 14;
/** 括弧の上下端と対象矩形の余白（px）。 */
const SUMMARY_VERTICAL_PADDING = 4;
/** 関連線の交差点に空ける余白（px）。線が接触しただけに見えないようにする。 */
const RELATIONSHIP_CROSSING_GAP = 8;
/** 端点のトピックの縁からレーンまでの最小の距離（px）。 */
const RELATIONSHIP_ROUTE_GAP = 24;
/** レーンと、間にある他のトピックの縁との最小の距離（px）。 */
const RELATIONSHIP_TOPIC_CLEARANCE = 14;
/** 平行に並ぶ関連線のレーンの間隔（px）。下に置くラベルの高さより広くし、隣の線の説明と重ねない。 */
const RELATIONSHIP_LANE_SPACING = 32;
/** レーンとラベルの中心の距離（px）。 */
const RELATIONSHIP_LABEL_GAP = 18;
/** ラベル文字の高さとして確保する幅（px）。12px の文字に上下の余白を足した値。 */
const RELATIONSHIP_LABEL_HEIGHT = 16;
/** 親子の接続線の平行な部分とレーンの最小の距離（px）。線が接続線に重なって見えないようにする。 */
const RELATIONSHIP_CONNECTOR_CLEARANCE = 10;
/** 上下の端点が同じ X に並ぶとき、2 本の脚が重ならないよう左右へずらす幅（px）。 */
const RELATIONSHIP_ENDPOINT_ESCAPE = 16;
/**
 * 左右の縁から出す経路に足す長さ（px）。左右の縁は親子の接続線が付く位置のため、
 * 上下から出す経路と長さがほぼ同じなら上下を選ぶ。
 */
const RELATIONSHIP_SIDE_PENALTY = 40;
/** 関連線が親子の接続線と 1 回交差するごとに足す長さ（px）。少し遠回りでも交差の少ない経路を選ぶ。 */
const RELATIONSHIP_EDGE_CROSSING_PENALTY = 48;
/** 脚が他のトピックを横切る経路に足す長さ（px）。横切らない候補があれば必ずそちらを選ぶ大きさにする。 */
const RELATIONSHIP_COLLISION_PENALTY = 100000;
/** レーンを下げ直す回数の上限。障害物の数に比例して終わるが、異常な入力でも止まるようにする。 */
const RELATIONSHIP_MAX_LANE_STEPS = 10000;

/** 要約括弧とラベルの描画座標。 */
export interface SummaryBracketGeometry {
    /** 対象矩形側へ横棒が伸びる括弧の SVG path。 */
    path: string;
    /** 括弧の縦線の X 座標。 */
    lineX: number;
    /** ラベルの開始 X 座標。 */
    labelX: number;
    /** 括弧の上端 Y 座標。 */
    topY: number;
    /** 括弧の下端 Y 座標。 */
    bottomY: number;
}

/**
 * 対象矩形の右側に、対象側へ開く要約括弧とその右側に置くラベルの X 座標を返す。
 * @param bounds - 要約対象のトピックを囲む文書座標の矩形。
 * @returns 対象範囲に向かって横棒が左へ伸びる SVG path、縦線位置、ラベル位置。
 */
export function summaryBracketGeometry(bounds: { x: number; y: number; w: number; h: number }): SummaryBracketGeometry {
    const lineX = bounds.x + bounds.w + SUMMARY_BRACKET_OFFSET;
    const armX = lineX - SUMMARY_BRACKET_ARM;
    const top = bounds.y - SUMMARY_VERTICAL_PADDING;
    const bottom = bounds.y + bounds.h + SUMMARY_VERTICAL_PADDING;
    return {
        path: `M${armX},${top} H${lineX} V${bottom} H${armX}`,
        lineX,
        labelX: lineX + SUMMARY_LABEL_GAP,
        topY: top,
        bottomY: bottom
    };
}

/** 文書座標の矩形。 */
export interface GeometryRect {
    /** 左端の X 座標。 */
    x: number;
    /** 上端の Y 座標。 */
    y: number;
    /** 幅。0 以上。 */
    w: number;
    /** 高さ。0 以上。 */
    h: number;
}

/** 関連線を出し入れするトピックの縁。 */
export type RelationshipSide = 'top' | 'bottom' | 'left' | 'right';

/** 関連線の経路計算に渡すトピック。 */
export interface RelationshipTopic {
    /** トピック ID。端点のトピックを障害物から外すために使う。 */
    id: string;
    /** トピックの矩形。 */
    rect: GeometryRect;
}

/** 経路を求める関連線 1 本分の入力。 */
export interface RelationshipRouteRequest {
    /** 接続元のトピック。 */
    from: RelationshipTopic;
    /** 接続先のトピック。 */
    to: RelationshipTopic;
    /** ラベルの文字幅（px）。ラベルがなければ 0。 */
    labelWidth: number;
}

/** 関連線が避ける、トピック以外の描画物（親子の接続線、囲み枠、要約、ラベル）の情報。 */
export interface RelationshipConnectors {
    /**
     * 関連線と平行に重ねてはいけない直線（組織図の縦線と横の連結線、囲み枠の 4 辺、要約括弧の線）。
     * 曲線の接続線は含めない（関連線と平行に重なることがないため）。直交して交差することは許す。
     */
    segments: ReadonlyArray<[{ x: number; y: number }, { x: number; y: number }]>;
    /** 接続線がトピックの縁に付く点。関連線を出す位置がここと重なる場合はずらす。 */
    anchors: ReadonlyArray<{ x: number; y: number }>;
    /**
     * トピック以外で横切ってはいけない矩形（トピックのラベル、囲み枠・要約のラベルの文字の範囲）。
     * トピックと同じく、レーンとラベルは RELATIONSHIP_TOPIC_CLEARANCE 離し、脚が横切る経路は大きく遠回り扱いにする。
     * 端点のトピック自身のラベルも含める（そのラベルを縦に貫く経路を選ばないため）。省略時は空。
     */
    obstacles?: ReadonlyArray<GeometryRect>;
    /**
     * 親子の接続線の形を折れ線で表したもの（曲線は細かい折れ線で近似する）。関連線がこれと交差する回数に応じて経路の長さを加算し、
     * 交差の少ない経路を選ぶ。交差そのものは禁止しない。省略時は空。
     */
    edges?: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>;
}

/** 関連線 1 本分の経路。座標はすべて文書座標。 */
export interface RelationshipRouteGeometry {
    /** 接続元から接続先までの折れ線の頂点。先頭と末尾はトピックの縁の上にある。 */
    points: Array<{ x: number; y: number }>;
    /** 交差を示す隙間を空けた SVG path（絶対座標の M・L 命令だけを使う）。 */
    path: string;
    /** 接続元で線が出る縁。 */
    startSide: RelationshipSide;
    /** 接続先で線が入る縁。 */
    endSide: RelationshipSide;
    /** ラベルの基準点の X 座標。 */
    labelX: number;
    /** ラベルの中心の Y 座標。 */
    labelY: number;
    /** ラベルの基準点の位置（SVG の text-anchor と同じ意味）。 */
    labelAnchor: 'start' | 'middle' | 'end';
    /** 線とラベルを含む外接矩形。 */
    bounds: GeometryRect;
}

/** 文書座標の点。 */
interface Point {
    /** X 座標。 */
    x: number;
    /** Y 座標。 */
    y: number;
}

/**
 * 1 つの方向の候補を「両端の下の縁から下へ降ろし、水平なレーンでつなぐ」形として計算するための座標変換。
 * forward は文書座標を計算用の座標へ、back はその逆へ移す。計算用の座標では、線を出す縁は常に下の縁になる。
 */
interface SideTransform {
    /** 線を出す縁。 */
    side: RelationshipSide;
    /** 文書座標から計算用の座標への変換。 */
    forward: (p: Point) => Point;
    /** 計算用の座標から文書座標への変換。 */
    back: (p: Point) => Point;
}

/**
 * 下・上・右・左の順の候補。同じ長さの候補が複数あるときは先に並ぶものを選ぶ（下の縁から出す従来の形を優先する）。
 * 右の候補は文書の X を計算用の Y に、左の候補は文書の -X を計算用の Y に移す。
 * 符号を反転すると 0 が -0 になり、SVG の path に「-0」と書かれるため、0 を足して +0 にそろえる。
 */
const SIDE_TRANSFORMS: readonly SideTransform[] = [
    { side: 'bottom', forward: (p) => ({ x: p.x, y: p.y }), back: (p) => ({ x: p.x, y: p.y }) },
    { side: 'top', forward: (p) => ({ x: p.x, y: -p.y + 0 }), back: (p) => ({ x: p.x, y: -p.y + 0 }) },
    { side: 'right', forward: (p) => ({ x: p.y, y: p.x }), back: (p) => ({ x: p.y, y: p.x }) },
    { side: 'left', forward: (p) => ({ x: p.y, y: -p.x + 0 }), back: (p) => ({ x: -p.y + 0, y: p.x }) }
];

/**
 * 矩形を座標変換し、変換後の 2 隅から矩形を作り直す。
 * @param rect - 変換する矩形。
 * @param transform - 点の変換。
 * @returns 変換後の矩形。
 */
function transformRect(rect: GeometryRect, transform: (p: Point) => Point): GeometryRect {
    const a = transform({ x: rect.x, y: rect.y });
    const b = transform({ x: rect.x + rect.w, y: rect.y + rect.h });
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

/**
 * 2 つの矩形の内部が重なるかを返す。縁が接するだけの場合は重ならないものとする。
 * @param a - 矩形。
 * @param b - 矩形。
 * @returns 内部が重なれば true。
 */
function rectsOverlap(a: GeometryRect, b: GeometryRect): boolean {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** すでに置いた関連線のうち、後の線のレーン位置の判定に使うもの（文書座標）。 */
interface PlacedRelationship {
    /** レーン（両端の脚をつなぐ区間）の両端。 */
    lane: [Point, Point];
    /** ラベルの矩形。ラベルがなければ null。 */
    label: GeometryRect | null;
    /** 線がトピックに出入りする 2 点。後の線は同じ点から出さず、脚が重なって 1 本に見えないようにする。 */
    ports: [Point, Point];
}

/** 外接矩形を前もって求めた接続線の折れ線。経路の候補ごとに範囲外の接続線を矩形だけで除外するために使う。 */
interface PreparedEdge {
    /** 折れ線の頂点。 */
    points: ReadonlyArray<Point>;
    /** 折れ線全体の外接矩形の左端。 */
    left: number;
    /** 右端。 */
    right: number;
    /** 上端。 */
    top: number;
    /** 下端。 */
    bottom: number;
}

/**
 * 1 つの方向について、全線で共通の障害物と接続点を計算用の座標へ変換したもの。
 * relationshipRouteGeometries で方向ごとに 1 回だけ作り、関連線の本数だけ変換し直さないようにする。
 */
interface PreparedSide {
    /** 方向の座標変換。 */
    transform: SideTransform;
    /** 変換済みの障害物（トピックと、トピック以外の矩形。後者の ID は空）。左端の X 座標の昇順に並べる。 */
    obstacles: ReadonlyArray<{ id: string; rect: GeometryRect }>;
    /** 障害物の幅の最大値。左端の X 座標から、範囲に重なり得る障害物を二分探索で絞り込むために使う。 */
    maxWidth: number;
    /** 変換済みの接続点を、Y 座標を四捨五入した値ごとに X 座標の一覧にまとめたもの。出入口の重なりの確認を速くするために使う。 */
    anchorsByY: ReadonlyMap<number, number[]>;
}

/** 1 つの方向の候補の計算結果（文書座標）。 */
interface RelationshipCandidate {
    /** 比較に使う長さ。脚が他のトピックを横切る場合と、左右の縁から出す場合は加算する。 */
    cost: number;
    /** 折れ線の頂点。 */
    points: Point[];
    /** 線を出し入れする縁。 */
    side: RelationshipSide;
    /** レーンの両端。 */
    lane: [Point, Point];
    /** ラベルの基準点と位置。 */
    label: { x: number; y: number; anchor: 'start' | 'middle' | 'end' };
    /** ラベルの矩形。ラベルがなければ null。 */
    labelRect: GeometryRect | null;
}

/**
 * 1 つの方向について、両端の縁から出してレーンでつなぐ最短の経路を求める。
 * レーンは両端の縁から RELATIONSHIP_ROUTE_GAP 離れた位置から始め、レーンが他のトピック・親子の接続線の平行な部分・
 * すでに置いた線のレーンやラベルに近すぎる間は、ぶつかった物の向こう側へ移して判定し直す
 * （移す向きは常に端点から離れる向きのため必ず終わる）。ラベルはレーンの外側（端点と反対側）に置き、
 * 外側が空いていなければ内側（端点とレーンの間）に置く。それぞれレーンに沿って、中央に最も近い空いている位置に置く。
 * どこにも置けない場合だけ、中央の外側でぶつかった物の向こうへレーンを移す。
 * 線を出す位置が親子の接続線の付く点や、すでに置いた線の出入口と重なる場合は、相手側へずらして重ならないようにする。
 * 縁からレーンまでの脚が他のトピックを横切る場合は、横切る数に応じて長さを大きく加算する。
 * @param request - 関連線の入力。
 * @param prepared - 候補の方向の座標変換と、変換済みの障害物・接続点。
 * @param placed - すでに置いた関連線。
 * @param connectors - 親子の接続線。
 * @param edges - 外接矩形を求めた親子の接続線の折れ線（connectors.edges を relationshipRouteGeometries で 1 回だけ前処理したもの）。
 * @returns 文書座標の候補。
 */
function relationshipCandidate(request: RelationshipRouteRequest, prepared: PreparedSide,
    placed: readonly PlacedRelationship[], connectors: RelationshipConnectors, edges: readonly PreparedEdge[]): RelationshipCandidate {
    const transform = prepared.transform;
    const from = transformRect(request.from.rect, transform.forward);
    const to = transformRect(request.to.rect, transform.forward);
    const obstacles = prepared.obstacles;
    const vertical = transform.side === 'top' || transform.side === 'bottom';
    const startY = from.y + from.h;
    const endY = to.y + to.h;
    let startX = from.x + from.w / 2;
    let endX = to.x + to.w / 2;
    const placedPorts = placed.flatMap((item) => item.ports).map(transform.forward);
    /**
     * 線を出す位置が接続線の付く点やすでに置いた線の出入口と重なる場合に、縁の範囲内で相手側へずらした X 座標を返す。
     * ずらした先も使われていれば同じ幅ずつさらにずらし、縁の端まで空きがなければ反対側も試す。どこも空いていなければ中央のまま。
     * @param x - 縁の中央の X 座標。
     * @param y - 縁の Y 座標。
     * @param rect - 線を出すトピックの矩形。
     * @param toward - 相手側の X 座標。
     * @returns ずらした後の X 座標。重ならなければ x のまま。
     */
    const avoidAnchor = (x: number, y: number, rect: GeometryRect, toward: number): number => {
        const shift = Math.min(RELATIONSHIP_ENDPOINT_ESCAPE, rect.w / 4);
        // Y の差が 1 未満の接続点は、四捨五入した Y が前後 1 以内に入るため、その 3 つの一覧だけを調べる
        const near = [-1, 0, 1].flatMap((d) => prepared.anchorsByY.get(Math.round(y) + d) || []);
        const used = (px: number): boolean => near.some((ax) => Math.abs(ax - px) < shift / 2)
            || placedPorts.some((a) => Math.abs(a.y - y) < 1 && Math.abs(a.x - px) < shift / 2);
        if (!used(x)) return x;
        const first = toward >= x ? 1 : -1;
        for (const direction of [first, -first]) {
            for (let px = x + direction * shift; px > rect.x && px < rect.x + rect.w; px += direction * shift) {
                if (!used(px)) return px;
            }
        }
        return x;
    };
    const centerStart = startX;
    startX = avoidAnchor(startX, startY, from, endX);
    endX = avoidAnchor(endX, endY, to, centerStart);
    if (Math.abs(startX - endX) < 1) {
        // 同じ位置から 2 本の脚が重なって 1 本に見えないよう、それぞれの縁の範囲内で左右へずらす
        startX -= Math.min(RELATIONSHIP_ENDPOINT_ESCAPE, from.w / 4);
        endX += Math.min(RELATIONSHIP_ENDPOINT_ESCAPE, to.w / 4);
    }
    const low = Math.min(startX, endX);
    const high = Math.max(startX, endX);
    const middle = (low + high) / 2;
    const hasLabel = request.labelWidth > 0;
    // 上下の候補では横書きの文字がレーンに沿い、左右の候補ではレーンと直交する
    const labelAlong = !hasLabel ? 0 : vertical ? request.labelWidth : RELATIONSHIP_LABEL_HEIGHT;
    const labelAcross = !hasLabel ? 0
        : vertical ? RELATIONSHIP_LABEL_GAP + RELATIONSHIP_LABEL_HEIGHT / 2 : RELATIONSHIP_LABEL_HEIGHT / 2 + request.labelWidth;
    const placedLanes = placed.map((item) => item.lane.map(transform.forward) as [Point, Point])
        .filter(([a, b]) => Math.abs(a.y - b.y) < 0.5);
    const placedLabels = placed.flatMap((item) => item.label ? [transformRect(item.label, transform.forward)] : []);
    // レーンと平行な（計算用の座標で水平な）接続線だけを判定に使う。子が 1 つの組織図では横の連結線の長さが 0 になるため除く
    const connectorLines = connectors.segments.map(([a, b]) => [transform.forward(a), transform.forward(b)] as [Point, Point])
        .filter(([a, b]) => Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 0.5);
    /**
     * 帯（レーンの線、またはラベルの置き場所）にぶつかる物があれば、その物を避けるためにレーンを移す先の Y を返す。
     * 移す先は常に現在のレーンより端点から遠い位置にする（判定の繰り返しを必ず終わらせるため）。
     * @param band - 調べる帯。高さ 0 はレーンの線そのもの。
     * @param laneY - 現在のレーンの Y 座標。
     * @param candidates - 調べる障害物。省略時は nearObstacles。ラベルの置き場所を多数試すときは、帯の高さに重なるものだけを
     *   先に絞り込んで渡し、候補位置ごとに全障害物を調べ直さないようにする。
     * @returns 移す先の Y 座標。ぶつかる物がなければ null。
     */
    const conflict = (band: GeometryRect, laneY: number,
        candidates: ReadonlyArray<{ id: string; rect: GeometryRect }> = nearObstacles): number | null => {
        let next: number | null = null;
        /**
         * 移す先の候補を記録する。複数ある場合は最も遠いものを使う。
         * @param y - 移す先の候補。
         */
        const push = (y: number): void => {
            next = Math.max(next ?? y, y, laneY + 1);
        };
        // 高さ 0 の帯（レーンの線）も、内部が重なる場合だけをぶつかると判定する（縁ちょうどは通れる）
        const probe = band;
        if (band.h === 0 && candidates === nearObstacles) {
            // レーンの線は、まとめて求めた区間の内側にあるときだけぶつかる（区間の端ちょうどは通れる）
            const blocked = intervalContaining(lineBlocks, band.y);
            if (blocked !== null) push(blocked);
        } else for (const obstacle of candidates) {
            const r = obstacle.rect;
            const inflated = {
                x: r.x - RELATIONSHIP_TOPIC_CLEARANCE, y: r.y - RELATIONSHIP_TOPIC_CLEARANCE,
                w: r.w + RELATIONSHIP_TOPIC_CLEARANCE * 2, h: r.h + RELATIONSHIP_TOPIC_CLEARANCE * 2
            };
            if (rectsOverlap(inflated, probe)) push(inflated.y + inflated.h);
        }
        for (const [a, b] of placedLanes) {
            const left = Math.min(a.x, b.x);
            const right = Math.max(a.x, b.x);
            const near = band.h === 0 ? Math.abs(a.y - laneY) < RELATIONSHIP_LANE_SPACING
                : a.y > band.y - 4 && a.y < band.y + band.h + 4;
            if (left < band.x + band.w && band.x < right && near) push(Math.max(laneY, a.y) + RELATIONSHIP_LANE_SPACING);
        }
        for (const label of placedLabels) {
            if (rectsOverlap(label, { ...band, y: band.y - 4, h: band.h + 8 })) push(label.y + label.h + 4);
        }
        for (const [a, b] of connectorLines) {
            const left = Math.min(a.x, b.x);
            const right = Math.max(a.x, b.x);
            if (left < band.x + band.w && band.x < right
                && a.y > band.y - RELATIONSHIP_CONNECTOR_CLEARANCE && a.y < band.y + band.h + RELATIONSHIP_CONNECTOR_CLEARANCE) {
                push(a.y + RELATIONSHIP_CONNECTOR_CLEARANCE);
            }
        }
        return next;
    };
    // レーン・ラベル・脚が通り得る横の範囲と、端点より手前（計算用の座標で上）を除いた障害物だけを判定に使う。
    // トピックが多い文書で、レーンを移すたびに全トピックを調べ直さないための絞り込みで、結果は変わらない
    // （範囲外の障害物は帯とも脚とも重ならない）
    const reachLeft = Math.min(low, middle - labelAlong / 2) - RELATIONSHIP_TOPIC_CLEARANCE;
    const reachRight = Math.max(high, middle + labelAlong / 2) + RELATIONSHIP_TOPIC_CLEARANCE;
    const reachTop = Math.min(startY, endY) - labelAcross - RELATIONSHIP_TOPIC_CLEARANCE;
    // 障害物は左端の X 座標の昇順に並んでいるため、左端が reachLeft - maxWidth より右で reachRight より左のものだけを調べる
    const nearObstacles: Array<{ id: string; rect: GeometryRect }> = [];
    for (let i = lowerBoundByX(obstacles, reachLeft - prepared.maxWidth); i < obstacles.length; i++) {
        const { rect } = obstacles[i];
        if (rect.x >= reachRight) break;
        if (rect.x + rect.w > reachLeft && rect.y + rect.h > reachTop) nearObstacles.push(obstacles[i]);
    }
    // レーンの線（高さ 0 の帯）がトピックにぶつかる高さの区間を、候補ごとに 1 回だけまとめて求める。
    // レーンを 1 段移すたびに全トピックを調べ直すと、トピック数の 2 乗に比例して遅くなるため
    // レーンは端点から離れる向きにだけ移るため、レーンの開始位置より手前で終わる障害物は区間に含めない
    const laneStart = Math.max(startY, endY) + RELATIONSHIP_ROUTE_GAP;
    const lineBlocks = mergeIntervals(nearObstacles
        .filter(({ rect }) => rect.x - RELATIONSHIP_TOPIC_CLEARANCE < high && low < rect.x + rect.w + RELATIONSHIP_TOPIC_CLEARANCE
            && rect.y + rect.h + RELATIONSHIP_TOPIC_CLEARANCE > laneStart)
        .map(({ rect }) => [rect.y - RELATIONSHIP_TOPIC_CLEARANCE, rect.y + rect.h + RELATIONSHIP_TOPIC_CLEARANCE] as [number, number]));
    let laneY = Math.max(startY, endY) + RELATIONSHIP_ROUTE_GAP;
    let labelInside = false;
    let labelCenter = middle;
    // ラベルの中心を置ける範囲。ラベルがレーンの範囲からはみ出さない位置に限る（レーンがラベルより短い場合は中央だけ）
    const reach = Math.max(0, (high - low - labelAlong) / 2);
    /**
     * ラベルの帯（高さは bandTop から labelAcross）について、conflict と同じ条件でぶつかる物ごとに、ラベルの中心を置けない
     * X の開区間を集める。帯の高さが決まれば、ぶつかるかどうかは X の範囲が重なるかだけで決まるため、中心の候補を 1 つずつ
     * 試さずに、置ける位置を区間の計算で直接求められる。
     * @param bandTop - 帯の上端（計算用の座標）。
     * @returns 中心を置けない開区間の一覧。
     */
    const blockedCenters = (bandTop: number): Array<[number, number]> => {
        const bandBottom = bandTop + labelAcross;
        const half = labelAlong / 2;
        const blocked: Array<[number, number]> = [];
        for (const { rect } of nearObstacles) {
            if (rect.y - RELATIONSHIP_TOPIC_CLEARANCE < bandBottom && rect.y + rect.h + RELATIONSHIP_TOPIC_CLEARANCE > bandTop) {
                blocked.push([rect.x - RELATIONSHIP_TOPIC_CLEARANCE - half, rect.x + rect.w + RELATIONSHIP_TOPIC_CLEARANCE + half]);
            }
        }
        for (const [a, b] of placedLanes) {
            if (a.y > bandTop - 4 && a.y < bandBottom + 4) blocked.push([Math.min(a.x, b.x) - half, Math.max(a.x, b.x) + half]);
        }
        for (const label of placedLabels) {
            if (label.y < bandBottom + 4 && bandTop - 4 < label.y + label.h) blocked.push([label.x - half, label.x + label.w + half]);
        }
        for (const [a, b] of connectorLines) {
            if (a.y > bandTop - RELATIONSHIP_CONNECTOR_CLEARANCE && a.y < bandBottom + RELATIONSHIP_CONNECTOR_CLEARANCE) {
                blocked.push([Math.min(a.x, b.x) - half, Math.max(a.x, b.x) + half]);
            }
        }
        return blocked;
    };
    for (let step = 0; step < RELATIONSHIP_MAX_LANE_STEPS; step++) {
        const lineNext = conflict({ x: low, y: laneY, w: high - low, h: 0 }, laneY);
        if (lineNext !== null) {
            laneY = lineNext;
            continue;
        }
        if (!hasLabel) break;
        // 外側を優先し、中央に最も近い空いている位置を探す。内側に置く場合も、端点のトピックからは
        // RELATIONSHIP_TOPIC_CLEARANCE 離れていなければならない
        let found = false;
        for (const inside of [false, true]) {
            const center = nearestFreeCenter(blockedCenters(inside ? laneY - labelAcross : laneY), middle - reach, middle + reach, middle);
            if (center !== null) {
                labelInside = inside;
                labelCenter = center;
                found = true;
                break;
            }
        }
        if (found) break;
        // どこにも置けない場合は、中央の外側でぶつかった物の向こうへレーンを移す
        laneY = conflict({ x: middle - labelAlong / 2, y: laneY, w: labelAlong, h: labelAcross }, laneY) ?? laneY + 1;
    }
    /**
     * 縁からレーンまでの脚が横切るトピックの数を返す。脚を出すトピック自身は数えない。
     * @param x - 脚の X 座標。
     * @param y - 脚の始まりの Y 座標（縁の位置）。
     * @param ownId - 脚を出すトピックの ID。
     * @returns 横切るトピックの数。
     */
    const legCollisions = (x: number, y: number, ownId: string): number => nearObstacles.filter((obstacle) =>
        obstacle.id !== ownId && rectsOverlap(obstacle.rect, { x: x - 0.5, y, w: 1, h: laneY - y })).length;
    const collisions = legCollisions(startX, startY, request.from.id) + legCollisions(endX, endY, request.to.id);
    const length = (laneY - startY) + (laneY - endY) + (high - low);
    const points = [
        { x: startX, y: startY }, { x: startX, y: laneY }, { x: endX, y: laneY }, { x: endX, y: endY }
    ].map(transform.back);
    const crossings = edgeCrossings(points, edges);
    const cost = length + collisions * RELATIONSHIP_COLLISION_PENALTY + crossings * RELATIONSHIP_EDGE_CROSSING_PENALTY
        + (vertical ? 0 : RELATIONSHIP_SIDE_PENALTY);
    const lane: [Point, Point] = [transform.back({ x: low, y: laneY }), transform.back({ x: high, y: laneY })];
    const direction = labelInside ? -1 : 1;
    let label: RelationshipCandidate['label'];
    if (vertical) {
        const p = transform.back({ x: labelCenter, y: laneY + direction * RELATIONSHIP_LABEL_GAP });
        label = { x: p.x, y: p.y, anchor: 'middle' };
    } else {
        // 縦のレーンの横に、レーンから少し離して横書きのラベルを置く。外側か内側かで文字の揃えを反転する
        const p = transform.back({ x: labelCenter, y: laneY + direction * RELATIONSHIP_LABEL_HEIGHT / 2 });
        const outward = transform.side === 'right' ? 'start' : 'end';
        const inward = transform.side === 'right' ? 'end' : 'start';
        label = { x: p.x, y: p.y, anchor: labelInside ? inward : outward };
    }
    return { cost, points, side: transform.side, lane, label, labelRect: hasLabel ? labelRect(label, request.labelWidth) : null };
}

/**
 * 1 つの方向の経路の長さの下限を返す。レーンは端点の縁から RELATIONSHIP_ROUTE_GAP 以上離れ、脚とレーンの長さは
 * 縁の中央どうしの距離から出入口のずらし（各 RELATIONSHIP_ENDPOINT_ESCAPE 以内）を引いた長さ以上になるため、実際の長さはこれ以上になる。
 * @param request - 関連線の入力。
 * @param transform - 方向の座標変換。
 * @returns 下限（左右の縁から出す方向は RELATIONSHIP_SIDE_PENALTY を含む）。
 */
function relationshipLowerBound(request: RelationshipRouteRequest, transform: SideTransform): number {
    const from = transformRect(request.from.rect, transform.forward);
    const to = transformRect(request.to.rect, transform.forward);
    const startY = from.y + from.h;
    const endY = to.y + to.h;
    const laneY = Math.max(startY, endY) + RELATIONSHIP_ROUTE_GAP;
    const span = Math.max(0, Math.abs((from.x + from.w / 2) - (to.x + to.w / 2)) - RELATIONSHIP_ENDPOINT_ESCAPE * 2);
    const vertical = transform.side === 'top' || transform.side === 'bottom';
    return (laneY - startY) + (laneY - endY) + span + (vertical ? 0 : RELATIONSHIP_SIDE_PENALTY);
}

/**
 * 置けない開区間を避けて、範囲 [min, max] の中で preferred に最も近い位置を返す。等距離なら小さい方（左）を選ぶ。
 * 開区間の端ちょうどの位置は置ける（ラベルとぶつかる物が接するだけの位置）。
 * @param blocked - 置けない開区間。
 * @param min - 範囲の最小値。
 * @param max - 範囲の最大値。
 * @param preferred - 望ましい位置（範囲の中にあること）。
 * @returns 位置。範囲の中に置ける位置がなければ null。
 */
export function nearestFreeCenter(blocked: Array<[number, number]>, min: number, max: number, preferred: number): number | null {
    const merged = mergeIntervals(blocked.filter(([start, end]) => end > min && start < max));
    /**
     * 位置が置ける（どの開区間の内側にもなく、範囲の中にある）かを返す。
     * @param value - 位置。
     * @returns 置ければ true。
     */
    const free = (value: number): boolean => value >= min && value <= max && intervalContaining(merged, value) === null;
    if (free(preferred)) return preferred;
    // 置ける位置の候補は、範囲の両端と、各区間の両端だけ（その間はどれかの区間の内側か、より遠い）
    const candidates = [min, max, ...merged.flatMap(([start, end]) => [start, end])].filter(free);
    if (!candidates.length) return null;
    candidates.sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b);
    return candidates[0];
}

/**
 * 左端の X 座標の昇順に並んだ障害物から、左端が value 以上になる最初の位置を二分探索で返す。
 * @param sorted - 左端の X 座標の昇順の障害物。
 * @param value - X 座標。
 * @returns 位置（すべて value 未満なら配列の長さ）。
 */
function lowerBoundByX(sorted: ReadonlyArray<{ rect: GeometryRect }>, value: number): number {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid].rect.x < value) lo = mid + 1; else hi = mid;
    }
    return lo;
}

/**
 * 区間を開始位置の順に並べ、重なる区間をまとめる。
 * @param intervals - [開始, 終了] の区間。
 * @returns 重ならない区間の、開始位置の昇順の一覧。
 */
function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
    intervals.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of intervals) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) {
            last[1] = Math.max(last[1], end);
        } else {
            merged.push([start, end]);
        }
    }
    return merged;
}

/**
 * 位置を内側（端を含まない）に含む区間の終了位置を返す。二分探索で求める。
 * @param merged - mergeIntervals で作った、重ならない区間の昇順の一覧。
 * @param value - 位置。
 * @returns 含む区間の終了位置。含む区間がなければ null。
 */
function intervalContaining(merged: ReadonlyArray<[number, number]>, value: number): number | null {
    let lo = 0;
    let hi = merged.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [start, end] = merged[mid];
        if (value <= start) {
            hi = mid - 1;
        } else if (value >= end) {
            lo = mid + 1;
        } else {
            return end;
        }
    }
    return null;
}

/**
 * 2 つの線分が端点以外で交わるかを返す。端点で接するだけの場合（接続線がトピックの縁に付く点など）は交わらないものとする。
 * @param a - 線分の始点。
 * @param b - 線分の終点。
 * @param c - もう一方の線分の始点。
 * @param d - もう一方の線分の終点。
 * @returns 内部で交われば true。平行・重なりの場合は false。
 */
function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
    const cross = (o: Point, p: Point, q: Point): number => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
    const d1 = cross(c, d, a);
    const d2 = cross(c, d, b);
    const d3 = cross(a, b, c);
    const d4 = cross(a, b, d);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/**
 * 関連線の折れ線が親子の接続線と交差する回数を返す。
 * 外接矩形が関連線の線分と重なる接続線だけを頂点ごとに調べるため、計算量はほぼ関連線の近くにある接続線の数に比例する。
 * @param points - 関連線の頂点。
 * @param edges - 外接矩形を求めた親子の接続線の折れ線。
 * @returns 交差の回数。
 */
function edgeCrossings(points: readonly Point[], edges: readonly PreparedEdge[]): number {
    let count = 0;
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
        const top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
        for (const edge of edges) {
            // 折れ線全体の外接矩形が線分の範囲と重ならなければ、頂点ごとの判定を省く
            if (edge.right < left || edge.left > right || edge.bottom < top || edge.top > bottom) continue;
            const line = edge.points;
            for (let j = 1; j < line.length; j++) {
                const c = line[j - 1];
                const d = line[j];
                // 範囲が重ならない線分は交差の判定を省く
                if (Math.max(c.x, d.x) < left || Math.min(c.x, d.x) > right || Math.max(c.y, d.y) < top || Math.min(c.y, d.y) > bottom) continue;
                if (segmentsCross(a, b, c, d)) count++;
            }
        }
    }
    return count;
}

/**
 * ラベルの基準点と文字幅から、ラベルが占める矩形を返す。
 * @param label - ラベルの基準点と位置。
 * @param width - 文字幅。
 * @returns ラベルの矩形。
 */
function labelRect(label: { x: number; y: number; anchor: 'start' | 'middle' | 'end' }, width: number): GeometryRect {
    const x = label.anchor === 'start' ? label.x : label.anchor === 'end' ? label.x - width : label.x - width / 2;
    return { x, y: label.y - RELATIONSHIP_LABEL_HEIGHT / 2, w: width, h: RELATIONSHIP_LABEL_HEIGHT };
}

/**
 * 関連線の経路をまとめて求める。各線について、両端のトピックの下・上・右・左の縁から出してレーンでつなぐ 4 つの候補のうち、
 * 他のトピックを横切らず、最も短いものを選ぶ。親子の接続線と重ならないよう、接続線の付く点と直線の部分も避ける。端点の間が近い線から順に置き、後の線は先に置いた線のレーンとラベルを避ける。
 * 置き終えた後、縦の線分が他の線の横の線分と交差する位置に隙間を空けて、交差を接続と区別できるようにする。
 * 計算量は、線の数を R、トピックの数を N として、1 本あたりレーンの移動回数（最大 N + R 程度）× N に比例する。
 * @param requests - 文書に保存された順の関連線。端点が表示されない線は null。
 * @param topics - 表示中のすべてのトピック。
 * @param connectors - 親子の接続線。省略時は接続線を考慮しない。
 * @returns 入力と同じ順の経路。入力が null の位置は null。
 */
export function relationshipRouteGeometries(requests: ReadonlyArray<RelationshipRouteRequest | null>,
    topics: readonly RelationshipTopic[],
    connectors: RelationshipConnectors = { segments: [], anchors: [] }): Array<RelationshipRouteGeometry | null> {
    const order = requests.flatMap((request, index) => request ? [{ request, index }] : []);
    /**
     * 端点の中心どうしの距離。近い線ほど内側に置くための並び替えに使う。
     * @param request - 関連線の入力。
     * @returns 距離（マンハッタン距離）。
     */
    const span = (request: RelationshipRouteRequest): number => {
        const a = request.from.rect;
        const b = request.to.rect;
        return Math.abs((a.x + a.w / 2) - (b.x + b.w / 2)) + Math.abs((a.y + a.h / 2) - (b.y + b.h / 2));
    };
    order.sort((a, b) => span(a.request) - span(b.request) || a.index - b.index);
    const placed: PlacedRelationship[] = [];
    const chosen: Array<RelationshipCandidate | null> = new Array(requests.length).fill(null);
    // 接続線の外接矩形は線の数・候補の数によらず 1 回だけ求める
    const edges: PreparedEdge[] = (connectors.edges || []).filter((edge) => edge.length > 1).map((edge) => ({
        points: edge,
        left: Math.min(...edge.map((q) => q.x)),
        right: Math.max(...edge.map((q) => q.x)),
        top: Math.min(...edge.map((q) => q.y)),
        bottom: Math.max(...edge.map((q) => q.y))
    }));
    // トピック以外の障害物は、どの端点の ID とも一致しない空の ID で扱い、脚の判定から除外されないようにする
    const sides: PreparedSide[] = SIDE_TRANSFORMS.map((transform) => {
        const obstacles = [
            ...topics.map((topic) => ({ id: topic.id, rect: transformRect(topic.rect, transform.forward) })),
            ...(connectors.obstacles || []).map((rect) => ({ id: '', rect: transformRect(rect, transform.forward) }))
        ].sort((a, b) => a.rect.x - b.rect.x);
        const anchorsByY = new Map<number, number[]>();
        for (const anchor of connectors.anchors) {
            const q = transform.forward(anchor);
            const key = Math.round(q.y);
            const list = anchorsByY.get(key);
            if (list) list.push(q.x); else anchorsByY.set(key, [q.x]);
        }
        return {
            transform,
            obstacles,
            maxWidth: obstacles.reduce((max, { rect }) => Math.max(max, rect.w), 0),
            anchorsByY
        };
    });
    for (const { request, index } of order) {
        // 各方向の長さの下限（レーンを端点の縁から RELATIONSHIP_ROUTE_GAP の位置に置けた場合の長さ）の小さい順に計算し、
        // 下限がすでに見つかった経路の長さを超える方向は計算を省く。同じ長さの場合は SIDE_TRANSFORMS の順を優先するため、
        // 比較は (長さ, 方向の順) で行い、選ばれる経路は全方向を計算した場合と同じになる
        const bounds = sides.map((side, order) => ({ side, order, bound: relationshipLowerBound(request, side.transform) }))
            .sort((a, b) => a.bound - b.bound || a.order - b.order);
        let best: RelationshipCandidate | null = null;
        let bestOrder = 0;
        for (const { side, order, bound } of bounds) {
            if (best && (bound > best.cost || (bound === best.cost && order > bestOrder))) continue;
            const candidate = relationshipCandidate(request, side, placed, connectors, edges);
            if (!best || candidate.cost < best.cost || (candidate.cost === best.cost && order < bestOrder)) {
                best = candidate;
                bestOrder = order;
            }
        }
        chosen[index] = best;
        placed.push({ lane: best!.lane, label: best!.labelRect, ports: [best!.points[0], best!.points[best!.points.length - 1]] });
    }
    const allPoints = chosen.map((candidate) => candidate ? candidate.points : null);
    return chosen.map((candidate, index) => {
        if (!candidate) return null;
        const points = candidate.points;
        const path = relationshipPathWithGaps(points, allPoints.filter((other, otherIndex) => other && otherIndex !== index) as Point[][]);
        const xs = points.map((p) => p.x);
        const ys = points.map((p) => p.y);
        if (candidate.labelRect) {
            xs.push(candidate.labelRect.x, candidate.labelRect.x + candidate.labelRect.w);
            ys.push(candidate.labelRect.y, candidate.labelRect.y + candidate.labelRect.h);
        }
        const x = Math.min(...xs) - 2;
        const y = Math.min(...ys) - 2;
        return {
            points,
            path,
            startSide: candidate.side,
            endSide: candidate.side,
            labelX: candidate.label.x,
            labelY: candidate.label.y,
            labelAnchor: candidate.label.anchor,
            bounds: { x, y, w: Math.max(...xs) + 2 - x, h: Math.max(...ys) + 2 - y }
        };
    });
}

/**
 * 折れ線を SVG path にする。縦の線分が他の線の横の線分と交差する位置では、縦の線分に隙間を空ける
 * （横の線分は切らないため、1 つの交差には必ず 1 つの隙間ができる）。
 * @param points - この線の頂点。
 * @param others - 他の線の頂点。
 * @returns 絶対座標の M・L 命令だけを使う SVG path。
 */
function relationshipPathWithGaps(points: readonly Point[], others: readonly Point[][]): string {
    const horizontals: Array<{ y: number; left: number; right: number }> = [];
    for (const other of others) {
        for (let i = 1; i < other.length; i++) {
            const a = other[i - 1];
            const b = other[i];
            if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 0.5) {
                horizontals.push({ y: a.y, left: Math.min(a.x, b.x), right: Math.max(a.x, b.x) });
            }
        }
    }
    let path = `M${points[0].x},${points[0].y}`;
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 0.5) {
            const direction = Math.sign(b.y - a.y);
            const top = Math.min(a.y, b.y);
            const bottom = Math.max(a.y, b.y);
            const centers = horizontals
                .filter((h) => h.left < a.x && a.x < h.right && top + RELATIONSHIP_CROSSING_GAP < h.y && h.y < bottom - RELATIONSHIP_CROSSING_GAP)
                .map((h) => h.y)
                .sort((p, q) => direction > 0 ? p - q : q - p);
            for (const center of centers) {
                path += ` L${a.x},${center - direction * RELATIONSHIP_CROSSING_GAP / 2} M${a.x},${center + direction * RELATIONSHIP_CROSSING_GAP / 2}`;
            }
        }
        path += ` L${b.x},${b.y}`;
    }
    return path;
}
