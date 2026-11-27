/**
 * @fileoverview src/shared/messages.ts と src/shared/locales.json の単体テスト。
 *
 * 検証する仕様: 表示言語の決定（設定値・VS Code の表示言語・未対応時の英語フォールバック）、
 * 全言語の辞書が英語と同じキー構造を持ち空の文言がないこと、`{0}` の置き換え、
 * package.json の openMind.language の選択肢と対応言語の一致。
 * 回帰リスク: 言語追加時のキー漏れによる空表示、設定の選択肢と辞書の不一致、日本語 UI が英語になる判定ミス。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import locales from '../src/shared/locales.json';
import { SUPPORTED_LANGUAGES, format, getMessages, resolveLanguage } from '../src/shared/messages';

/**
 * 辞書の葉（文字列）までのキーをドット区切りで列挙する。
 * @param value - 辞書またはその一部。
 * @param prefix - 親のキー。
 * @returns キーと値の組の一覧。
 */
function leaves(value: unknown, prefix = ''): [string, unknown][] {
    if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => leaves(v, prefix ? prefix + '.' + k : k));
    }
    return [[prefix, value]];
}

describe('resolveLanguage', () => {
    it('auto と未指定は VS Code の表示言語に従い、地域付きの locale は言語部分で判定する', () => {
        expect(resolveLanguage('auto', 'ja')).toBe('ja');
        expect(resolveLanguage(undefined, 'ja-JP')).toBe('ja');
        expect(resolveLanguage('auto', 'zh-cn')).toBe('zh-cn');
        expect(resolveLanguage('auto', 'de_DE')).toBe('de');
    });

    it('明示した設定は VS Code の表示言語より優先する', () => {
        expect(resolveLanguage('en', 'ja')).toBe('en');
        expect(resolveLanguage('ja', 'en')).toBe('ja');
    });

    it('未対応の言語と不正な設定は英語にする', () => {
        expect(resolveLanguage('auto', 'pt-br')).toBe('en');
        expect(resolveLanguage('auto', 'zh-tw')).toBe('en');
        expect(resolveLanguage('xx', 'ja')).toBe('en');
        expect(resolveLanguage(undefined, undefined)).toBe('en');
    });
});

describe('locales', () => {
    it('全言語の辞書が英語と同じキーを持ち、空の文言がない', () => {
        const enKeys = leaves(locales.en).map(([k]) => k).sort();
        for (const language of SUPPORTED_LANGUAGES) {
            const entries = leaves((locales as Record<string, unknown>)[language]);
            expect(entries.map(([k]) => k).sort(), language).toEqual(enKeys);
            for (const [key, value] of entries) {
                expect(typeof value === 'string' && value.trim().length > 0, language + ':' + key).toBe(true);
            }
        }
    });

    it('getMessages は対応言語の辞書を返し、未対応の値では英語を返す', () => {
        expect(getMessages('ja').toolbar.addChild).toBe('子トピック');
        expect(getMessages('en').toolbar.addChild).toBe('Subtopic');
        expect(getMessages('pt')).toBe(getMessages('en'));
    });

    it('package.json の言語設定の選択肢が auto と対応言語に一致する', () => {
        // vitest はリポジトリのルートで実行するため、package.json はカレントディレクトリから読む
        const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
        const setting = pkg.contributes.configuration.properties['openMind.language'];
        expect(setting.enum).toEqual(['auto', ...SUPPORTED_LANGUAGES]);
        expect(setting.default).toBe('auto');
        expect(setting.enumDescriptions).toHaveLength(setting.enum.length);
    });
});

describe('format', () => {
    it('{0} などを引数で置き換え、対応する引数がない位置は残す', () => {
        expect(format('Main Topic {0}', 3)).toBe('Main Topic 3');
        expect(format('{0}/{1}/{2}', 'a', 'b')).toBe('a/b/{2}');
    });
});
