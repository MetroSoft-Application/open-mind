/**
 * @fileoverview src/shared/drawio.ts の単体テスト。
 *
 * 検証する仕様: mxfile XML の骨格（ルートセル 0・1、重なり順）、図形・線の属性と座標、メモとリンクを UserObject として持つこと、
 * 利用者の入力（< > & " ' 改行）のエスケープ、表示用 SVG のルート要素への content 属性の埋め込みと置き換え、
 * 関連線の経路（M・L・H・V）から draw.io の経由点を取り出す pathPoints。
 * 回帰リスク: エスケープ漏れによる XML の破損や要素の注入、draw.io で開いたときに図データが読めないこと。
 */
import { describe, expect, it } from 'vitest';
import { DRAWIO_SVG_EXTENSION, buildDrawioModel, embedDrawioModel, escapeXmlAttribute, pathPoints } from '../src/shared/drawio';

/**
 * XML 属性のエスケープを戻す。埋め込んだ図データを取り出して検証するために使う。
 * @param value - エスケープ済みの文字列。
 * @returns 元の文字列。
 */
function unescape(value: string): string {
    return value.replace(/&#10;/g, '\n').replace(/&#9;/g, '\t').replace(/&apos;/g, "'").replace(/&quot;/g, '"')
        .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

describe('escapeXmlAttribute', () => {
    it('XML の特殊文字と改行・タブを属性値として安全な形にする', () => {
        expect(escapeXmlAttribute('a<b>&"c"\'d\'\r\ne\tf')).toBe('a&lt;b&gt;&amp;&quot;c&quot;&apos;d&apos;&#10;e&#9;f');
    });
});

describe('buildDrawioModel', () => {
    const model = buildDrawioModel('計画 <A>', {
        underlay: [{ id: 'b1', text: '', x: 0, y: 0, w: 100, h: 50, style: 'dashed=1;' }],
        edges: [{ id: 'e1', source: 't1', target: 't2', style: 'endArrow=none;', points: [{ x: 1.234, y: 5 }] }],
        vertices: [
            { id: 't1', text: '中心\n2 行目', x: 10, y: 20, w: 80, h: 30, style: 'rounded=1;' },
            { id: 't2', text: 'A & "B"', x: 120, y: 20, w: 60, h: 30, style: 'rounded=1;', tooltip: 'メモ <b>', link: 'https://example.com/?a=1&b=2' }
        ]
    }, { width: 300, height: 200, background: '#ffffff' });

    it('非圧縮の mxfile にルートセル 0・1 を持ち、囲み枠・線・トピックの順に重ねる', () => {
        expect(model.startsWith('<mxfile host="Open-Mind" compressed="false">')).toBe(true);
        expect(model).toContain('<mxCell id="0"/><mxCell id="1" parent="0"/>');
        expect(model.indexOf('id="b1"')).toBeLessThan(model.indexOf('id="e1"'));
        expect(model.indexOf('id="e1"')).toBeLessThan(model.indexOf('id="t1"'));
        expect(model).toContain('name="計画 &lt;A&gt;"');
        expect(model).toContain('background="#ffffff"');
    });

    it('図形の座標と大きさ、線の接続先と経由点を書き出す', () => {
        expect(model).toContain('<mxCell id="t1" value="中心&#10;2 行目" style="rounded=1;" vertex="1" parent="1">'
            + '<mxGeometry x="10" y="20" width="80" height="30" as="geometry"/></mxCell>');
        expect(model).toContain('source="t1" target="t2"');
        expect(model).toContain('<Array as="points"><mxPoint x="1.23" y="5"/></Array>');
    });

    it('メモとリンクを持つ図形は UserObject の tooltip・link 属性にし、値をエスケープする', () => {
        expect(model).toContain('<UserObject label="A &amp; &quot;B&quot;" tooltip="メモ &lt;b&gt;" link="https://example.com/?a=1&amp;b=2" id="t2">'
            + '<mxCell style="rounded=1;" vertex="1" parent="1">');
        expect(model).not.toContain('<b>');
    });

    it('画像セルをトピックの子として相対位置で書き出す', () => {
        const m = buildDrawioModel('x', {
            underlay: [], edges: [], vertices: [
                { id: 'topic:1', text: '画像', x: 10, y: 20, w: 100, h: 80, style: 'rounded=1;' },
                { id: 'image:1', parent: 'topic:1', text: '', x: 5, y: 30, w: 90, h: 45, style: 'shape=image;' }
            ]
        }, { width: 200, height: 200 });
        expect(m).toContain('<mxCell id="image:1" value="" style="shape=image;" vertex="1" parent="topic:1">'
            + '<mxGeometry x="5" y="30" width="90" height="45" as="geometry"/></mxCell>');
    });

    it('背景色が #rrggbb でなければ指定しない', () => {
        const m = buildDrawioModel('x', { underlay: [], edges: [], vertices: [] }, { width: 1, height: 1, background: 'red"><script>' });
        expect(m).not.toContain('background=');
    });
});

describe('embedDrawioModel', () => {
    it('ルートの svg 要素に content 属性として図データを埋め込み、取り出すと元の XML に戻る', () => {
        const model = '<mxfile><diagram name="a&amp;b"/></mxfile>';
        const out = embedDrawioModel('<?xml version="1.0"?>\n<svg width="10" height="10"><g><svg/></g></svg>', model);
        const m = /^<\?xml version="1.0"\?>\n<svg content="([^"]*)" width="10" height="10">/.exec(out);
        expect(m).not.toBeNull();
        expect(unescape(m![1])).toBe(model);
        // 入れ子の svg 要素には埋め込まない
        expect(out.split('content=').length).toBe(2);
    });

    it('既存の content 属性は置き換え、svg 要素がなければ例外にする', () => {
        const out = embedDrawioModel('<svg content="old" x="1"></svg>', '<mxfile/>');
        expect(out).toBe('<svg content="&lt;mxfile/&gt;" x="1"></svg>');
        expect(() => embedDrawioModel('<div></div>', '<mxfile/>')).toThrow();
    });

    it('拡張子は .drawio.svg', () => {
        expect(DRAWIO_SVG_EXTENSION).toBe('.drawio.svg');
    });
});

describe('pathPoints', () => {
    it('M・L・H・V の到達点を順に返し、H と V は直前の座標を引き継ぐ', () => {
        expect(pathPoints('M10,20 V80 H-5.5 L3,4')).toEqual([{ x: 10, y: 20 }, { x: 10, y: 80 }, { x: -5.5, y: 80 }, { x: 3, y: 4 }]);
    });

    it('交差点の隙間で区切られた経路（途中の M）も、通る点として順に返す', () => {
        // 関連線は他の線との交差点で縦線を途切れさせるため、M で描き直す区間を含む
        expect(pathPoints('M0,0 V10 M0,18 V40 H50 V0')).toEqual([
            { x: 0, y: 0 }, { x: 0, y: 10 }, { x: 0, y: 18 }, { x: 0, y: 40 }, { x: 50, y: 40 }, { x: 50, y: 0 }
        ]);
    });

    it('曲線などの未対応の命令の数値は無視し、空の経路では空配列を返す', () => {
        expect(pathPoints('M1,2 C3,4 5,6 7,8 V9')).toEqual([{ x: 1, y: 2 }, { x: 1, y: 9 }]);
        expect(pathPoints('')).toEqual([]);
    });
});
