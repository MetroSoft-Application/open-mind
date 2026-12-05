/**
 * @fileoverview Extension Host で作成・書き出すファイルの名前の補正と検査。VS Code API に依存しない純粋な文字列処理。
 *
 * 実行境界: Extension Host（extension.ts から使う。単体テストからも直接呼ぶ）。
 * 主要な入出力: 利用者が入力・選択したファイル名 -> 拡張子を補った名前、または問題の種類。
 * 副作用: なし。ファイルの存在確認は呼び出し側が行う。
 */

/** 新規作成するファイルの拡張子。package.json の customEditors の filenamePattern と一致させる。 */
export const MINDMAP_EXTENSION = '.openmind';

/** ファイル名に使えない文字（Windows の制限に合わせる）と制御文字。 */
const INVALID_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/;

/**
 * 入力されたファイル名に拡張子 .openmind を補う。前後の空白は取り除き、拡張子の大文字小文字は問わない。
 * @param value - 入力されたファイル名。
 * @returns .openmind で終わるファイル名。空なら空文字。
 */
export function toMindmapFileName(value: string): string {
    const name = value.trim();
    if (!name) return '';
    return name.toLowerCase().endsWith(MINDMAP_EXTENSION) ? name : name + MINDMAP_EXTENSION;
}

/**
 * 新規作成するファイル名の書式を検査する（存在の確認は含まない）。
 * @param value - 入力されたファイル名（拡張子は省略可）。
 * 拡張子を補った後の名前で判定するため、`.` や `..` は `..openmind` などの通常の名前として扱う。
 * @returns 空なら 'empty'、使えない文字を含むなら 'invalid'、問題がなければ undefined。
 */
export function newFileNameProblem(value: string): 'empty' | 'invalid' | undefined {
    const name = toMindmapFileName(value);
    if (!name || name === MINDMAP_EXTENSION) return 'empty';
    return INVALID_FILE_NAME.test(name) ? 'invalid' : undefined;
}

/**
 * フォルダ内で n 番目に試す既定のファイル名を返す（untitled.openmind、untitled-2.openmind …）。
 * @param n - 1 から始まる番号。
 * @returns ファイル名。
 */
export function untitledFileName(n: number): string {
    return 'untitled' + (n === 1 ? '' : '-' + n) + MINDMAP_EXTENSION;
}

/**
 * 保存先のファイル名を、必ず指定の拡張子で終わるように補正する。保存ダイアログの拡張子の候補は 1 段しか指定できず、
 * 利用者が別の拡張子を付けたり省いたりすることがあるため。
 * @param name - 保存ダイアログで選ばれたファイル名（フォルダを含まない）。
 * @param extension - 必要な拡張子（例: `.drawio.svg`、`.md`）。大文字小文字は問わない。
 * @param replaceSuffix - 補正の前に取り除く末尾（例: `.drawio.svg` に対する `.svg`）。
 * @returns 補正した名前。すでに拡張子で終わっていれば undefined。
 */
export function correctedFileName(name: string, extension: string, replaceSuffix?: RegExp): string | undefined {
    if (name.toLowerCase().endsWith(extension)) return undefined;
    return (replaceSuffix ? name.replace(replaceSuffix, '') : name) + extension;
}
