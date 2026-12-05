/**
 * @fileoverview Markdown 変換の階層・画像・参照・エスケープに関する回帰テスト。
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '../src/shared/messages';
import { normalizeDoc } from '../src/shared/model';
import { exportMarkdown } from '../src/shared/markdown';

const m = getMessages('ja');
const png = 'data:image/png;base64,iVBORw0KGgo=';
const image = { data: png, width: 1, height: 1 };

describe('Markdown export', () => {
    it('中心と主トピックを見出し、深い階層をリストにして折りたたまれた子も出す', () => {
        const doc = normalizeDoc({ root: { id: 'root', text: '設計', children: [
            { id: 'main', text: 'フロントエンド', collapsed: true, children: [
                { id: 'sub', text: '画面', children: [{ id: 'deep', text: 'ログイン' }] }
            ] }
        ] }, floating: [{ id: 'float', text: '独立した案' }] });
        const before = JSON.stringify(doc);
        const result = exportMarkdown(doc, '設計.assets', m);
        expect(result.text).toBe('# 設計\n\n## フロントエンド\n\n- 画面\n    - ログイン\n\n## フリートピック\n\n### 独立した案\n');
        expect(result.images).toEqual([]);
        expect(JSON.stringify(doc)).toBe(before);
    });

    it('注釈を共通祖先の近くに置き、関連線の終点と対象だけにアンカーを付ける', () => {
        const doc = normalizeDoc({ root: { id: 'root', text: '設計', children: [
            { id: 'main', text: '画面', children: [
                { id: 'a', text: 'ログイン' }, { id: 'b', text: '設定' },
                { id: 'unused', text: '未参照' }
            ] },
            { id: 'api', text: 'API' }
        ] }, boundaries: [{ id: 'b1', topicIds: ['a', 'b'], text: '認証' }],
        summaries: [{ id: 's1', topicIds: ['b', 'api'], text: '連携' }],
        relationships: [{ id: 'r1', from: 'a', to: 'api', text: '呼び出す' }] });
        const { text } = exportMarkdown(doc, 'design.assets', m);
        expect(text).toContain('- <a id="topic-a"></a>ログイン\n\n    - 関連線 → [API](#topic-api)（呼び出す）');
        expect(text).toContain('- <a id="topic-b"></a>設定');
        expect(text).toContain('> **囲み枠：認証**\n>\n> 対象：[ログイン](#topic-a)、[設定](#topic-b)');
        expect(text.indexOf('> **囲み枠：認証**')).toBeLessThan(text.indexOf('## <a id="topic-api"></a>API'));
        expect(text).toContain('## 注釈\n\n> **要約：連携**\n>\n> 対象：[設定](#topic-b)、[API](#topic-api)');
        expect(text.match(/<a id=/g)).toHaveLength(3);
    });

    it('画像を独立 PNG として扱い、メモ・ラベル・外部リンクも保持する', () => {
        const doc = normalizeDoc({ root: { id: 'root', text: '設計', children: [
            { id: 'main', text: 'UI', children: [
                { id: 'n001', text: '画面\n補足', note: 'メモ1\nメモ2', label: '重要',
                    link: 'https://example.com/a(b)', image: { ...image, displaySize: 100 } }
            ] }
        ] } });
        const result = exportMarkdown(doc, 'assets/設計 (案)', m);
        expect(result.images).toEqual([{ filename: 'n001.png', data: 'iVBORw0KGgo=' }]);
        expect(result.text).toContain('- [画面](https://example.com/a%28b%29) ' + '` 重要 `');
        expect(result.text).toContain('\n    補足\n\n    メモ1  \n    メモ2');
        expect(result.text).toContain('    ![画面 補足](./assets/%E8%A8%AD%E8%A8%88%20%28%E6%A1%88%29/n001.png)');
        expect(result.text).not.toContain('displaySize');
        expect(result.text).not.toContain('<img');
    });

    it('任意の ID とテキストを安全に出力し、衝突・存在しない参照を処理する', () => {
        const doc = normalizeDoc({ root: { id: 'root', text: '<script> & # 見出し', children: [
            { id: '../a', text: '[同名]', image },
            { id: '..\\a', text: '[同名]', image }
        ] }, boundaries: [{ id: 'b', topicIds: ['../a', '..\\a', 'missing'], text: '対象' }],
        relationships: [{ id: 'r', from: 'root', to: 'missing', text: '不明' }] });
        const result = exportMarkdown(doc, 'map.assets', m);
        expect(result.text).toContain('# &lt;script&gt; &amp; \\# 見出し');
        expect(result.text).toContain('](#topic----a)');
        expect(result.text).toContain('](#topic----a-2)');
        expect(result.text).not.toContain('missing');
        expect(result.text).not.toContain('<script>');
        expect(result.images.map((entry) => entry.filename)).toEqual(['---a.png', '---a-2.png']);
    });
});
