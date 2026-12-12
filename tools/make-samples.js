'use strict';

// 生成一组可直接拖进网页的演示照片：星空底噪 + 两张带“飞机亮线”的照片。
// 用法：node tools/make-samples.js [输出目录]
const fs = require('node:fs');
const path = require('node:path');
const { noise, withStreak, png } = require('../test/fixtures');

const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'samples'));
fs.mkdirSync(outDir, { recursive: true });

const files = [
  ['01-stars.png', noise(101)],
  ['02-plane.png', withStreak(102, { row: 260, slope: 0.65, value: 255, width: 2 })],
  ['03-stars.png', noise(103)],
  ['04-plane.png', withStreak(104, { row: 640, slope: -0.4, value: 252, width: 3 })],
  ['05-stars.png', noise(105)],
];

for (const [name, pixels] of files) {
  const target = path.join(outDir, name);
  fs.writeFileSync(target, png(pixels));
  console.log(`${target}  ${fs.statSync(target).size} B`);
}
