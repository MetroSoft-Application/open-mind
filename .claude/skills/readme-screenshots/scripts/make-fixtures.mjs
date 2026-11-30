/**
 * @fileoverview README 撮影用の .openmind 文書を指定のフォルダへ書き出す。内容は README の各画像の説明文に合わせる。
 * 使い方: node make-fixtures.mjs <出力フォルダ>
 * 出力: hero / mindmap / logic / org / floating / annotations / image の各 .openmind。
 * 決定性: トピック ID と埋め込み画像（棒グラフの PNG）は毎回同じ内容になる。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const [outDir] = process.argv.slice(2);
if (!outDir) throw new Error('usage: node make-fixtures.mjs <outDir>');
mkdirSync(outDir, { recursive: true });

/** CRC-32 の表。PNG のチャンクの検査値に使う。 */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/**
 * バイト列の CRC-32 を返す。
 * @param {Buffer} buf - 対象。
 * @returns {number} CRC-32。
 */
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * PNG のチャンクを作る。
 * @param {string} type - チャンクの種類。
 * @param {Buffer} data - 内容。
 * @returns {Buffer} チャンク。
 */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * 貼り付けたスクリーンショットに見立てた棒グラフの PNG（data URI）を作る。
 * @returns {{ data: string, width: number, height: number }} トピックの image に入れる値。
 */
function barChartPng() {
  const width = 320;
  const height = 200;
  const px = Buffer.alloc(width * height * 3, 0xff);
  /** 矩形を塗る。 */
  const rect = (x0, y0, w, h, [r, g, b]) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const i = (y * width + x) * 3;
        px[i] = r; px[i + 1] = g; px[i + 2] = b;
      }
    }
  };
  rect(0, 0, width, height, [246, 248, 252]);
  // 目盛り線と軸
  for (const y of [50, 90, 130]) rect(30, y, 270, 1, [221, 226, 236]);
  rect(30, 170, 270, 2, [120, 130, 150]);
  rect(30, 20, 2, 152, [120, 130, 150]);
  // 棒（週ごとの件数の推移）
  [60, 85, 70, 110, 135].forEach((h, i) => rect(48 + i * 50, 170 - h, 30, h, [43, 154, 200]));
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    px.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
  return { data: 'data:image/png;base64,' + png.toString('base64'), width, height };
}

let n = 0;
/**
 * トピックを作る。
 * @param {string} text - テキスト。
 * @param {object[]} [children] - 子トピック。
 * @param {object} [extra] - 追加の項目（id、image など）。
 * @returns {object} トピック。
 */
const t = (text, children = [], extra = {}) => ({ id: `t${n++}`, text, ...extra, children });

/** 撮影用の文書。キーはファイル名。 */
const docs = {
  'hero.openmind': { version: 1, layout: 'mindmap', theme: 'rainbow', root: { id: 'root', text: 'Product Launch', note: 'Launch plan for the first half of the year.', children: [
    t('Goals', [t('500 customers'), t('Churn < 3%')]),
    t('Research', [t('Competitors'), t('Interviews')]),
    t('Marketing', [t('Website'), t('Press release')]),
    t('Development', [t('MVP'), t('Beta test', [t('Testers')]), t('Security')], { id: 'dev' })
  ] } },
  'mindmap.openmind': { version: 1, layout: 'mindmap', theme: 'rainbow', root: { id: 'root', text: 'Project', children: [
    t('Goals', [t('Metrics', [t('Weekly report')])]), t('Review', [t('Feedback')]), t('Build', [t('Tasks')]), t('Plan', [t('Scope')])
  ] } },
  'logic.openmind': { version: 1, layout: 'logic', theme: 'rainbow', root: { id: 'root', text: 'Project', children: [
    t('Plan', [t('Scope and timing', [t('Milestones')])]), t('Build', [t('Implementation')]), t('Review', [t('Feedback')])
  ] } },
  'org.openmind': { version: 1, layout: 'org', theme: 'rainbow', root: { id: 'root', text: 'Project', children: [
    t('Plan', [t('Scope')]), t('Build', [t('Tasks')]), t('Review', [t('Feedback')])
  ] } },
  'floating.openmind': { version: 1, layout: 'mindmap', theme: 'rainbow', root: { id: 'root', text: 'Project', children: [
    t('Delivery'), t('Planning')
  ] }, floating: [{ id: 'idea', text: 'Unsorted idea', position: { x: -260, y: 120 }, children: [] }] },
  'annotations.openmind': { version: 1, layout: 'logic', theme: 'rainbow',
    boundaries: [{ id: 'bd', topicIds: ['design', 'build', 'test'], text: 'Launch work' }],
    summaries: [{ id: 'sm', topicIds: ['design', 'build', 'test'], text: 'Ready' }],
    relationships: [{ id: 'rl', from: 'test', to: 'release', text: 'Informs' }],
    root: { id: 'root', text: 'Launch', children: [
      { id: 'design', text: 'Design', children: [] }, { id: 'build', text: 'Build', children: [] },
      { id: 'test', text: 'Test', children: [] }, { id: 'release', text: 'Release', children: [] }
    ] } },
  'image.openmind': { version: 1, layout: 'logic', theme: 'rainbow', root: { id: 'root', text: 'Research', children: [
    t('Survey results', [t('Weekly sign-ups', [], { id: 'chart', image: { ...barChartPng(), displaySize: 240 } })]),
    t('Interviews', [t('20 customers')])
  ] } }
};
for (const [name, d] of Object.entries(docs)) writeFileSync(path.join(outDir, name), JSON.stringify(d, null, 2) + '\n');
console.log(Object.keys(docs).join(' '));
