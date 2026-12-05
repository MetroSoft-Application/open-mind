/**
 * @fileoverview 新規作成・書き出しのファイル名の補正と検査（src/extension/file-names.ts）の単体テスト。
 * 検証する仕様: 拡張子 .openmind の補完（大文字小文字を問わない）、空・使えない文字の拒否、既定の名前の連番、
 * 書き出し先の拡張子の補正（.drawio.svg と .md）。
 * 回帰リスク: 補正の誤りは draw.io で開けないファイルや、意図しない上書き・作成失敗になる。
 */
import { describe, expect, it } from 'vitest';
import { correctedFileName, newFileNameProblem, toMindmapFileName, untitledFileName } from '../src/extension/file-names';

describe('toMindmapFileName', () => {
    it('拡張子を補い、前後の空白を除く。既存の拡張子は大文字小文字を問わず重ねない', () => {
        expect(toMindmapFileName(' plan ')).toBe('plan.openmind');
        expect(toMindmapFileName('plan.openmind')).toBe('plan.openmind');
        expect(toMindmapFileName('Plan.OpenMind')).toBe('Plan.OpenMind');
        expect(toMindmapFileName('plan.txt')).toBe('plan.txt.openmind');
        expect(toMindmapFileName('   ')).toBe('');
    });
});

describe('newFileNameProblem', () => {
    it('空の名前と拡張子だけの名前は empty', () => {
        expect(newFileNameProblem('')).toBe('empty');
        expect(newFileNameProblem('  ')).toBe('empty');
        expect(newFileNameProblem('.openmind')).toBe('empty');
    });

    it('Windows で使えない文字・制御文字を含む名前は invalid', () => {
        for (const name of ['a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0001b']) {
            expect(newFileNameProblem(name)).toBe('invalid');
        }
    });

    it('通常の名前・日本語・空白を含む名前は問題なし', () => {
        expect(newFileNameProblem('計画 2027')).toBeUndefined();
        expect(newFileNameProblem('a.b')).toBeUndefined();
    });

    it('`.`・`..` は拡張子を補った名前（..openmind など）として扱い、拒否しない（変更前と同じ挙動）', () => {
        expect(newFileNameProblem('.')).toBeUndefined();
        expect(newFileNameProblem('..')).toBeUndefined();
        expect(toMindmapFileName('..')).toBe('...openmind');
    });
});

describe('untitledFileName', () => {
    it('1 番目は番号なし、2 番目以降は -n を付ける', () => {
        expect([1, 2, 10].map(untitledFileName)).toEqual(['untitled.openmind', 'untitled-2.openmind', 'untitled-10.openmind']);
    });
});

describe('correctedFileName', () => {
    it('すでに拡張子で終わる名前は補正しない（大文字小文字を問わない）', () => {
        expect(correctedFileName('map.drawio.svg', '.drawio.svg', /\.svg$/i)).toBeUndefined();
        expect(correctedFileName('MAP.DRAWIO.SVG', '.drawio.svg', /\.svg$/i)).toBeUndefined();
        expect(correctedFileName('notes.MD', '.md')).toBeUndefined();
    });

    it('draw.io は .svg を取り除いてから .drawio.svg を付ける', () => {
        expect(correctedFileName('map.svg', '.drawio.svg', /\.svg$/i)).toBe('map.drawio.svg');
        expect(correctedFileName('map.SVG', '.drawio.svg', /\.svg$/i)).toBe('map.drawio.svg');
        expect(correctedFileName('map', '.drawio.svg', /\.svg$/i)).toBe('map.drawio.svg');
    });

    it('Markdown は拡張子をそのまま付け足す', () => {
        expect(correctedFileName('notes', '.md')).toBe('notes.md');
        expect(correctedFileName('notes.txt', '.md')).toBe('notes.txt.md');
    });
});
