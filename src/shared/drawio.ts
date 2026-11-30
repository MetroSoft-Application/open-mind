/**
 * @fileoverview マインドマップを draw.io で再編集できる `.drawio.svg` にするための、図データ（mxfile XML）の生成と埋め込み。
 *
 * 実行境界: shared（Webview から使う。DOM・VS Code API・ファイル I/O に依存しない純粋な文字列処理）。
 * 主要な入出力: 図形（DrawioVertex）と線（DrawioEdge）の一覧 -> 非圧縮の mxfile XML -> 表示用 SVG のルート要素の content 属性。
 * 不変条件: draw.io の `*.drawio.svg` は、ルート svg 要素の content 属性に XML 属性としてエスケープした mxfile を持つ。
 *           表示用の SVG と図データは同じ座標系（左上を原点とする px）で作り、draw.io で開いたときの見た目を一致させる。
 *           利用者の入力（トピックのテキスト、メモ、リンク）は必ず XML 属性としてエスケープし、要素として解釈させない。
 */

/** 出力ファイルの拡張子。draw.io と VS Code の Draw.io Integration 拡張がこの拡張子で編集可能な図として開く。 */
export const DRAWIO_SVG_EXTENSION = '.drawio.svg';

/** 図形（mxCell の vertex）。座標は図の左上を原点とする px。 */
export interface DrawioVertex {
    /** 図の中で一意な ID。線の source・target から参照する。 */
    id: string;
    /** 親図形の ID。指定時の座標は親図形の左上を原点とする。 */
    parent?: string;
    /** 表示する文字。改行を含み得る。空なら文字なし。 */
    text: string;
    /** 左端。 */
    x: number;
    /** 上端。 */
    y: number;
    /** 幅。 */
    w: number;
    /** 高さ。 */
    h: number;
    /** draw.io のスタイル（`key=value;` の並び）。呼び出し側が組み立てる。 */
    style: string;
    /** マウスを乗せたときの説明（トピックのメモ）。空なら持たない。 */
    tooltip?: string;
    /** リンク先（http・https・mailto）。空なら持たない。 */
    link?: string;
}

/** 線（mxCell の edge）。端点は図形への接続、または座標で指定する。 */
export interface DrawioEdge {
    /** 図の中で一意な ID。 */
    id: string;
    /** 線に付ける文字。空なら文字なし。 */
    text?: string;
    /** 始点の図形 ID。 */
    source?: string;
    /** 終点の図形 ID。 */
    target?: string;
    /** 始点の座標。source がない場合や、接続位置を固定したい場合に使う。 */
    sourcePoint?: { x: number; y: number };
    /** 終点の座標。 */
    targetPoint?: { x: number; y: number };
    /** 経由点（曲げる位置）。 */
    points?: { x: number; y: number }[];
    /** draw.io のスタイル。 */
    style: string;
}

/**
 * 文字列を XML の属性値として安全な形にする。
 * 改行は draw.io が文字の改行として読む `&#10;` にする（属性値の改行は空白に正規化されるため）。
 * @param value - エスケープする文字列。
 * @returns エスケープ後の文字列。
 */
export function escapeXmlAttribute(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;')
        .replace(/\r\n|\r|\n/g, '&#10;')
        .replace(/\t/g, '&#9;');
}

/**
 * 数値を座標として書き出す。小数第 2 位で丸め、不要な 0 を付けない。
 * @param n - 数値。
 * @returns 文字列表現。数値でなければ "0"。
 */
function num(n: number): string {
    return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '0';
}

/**
 * SVG の path を通る点の一覧にする。関連線の経路を draw.io の経由点に変換するために使う。
 * 前提: 絶対座標の M・L・H・V 命令と、指数表記を含まない 10 進数だけを使う path（関連線の経路の生成結果）。
 * 相対座標・曲線の命令と、読めない数値は無視する。
 * @param d - path の d 属性。
 * @returns 命令ごとの到達点。点がなければ空配列。
 */
export function pathPoints(d: string): { x: number; y: number }[] {
    // 命令はすべての英字を区切りとして読み、未対応の命令（曲線・相対座標など）の数値は下で読み飛ばす
    const tokens = d.match(/[A-Za-z]|-?\d+(?:\.\d+)?/g) || [];
    const points: { x: number; y: number }[] = [];
    let cmd = '';
    let x = 0;
    let y = 0;
    for (let i = 0; i < tokens.length; i++) {
        const tk = tokens[i];
        if (/^[A-Za-z]$/.test(tk)) {
            cmd = tk;
            continue;
        }
        if (cmd === 'H') {
            x = Number(tk);
        } else if (cmd === 'V') {
            y = Number(tk);
        } else if (cmd === 'M' || cmd === 'L') {
            x = Number(tk);
            y = Number(tokens[++i]);
        } else {
            continue;
        }
        points.push({ x, y });
    }
    return points;
}

/**
 * 図形の mxCell を作る。メモかリンクがある場合は、draw.io の UserObject で包み、tooltip・link 属性として持たせる。
 * @param v - 図形。
 * @returns XML 断片。
 */
function vertexXml(v: DrawioVertex): string {
    const geometry = `<mxGeometry x="${num(v.x)}" y="${num(v.y)}" width="${num(v.w)}" height="${num(v.h)}" as="geometry"/>`;
    const style = escapeXmlAttribute(v.style);
    const parent = escapeXmlAttribute(v.parent || '1');
    if (v.tooltip || v.link) {
        const extra = (v.tooltip ? ` tooltip="${escapeXmlAttribute(v.tooltip)}"` : '')
            + (v.link ? ` link="${escapeXmlAttribute(v.link)}"` : '');
        return `<UserObject label="${escapeXmlAttribute(v.text)}"${extra} id="${escapeXmlAttribute(v.id)}">`
            + `<mxCell style="${style}" vertex="1" parent="${parent}">${geometry}</mxCell></UserObject>`;
    }
    return `<mxCell id="${escapeXmlAttribute(v.id)}" value="${escapeXmlAttribute(v.text)}" style="${style}" vertex="1" parent="${parent}">`
        + `${geometry}</mxCell>`;
}

/**
 * 線の mxCell を作る。
 * @param e - 線。
 * @returns XML 断片。
 */
function edgeXml(e: DrawioEdge): string {
    const attrs = [`id="${escapeXmlAttribute(e.id)}"`, `value="${escapeXmlAttribute(e.text || '')}"`,
    `style="${escapeXmlAttribute(e.style)}"`, 'edge="1"', 'parent="1"'];
    if (e.source) {
        attrs.push(`source="${escapeXmlAttribute(e.source)}"`);
    }
    if (e.target) {
        attrs.push(`target="${escapeXmlAttribute(e.target)}"`);
    }
    const parts = ['<mxGeometry relative="1" as="geometry">'];
    if (e.sourcePoint) {
        parts.push(`<mxPoint x="${num(e.sourcePoint.x)}" y="${num(e.sourcePoint.y)}" as="sourcePoint"/>`);
    }
    if (e.targetPoint) {
        parts.push(`<mxPoint x="${num(e.targetPoint.x)}" y="${num(e.targetPoint.y)}" as="targetPoint"/>`);
    }
    if (e.points && e.points.length) {
        parts.push('<Array as="points">' + e.points.map((p) => `<mxPoint x="${num(p.x)}" y="${num(p.y)}"/>`).join('') + '</Array>');
    }
    parts.push('</mxGeometry>');
    return `<mxCell ${attrs.join(' ')}>${parts.join('')}</mxCell>`;
}

/** 図に入れる図形と線。重なり順は underlay、edges、vertices の順（後ろほど手前）。 */
export interface DrawioLayers {
    /** 線より下に描く図形（囲み枠など）。 */
    underlay: DrawioVertex[];
    /** 線。 */
    edges: DrawioEdge[];
    /** 線より上に描く図形（トピック、ラベル、要約の括弧と文字など）。 */
    vertices: DrawioVertex[];
}

/**
 * 図形と線から、非圧縮の mxfile XML を作る。
 * @param name - ページ名（draw.io のタブ名）。
 * @param layers - 図形と線。配列の順と DrawioLayers の順に重なる。
 * @param options - 用紙の大きさと背景色。背景色は `#rrggbb` 以外なら指定しない。
 * @returns mxfile XML。
 */
export function buildDrawioModel(
    name: string,
    layers: DrawioLayers,
    options: { width: number; height: number; background?: string }
): string {
    const background = options.background && /^#[0-9a-f]{6}$/i.test(options.background)
        ? ` background="${options.background}"` : '';
    return [
        '<mxfile host="Open-Mind" compressed="false">',
        `<diagram id="open-mind" name="${escapeXmlAttribute(name)}">`,
        `<mxGraphModel dx="${num(options.width)}" dy="${num(options.height)}" grid="0" gridSize="10" guides="1" tooltips="1" `,
        `connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="${num(options.width)}" pageHeight="${num(options.height)}"`,
        `${background} math="0" shadow="0">`,
        '<root>',
        '<mxCell id="0"/>',
        '<mxCell id="1" parent="0"/>',
        ...layers.underlay.map(vertexXml),
        ...layers.edges.map(edgeXml),
        ...layers.vertices.map(vertexXml),
        '</root>',
        '</mxGraphModel>',
        '</diagram>',
        '</mxfile>'
    ].join('');
}

/**
 * 表示用 SVG のルート svg 要素に、図データを content 属性として埋め込む。既存の content 属性は置き換える。
 * @param svgText - 表示用 SVG（XML 宣言の有無は問わない）。
 * @param model - buildDrawioModel で作った mxfile XML。
 * @returns 図データ入りの SVG。ルートの svg 要素が見つからない場合は例外。
 * @throws ルートの svg 要素がない場合。
 */
export function embedDrawioModel(svgText: string, model: string): string {
    const open = /<svg\b[^>]*>/.exec(svgText);
    if (!open) {
        throw new Error('The SVG root element was not found.');
    }
    const tag = open[0].replace(/\scontent="[^"]*"/, '');
    const withContent = tag.replace(/^<svg\b/, `<svg content="${escapeXmlAttribute(model)}"`);
    return svgText.slice(0, open.index) + withContent + svgText.slice(open.index + open[0].length);
}
