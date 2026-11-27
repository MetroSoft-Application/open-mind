/**
 * @fileoverview CHANGELOG.md の各節が短い英文の主要な変更だけで書かれているかを検査する。
 *
 * 対象環境: Node.js 22.12 以降（npm run check から実行）。
 * 検査内容: 「## 」で始まる各節の箇条書きが 1 項目以上 2 項目以内で、各項目が 90 文字以内であること。
 *           参照元（Markdown Easy Visual Editor）の AGENTS.md に定めた CHANGELOG の規則と同じ上限を使う。
 * 失敗条件: CHANGELOG.md がない、節に項目がない・多すぎる、項目が長すぎる場合に違反を出力して非 0 で終了する。
 */
import { readFile } from 'node:fs/promises';

/** 1 節あたりの項目数の上限。 */
const MAX_ITEMS = 2;
/** 1 項目の文字数の上限（先頭の「- 」を除く）。 */
const MAX_LENGTH = 90;

const text = await readFile('CHANGELOG.md', 'utf8');
/** 節の見出しと項目の一覧。 */
const sections = [];
for (const line of text.split(/\r?\n/u)) {
  if (line.startsWith('## ')) {
    sections.push({ title: line.slice(3).trim(), items: [] });
  } else if (line.startsWith('- ') && sections.length) {
    sections.at(-1).items.push(line.slice(2).trim());
  }
}

/** 違反の一覧。 */
const problems = [];
if (!sections.length) {
  problems.push('CHANGELOG.md に「## <バージョン>」の節がありません。');
}
for (const { title, items } of sections) {
  if (items.length === 0 || items.length > MAX_ITEMS) {
    problems.push(`${title}: 項目は 1 から ${MAX_ITEMS} 個にしてください（現在 ${items.length} 個）。`);
  }
  for (const item of items) {
    if (item.length > MAX_LENGTH) {
      problems.push(`${title}: ${MAX_LENGTH} 文字を超える項目があります（${item.length} 文字）: ${item}`);
    }
  }
}

if (problems.length) {
  process.stderr.write(problems.join('\n') + '\n');
  process.exitCode = 1;
} else {
  process.stdout.write(`CHANGELOG.md の検査に合格しました（${sections.length} 節）。\n`);
}
