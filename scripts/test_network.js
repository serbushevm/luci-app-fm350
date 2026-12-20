#!/usr/bin/env node
// luci-app-fm350 前端 AT 解析独立回归测试（审查人员自建，替代 PR 描述中未交付的 test_network.js）
//
// 运行：node scripts/test_network.js
// 覆盖：
//   1. GTCCINFO 六种布局的字段定位（服务/邻区 × LTE/NR/WCDMA）
//   2. GTACT 读写回显的位置参数解析（PreferredAct 不进频段列表）
//   3. 阶梯索引换算边界（0 / 255 / maxIdx / 126 / 127）
//   4. 频段编码解码（NR "50"+n / LTE 100+n / UMTS 1..10 / 非法值）
//   5. NR-ARFCN 两段栅格与重叠频段标注
//   6. 前后端一致性：本文件内嵌的 Rust 等价实现逐项对拍
//   7. SIM 卡槽文案、单条 SMS 编码长度和频段校验提示
//   8. SMS 国际号码与会话键、探测目标校验、运营商 APN 快捷项
'use strict';

var fs = require('fs');
var path = require('path');

var ROOT = path.resolve(__dirname, '..');
var SRC = fs.readFileSync(
  path.join(ROOT, 'htdocs/luci-static/resources/view/fm350/network.js'), 'utf8');

// 从 network.js 抽取纯函数区段（fmtNum .. parseGtact），eval 后逐项断言。
// 锚点刻意避开样式与 UI 代码：解析层全部在这两个标记之间。
var start = SRC.indexOf('function fmtNum');
var end = SRC.indexOf('function parseEmmchlock');
if (start < 0 || end < 0 || end < start) {
  console.error('抽取锚点失效，network.js 结构已变化');
  process.exit(2);
}
var SRC_SNIPPET = SRC.slice(start, end);
var ns = (0, eval)('(function(){ ' + SRC_SNIPPET + '\n return { ' +
  'idxToLinear: idxToLinear, rsrpFromIdx: rsrpFromIdx, rsrqFromIdx: rsrqFromIdx, ' +
  'sinrFromRaw: sinrFromRaw, nrBandNo: nrBandNo, nrBandName: nrBandName, ' +
  'lteBandName: lteBandName, bandName: bandName, bandGroup: bandGroup, ' +
  'arfcnToBandLabel: arfcnToBandLabel, gtccinfoLayout: gtccinfoLayout, ' +
  'parseGtccinfo: parseGtccinfo, parseGtact: parseGtact, gtactBandKind: gtactBandKind, ' +
  'gtactBandLabel: gtactBandLabel, UMTS_BAND_NAME: UMTS_BAND_NAME, ' +
  'GTACT_MODE: GTACT_MODE, PREF_ACT_NAME: PREF_ACT_NAME, BAND_PRESETS: BAND_PRESETS }; })()');
for (var k in ns) global[k] = ns[k];

var pass = 0, fail = 0;
function t(name, cond, detail) {
  if (cond) { pass++; }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' —— ' + detail : '')); }
}
function eq(name, got, want) { t(name, got === want, 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want)); }

/* ---------------- 1. GTCCINFO 布局 ---------------- */
// NR 服务小区：索引 10 = ss_sinr（实机行为：dB 原值）
var r = parseGtccinfo('+GTCCINFO: 1,9,460,0,149002,C2840C002,504990,128,,,16,69,69,64\n+GTCCINFO: 2,9,460,0,149003,C2840C003,504990,129,20,60,61,62\nOK');
t('NR 服务小区存在', r.serving && r.serving.serving === true);
eq('NR 服务小区 ss_rsrp(69)', r.serving.rsrp, -88);
eq('NR 服务小区 ss_rsrq(64)', r.serving.rsrq, -11.5);
eq('NR 服务小区 ss_sinr(16) 按 dB 原值', r.serving.sinr, 16);
t('NR 邻区存在', r.neighbors.length === 1);
eq('NR 邻区 ss_rsrp(61)', r.neighbors[0].rsrp, -96);
eq('NR 邻区 ss_rsrq(62)', r.neighbors[0].rsrq, -12.5);
eq('NR 邻区 ss_sinr(20)（手册索引 8）', r.neighbors[0].sinr, 20);

// LTE 邻区：f[8] 是 bandwidth，不得当频段；邻区不取 sinr
r = parseGtccinfo('+GTCCINFO: 2,4,460,0,1234,5678,1650,100,25,40,60,30\nOK');
eq('LTE 邻区 band 不取 bandwidth（由 ARFCN 推算）', r.neighbors[0].band, 'B3');
eq('LTE 邻区 rsrp(60)', r.neighbors[0].rsrp, -81);
eq('LTE 邻区 rsrq(30)', r.neighbors[0].rsrq, -5);
eq('LTE 邻区 sinr 为 null', r.neighbors[0].sinr, null);
eq('LTE 邻区 bandwidth 索引 8', r.neighbors[0].bandwidth, 25);

// LTE 服务小区：band=101→B1、rssnr 索引 10
r = parseGtccinfo('+GTCCINFO: 1,4,460,0,1234,5678,1650,100,101,25,30,60,60,30\nOK');
eq('LTE 服务小区 band 编码 101', r.serving.band, 'B1');
eq('LTE 服务小区 rsrp(60)', r.serving.rsrp, -81);
eq('LTE 服务小区 rsrq(30)', r.serving.rsrq, -5);
eq('LTE 服务小区 rssnr(30)', r.serving.sinr, 30);

// UMTS 服务小区：band=8 → UMTS 罗马数字表；rscp 索引 10；Ec/Io_lev 索引 14
r = parseGtccinfo('+GTCCINFO: 1,2,460,0,1234,5678,12730,100,8,30,60,8,64,0,40\nOK');
eq('UMTS 服务小区 band=8', r.serving.band, 'B8 (VIII)');
eq('UMTS 服务小区 rscp(60)', r.serving.rsrp, -61);
eq('UMTS 服务小区 Ec/Io_lev(40)', r.serving.rsrq, -4.5);
eq('UMTS 服务小区 sinr 为 null', r.serving.sinr, null);

// UMTS 邻区：rscp 在索引 14（15 字段布局）
r = parseGtccinfo('+GTCCINFO: 2,2,460,0,1234,5678,12731,101,5,7,8,9,45,50,60\nOK');
eq('UMTS 邻区 rscp(60)', r.neighbors[0].rsrp, -61);

// 前缀缺失的兼容形态
r = parseGtccinfo('1,9,460,0,1,2,504990,128,,,16,69,69,64\nOK');
t('无前缀形态可解析', r.serving && r.serving.rsrp === -88);

// layoutOk：字段数不足应被标记
r = parseGtccinfo('+GTCCINFO: 2,4,460,0,1234,5678,1650,100,25,40,60\nOK');
t('LTE 邻区字段数不足 layoutOk=false', r.neighbors[0].layoutOk === false);

/* ---------------- 2. GTACT 解析 ---------------- */
var g = parseGtact('+GTACT: 20,6,3,5078,101,102\nOK');
eq('GTACT rat=20', g.mode, 20);
eq('GTACT 优先制式 pref', g.pref.join(','), '6,3');
eq('GTACT 频段不含 PreferredAct', g.bands.join(','), '5078,101,102');
eq('GTACT prefNames', g.prefNames.join(','), 'NR,LTE');
g = parseGtact('+GTACT: 20,,,5041\nOK');
eq('GTACT 空位占位 pref 空', g.pref.length, 0);
eq('GTACT 空位占位频段', g.bands.join(','), '5041');
g = parseGtact('+GTACT: 10\nOK');
eq('GTACT rat=10 自动', g.mode, 10);

/* ---------------- 2b. GTACT 回显频段编码分类 ---------------- */
eq('gtactBandKind 1 → umts', gtactBandKind(1), 'umts');
eq('gtactBandKind 8 → umts', gtactBandKind(8), 'umts');
eq('gtactBandKind 10 → umts', gtactBandKind(10), 'umts');
eq('gtactBandKind 0 → auto', gtactBandKind(0), 'auto');
eq('gtactBandKind 101 → lte', gtactBandKind(101), 'lte');
eq('gtactBandKind 171 → lte', gtactBandKind(171), 'lte');
eq('gtactBandKind 5041 → nr', gtactBandKind(5041), 'nr');
eq('gtactBandKind 141 → lte（手册 GTACT <lte_band> 连续枚举 101..171）', gtactBandKind(141), 'lte');
eq('gtactBandLabel 3', gtactBandLabel(3), 'B3 (III)');
eq('gtactBandLabel 0', gtactBandLabel(0), 'Автовыбор');
eq('gtactBandLabel 101', gtactBandLabel(101), 'B1');
eq('gtactBandLabel 5041', gtactBandLabel(5041), 'n41');
// 俄罗斯主力频段的手册编码（B3 / B7 / B20 = 103 / 107 / 120，n78 / n79 = 5078 / 5079）
eq('gtactBandLabel 103', gtactBandLabel(103), 'B3');
eq('gtactBandLabel 107', gtactBandLabel(107), 'B7');
eq('gtactBandLabel 120', gtactBandLabel(120), 'B20');
eq('gtactBandLabel 5078', gtactBandLabel(5078), 'n78');
eq('预设里的频段编码经 GTACT 回显后名称不变', [103, 107, 120, 5078, 5079].map(gtactBandLabel).join(','), 'B3,B7,B20,n78,n79');
// 实机回显（CHANGELOG r17：`20,6,3,1,2,4,…`）：1,2,4 必须是 UMTS 而非 LTE
g = parseGtact('+GTACT: 20,6,3,1,2,4,101,102,5041\nOK');
eq('GTACT 回显 UMTS/LTE/NR 分类', g.bands.map(gtactBandKind).join(','),
  'umts,umts,umts,lte,lte,nr');

/* ---------------- 3. 阶梯索引边界 ---------------- */
eq('idx 0 = 低于 base 的下界', idxToLinear(0, -156, 1, 126), -157);
eq('idx 126 NR rsrp 最高档', rsrpFromIdx(126, 9), -31);
eq('idx 127 NR sinr 最高档', idxToLinear(127, -23, 0.5, 127), 40);
eq('idx 255 哨兵', rsrpFromIdx(255, 9), null);
eq('LTE rsrp maxIdx=97', rsrpFromIdx(97, 4), -44);
eq('WCDMA rscp maxIdx=96', rsrpFromIdx(96, 2), -25);
eq('WCDMA rscp 独立表 base', rsrpFromIdx(1, 2), -120);
eq('WCDMA Ec/Io_lev maxIdx=49', rsrqFromIdx(49, 2), 0);
eq('NR rsrq maxIdx=126', rsrqFromIdx(126, 9), 19.5);
eq('LTE rsrq maxIdx=34', rsrqFromIdx(34, 4), -3);
eq('sinr 255 无效', sinrFromRaw(255), null);
eq('sinr 物理区间外无效', sinrFromRaw(101), null);

/* ---------------- 4. 频段编码 ---------------- */
eq('NR 5041 → n41', bandName('5041', 9), 'n41');
eq('NR 5010 → n10', bandName('5010', 9), 'n10');
eq('NR 50512 → n512', bandName('50512', 9), 'n512');
eq('NR 141 在 NR 语境不得解 n41', bandName('141', 9), '№ 141');
eq('NR 504 不存在', bandName('504', 9), '№ 504');
eq('NR 5017 不存在', bandName('5017', 9), '№ 5017');
eq('LTE 101 → B1', bandName('101', 4), 'B1');
eq('LTE 171 → B71', bandName('171', 4), 'B71');
eq('LTE 188 越界', bandName('188', 4), '№ 188');
eq('LTE 116 手册连续枚举字面 B16', bandName('116', 4), 'B16');
eq('bandGroup 101 → lte', bandGroup(101), 'lte');
eq('bandGroup 5041 → nr', bandGroup(5041), 'nr');
eq('bandGroup 141（手册=B41）→ lte 而非旧版 nr', bandGroup(141), 'lte');

/* ---------------- 5. NR-ARFCN ---------------- */
eq('n78 ARFCN 633333 两段栅格', arfcnToBandLabel('633333', 9), 'n77/n78');
eq('n79 ARFCN 720000', arfcnToBandLabel('720000', 9), 'n79');
eq('n41 ARFCN 504990', arfcnToBandLabel('504990', 9), 'n41');
eq('n20/n28 重叠 795MHz', arfcnToBandLabel('159000', 9), 'n20/n28');
eq('n20 区间 811MHz', arfcnToBandLabel('162200', 9), 'n20');
eq('n28 独有区间 768MHz', arfcnToBandLabel('153600', 9), 'n28');
eq('LTE ARFCN 1650 → B3', arfcnToBandLabel('1650', 4), 'B3');
// 俄罗斯主力频段：模组未上报 <band> 时只能由 EARFCN 反推
eq('LTE ARFCN 2750 → B7（下缘）', arfcnToBandLabel('2750', 4), 'B7');
eq('LTE ARFCN 3100 → B7（2650MHz 中心）', arfcnToBandLabel('3100', 4), 'B7');
eq('LTE ARFCN 3449 → B7（上缘）', arfcnToBandLabel('3449', 4), 'B7');
eq('LTE ARFCN 6150 → B20（下缘）', arfcnToBandLabel('6150', 4), 'B20');
eq('LTE ARFCN 6300 → B20（806MHz）', arfcnToBandLabel('6300', 4), 'B20');
eq('LTE ARFCN 6449 → B20（上缘）', arfcnToBandLabel('6449', 4), 'B20');
eq('LTE ARFCN 6149 → B19（B20 之外）', arfcnToBandLabel('6149', 4), 'B19');
eq('LTE ARFCN 6450 → 未知（B20 之外）', arfcnToBandLabel('6450', 4), null);
eq('LTE ARFCN 2650 → 未知（频段间空隙）', arfcnToBandLabel('2650', 4), null);
// n7 的下行 2620-2690MHz 落在 n41 内：标注重叠
eq('n7/n41 ARFCN 530000（2650MHz）', arfcnToBandLabel('530000', 9), 'n7/n41');
eq('n41 ARFCN 513990（2569.95MHz）仍为 n41', arfcnToBandLabel('513990', 9), 'n41');

/* ---------------- 5b. 一键预设（面向俄罗斯频段） ---------------- */
eq('预设清单与顺序', BAND_PRESETS.map(function (p) { return p.id; }).join(','), 'auto,ru_nr,ru_lte,ru_mixed,nr_all');
BAND_PRESETS.forEach(function (p) {
  t('预设 ' + p.id + ' 有标签与提示', typeof p.label === 'string' && p.label.length > 0 && typeof p.hint === 'string' && p.hint.length > 0);
  t('预设 ' + p.id + ' 提示不再以中国为参照', p.hint.indexOf('Кита') < 0 && p.hint.indexOf('China') < 0);
  var parts = p.args.split(',');
  eq('预设 ' + p.id + ' 以三模 rat=20 开头', parts[0], '20');
  // 第 2、3 位是 PreferredAct（只能 2/3/6 或空），其后才是频段编码：
  // LTE=100+n、NR="50"+n。裸频段号（1..10）会被模组当成 UMTS 频段。
  var bands = parts.slice(1).filter(function (b, i) { return i < 2 ? false : true; });
  bands.forEach(function (b) {
    if (b === '') return;
    t('预设 ' + p.id + ' 频段编码 ' + b + ' 为手册编码', /^(10[1-9]|1[1-6][0-9]|17[01]|50[0-9]+)$/.test(b));
  });
});
eq('预设 ru_lte = B3/B7/B20', BAND_PRESETS[2].args, '20,3,6,103,107,120');
eq('预设 ru_mixed = B3/B7/B20 + n78/n79', BAND_PRESETS[3].args, '20,6,3,103,107,120,5078,5079');
eq('预设 ru_nr = n78/n79', BAND_PRESETS[1].args, '20,6,3,5078,5079');
eq('预设 auto 不限制频段', BAND_PRESETS[0].args, '20');
t('预设文案不含中国运营商', GTACT_MODE[17].desc.indexOf('Кита') < 0);

/* ---------------- 6. 前后端一致性对拍（Rust 等价实现内嵌） ---------------- */
// Rust band.rs::nr_band_no_is_valid 的等价转写（改动需与源码同步）
var FR1_ASSIGNED = [1,2,3,5,7,8,9,10,12,13,14,18,20,25,26,28,29,30,34,38,39,40,41,46,48,65,66,67,68,69,70,71,73,74,75,76,77,78,79,80,81,82,83,84,85,86,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105];
function rustNrValid(n) {
  if (n >= 1 && n <= 105) return FR1_ASSIGNED.indexOf(n) >= 0;
  return (n >= 256 && n <= 269) || (n >= 510 && n <= 512) || (n >= 670 && n <= 710);
}
function rustNrFromCode(code) {
  var c = String(code).trim();
  if (c.indexOf('50') !== 0) return null;
  var rest = c.slice(2);
  if (!rest || !/^[0-9]+$/.test(rest)) return null;
  var n = parseInt(rest, 10);
  if (!isFinite(n) || n < 1 || !rustNrValid(n)) return null;
  return 'n' + n;
}
function rustLteFromCode(code) {
  var c = String(code).trim();
  if (!c || c.length > 6 || !/^[0-9]+$/.test(c)) return null;
  var v = parseInt(c, 10);
  if (v >= 101 && v <= 171) return 'B' + (v - 100);
  if (v >= 1 && v <= 88 && v !== 16) return 'B' + v;
  return null;
}
function rustNrArfcn(arfcn) {
  var mhz;
  if (arfcn <= 599999) mhz = arfcn * 0.005;
  else if (arfcn <= 2016666) mhz = 3000 + (arfcn - 600000) * 0.015;
  else return null;
  if (mhz >= 2110 && mhz <= 2170) return 'n1';
  if (mhz >= 1805 && mhz <= 1880) return 'n3';
  if (mhz >= 869 && mhz <= 894) return 'n5';
  if (mhz >= 925 && mhz <= 960) return 'n8';
  if (mhz >= 791 && mhz <= 803) return 'n20/n28';
  if (mhz >= 791 && mhz <= 821) return 'n20';
  if (mhz >= 758 && mhz <= 803) return 'n28';
  if (mhz >= 2010 && mhz <= 2025) return 'n34';
  if (mhz >= 2570 && mhz <= 2620) return 'n38/n41';
  if (mhz >= 2620 && mhz <= 2690) return 'n7/n41';
  if (mhz >= 1880 && mhz <= 1920) return 'n39';
  if (mhz >= 2300 && mhz <= 2400) return 'n40';
  if (mhz >= 2496 && mhz <= 2690) return 'n41';
  if (mhz >= 3300 && mhz <= 4200) return 'n77/n78';
  if (mhz >= 4400 && mhz <= 5000) return 'n79';
  return null;
}
// Rust band.rs::lte_band_from_earfcn 的等价转写（改动需与源码同步）
function rustLteArfcn(n) {
  if (n >= 0 && n <= 599) return 'B1';
  if (n >= 600 && n <= 1199) return 'B2';
  if (n >= 1200 && n <= 1949) return 'B3';
  if (n >= 1950 && n <= 2399) return 'B4';
  if (n >= 2400 && n <= 2649) return 'B5';
  if (n >= 2750 && n <= 3449) return 'B7';
  if (n >= 3450 && n <= 3799) return 'B8';
  if (n >= 5010 && n <= 5179) return 'B12';
  if (n >= 5180 && n <= 5279) return 'B13';
  if (n >= 5280 && n <= 5379) return 'B14';
  if (n >= 5730 && n <= 5849) return 'B17';
  if (n >= 5850 && n <= 5999) return 'B18';
  if (n >= 6000 && n <= 6149) return 'B19';
  if (n >= 6150 && n <= 6449) return 'B20';
  if (n >= 8040 && n <= 8689) return 'B25';
  if (n >= 8690 && n <= 9039) return 'B26';
  if (n >= 9210 && n <= 9659) return 'B28';
  if (n >= 9870 && n <= 9919) return 'B31';
  if (n >= 36200 && n <= 36349) return 'B34';
  if (n >= 37750 && n <= 38249) return 'B38';
  if (n >= 38250 && n <= 38649) return 'B39';
  if (n >= 38650 && n <= 39649) return 'B40';
  if (n >= 39650 && n <= 41589) return 'B41';
  if (n >= 41590 && n <= 43589) return 'B42';
  if (n >= 43590 && n <= 45589) return 'B43';
  if (n >= 45590 && n <= 46589) return 'B44';
  if (n >= 65536 && n <= 66435) return 'B65';
  if (n >= 66436 && n <= 67335) return 'B66';
  if (n >= 67336 && n <= 67535) return 'B67';
  if (n >= 67536 && n <= 67835) return 'B68';
  if (n >= 67836 && n <= 68335) return 'B69';
  if (n >= 68336 && n <= 68585) return 'B70';
  if (n >= 68586 && n <= 68935) return 'B71';
  return null;
}
var mismatches = 0;
for (var n = 1; n <= 105; n++) {
  var jsOk = nrBandNo(n);
  var rsOk = rustNrValid(n);
  if (jsOk !== rsOk) { mismatches++; console.log('MISMATCH FR1 n=' + n + ' js=' + jsOk + ' rust=' + rsOk); }
}
for (var c = 200; c <= 720; c++) {
  var code = '50' + c;
  var js = nrBandName(code);
  var rs = rustNrFromCode(code);
  var jsv = js === null ? null : 'n' + parseInt(js.slice(1), 10);
  if (jsv !== rs) { mismatches++; console.log('MISMATCH code=' + code + ' js=' + jsv + ' rust=' + rs); }
}
for (var v = 0; v <= 200; v++) {
  var jsL = lteBandName(v);
  var rsL = rustLteFromCode(String(v));
  if (jsL !== rsL) { mismatches++; console.log('MISMATCH lte v=' + v + ' js=' + jsL + ' rust=' + rsL); }
}
for (var a = 1000; a <= 2016000; a += 1000) {
  var jsA = arfcnToBandLabel(String(a), 9);
  var rsA = rustNrArfcn(a);
  if (jsA !== rsA) { mismatches++; console.log('MISMATCH arfcn=' + a + ' js=' + jsA + ' rust=' + rsA); }
}
t('前后端频段/ARFCN 对拍不一致数为 0', mismatches === 0, mismatches + ' 处不一致');
// LTE EARFCN：逐个值对拍，包含合法的 B1 频点 0。
var lteMismatches = 0;
for (var e = 0; e <= 75000; e++) {
  var jsE = arfcnToBandLabel(String(e), 4);
  var rsE = rustLteArfcn(e);
  if (jsE !== rsE) { lteMismatches++; console.log('MISMATCH earfcn=' + e + ' js=' + jsE + ' rust=' + rsE); }
}
t('前后端 LTE EARFCN 对拍不一致数为 0', lteMismatches === 0, lteMismatches + ' 处不一致');

/* ---------------- 7. 状态页 SIM 卡槽显示格式化 ---------------- */
// 从 status.js 抽取纯函数区段（simSlotText），提供 gettext stub 后 eval。
var STATUS_SRC = fs.readFileSync(
  path.join(ROOT, 'htdocs/luci-static/resources/view/fm350/status.js'), 'utf8');
var ss = STATUS_SRC.indexOf('function simSlotText');
var se = STATUS_SRC.indexOf('/* 传感器元数据映射', ss);
if (ss < 0 || se < 0 || se < ss) {
  console.error('抽取锚点失效，status.js 结构已变化');
  process.exit(2);
}
var simSlotText = (0, eval)('(function(){ var _ = function(s){ return s; }; ' +
  STATUS_SRC.slice(ss, se) + '\n return simSlotText; })()');
eq('SIM 卡槽 0/SUB1/无服务', simSlotText('0,"SUB1","NO SERVICE"'),
  'Слот 0 (физическая SIM) · SUB1 · Нет сети');
eq('SIM 卡槽 1/SUB2/5G', simSlotText('1, "SUB2", "N"'),
  'Слот 1 (eSIM) · SUB2 · 5G');
eq('SIM 卡槽 L=4G', simSlotText('0,"SUB1","L"'), 'Слот 0 (физическая SIM) · SUB1 · 4G');
eq('SIM 卡槽 W=3G', simSlotText('0,"SUB1","W"'), 'Слот 0 (физическая SIM) · SUB1 · 3G');
eq('SIM 卡槽未知服务态保留原文', simSlotText('0,"SUB1","ROAMING"'),
  'Слот 0 (физическая SIM) · SUB1 · ROAMING');
eq('SIM 卡槽空值', simSlotText(''), '');
eq('SIM 卡槽非法值保留原文', simSlotText('garbage'), 'garbage');
eq('SIM 卡槽非法卡槽号保留原文', simSlotText('2,"SUB1","L"'), '2,"SUB1","L"');

/* ---------------- 8. 共用解析模块 ---------------- */
// 模拟 LuCI 的类导出，直接运行 parse.js，避免复制实现。
var parseSrc = fs.readFileSync(path.join(ROOT, 'htdocs/luci-static/resources/fm350/parse.js'), 'utf8');
var parse = require('vm').compileFunction(parseSrc, ['L'])({ Class: { extend: function (api) { return api; } } });
var commonMismatches = 0;
for (var channel = 0; channel <= 75000; channel++) {
  var expected = rustLteArfcn(channel);
  if (parse.bandFromArfcn('LTE', channel) !== (expected ? expected.slice(1) : '')) commonMismatches++;
}
eq('共享解析模块 LTE EARFCN 与后端一致', commonMismatches, 0);
[[0, 'B1'], [8040, 'B25'], [8690, 'B26'], [9870, 'B31'], [9919, 'B31'], [46110, 'B44'],
 [65536, 'B65'], [66435, 'B65'], [66436, 'B66'], [67335, 'B66'], [67336, 'B67'],
 [68586, 'B71'], [68935, 'B71'], [68936, null], [74643, null]].forEach(function (row) {
  eq('LTE EARFCN 边界 ' + row[0], arfcnToBandLabel(row[0], 4), row[1]);
});
function smsSize(text, encoding, used, limit) {
  var size = parse.smsLength(text);
  eq('短信计数 ' + encoding + ' ' + used, [size.encoding, size.used, size.limit].join('/'),
    [encoding, used, limit].join('/'));
}
smsSize('A'.repeat(160), 'GSM-7', 160, 160);
smsSize('A'.repeat(161), 'GSM-7', 161, 160);
smsSize('¤\n\r', 'GSM-7', 3, 160);
smsSize('{}[]^\\~|€', 'GSM-7', 18, 160);
smsSize('€'.repeat(80), 'GSM-7', 160, 160);
smsSize('€'.repeat(80) + 'X', 'GSM-7', 161, 160);
smsSize('Я'.repeat(70), 'UCS-2', 70, 70);
smsSize('Я'.repeat(71), 'UCS-2', 71, 70);
smsSize('🙂'.repeat(35), 'UCS-2', 70, 70);
smsSize('🙂'.repeat(36), 'UCS-2', 72, 70);
smsSize('€Я', 'UCS-2', 2, 70);
smsSize('\x1b', 'UCS-2', 1, 70);
// 号码归一化：与后端 rust/src/sms/pdu.rs::parse_address 的测试表逐项一致。
// 国际属性无法从数字还原时，会话键额外保留加号。
[
  ['+79161234567', '79161234567'], ['79161234567', '79161234567'], ['89161234567', '79161234567'],
  ['9161234567', '79161234567'], ['+78005553535', '78005553535'], ['88005553535', '78005553535'],
  ['900', '900'], ['1000', '1000'], ['1045', '1045'], ['12345678901', '12345678901'],
  ['+8613800138000', '8613800138000'],
  // 带分隔符的写法：先取数字再套用俄罗斯规则
  ['+7 (916) 123-45-67', '79161234567'], ['8 916 123-45-67', '79161234567'], ['8-800-555-35-35', '78005553535'],
  ['', ''], ['Sberbank', 'Sberbank']
].forEach(function (row) {
  eq('号码归一化 ' + JSON.stringify(row[0]), parse.normalizePhoneNumber(row[0]), row[1]);
});
t('同一联系人的 +7 / 8 / 9 三种写法归为同一会话键',
  parse.normalizePhoneNumber('+79161234567') === parse.normalizePhoneNumber('89161234567') &&
  parse.normalizePhoneNumber('89161234567') === parse.normalizePhoneNumber('9161234567'));
eq('归一化幂等', parse.normalizePhoneNumber(parse.normalizePhoneNumber('89161234567')), '79161234567');
eq('isValidPhoneNumber 接受 +7 与 8 写法', parse.isValidPhoneNumber('+7 916 123-45-67') && parse.isValidPhoneNumber('89161234567'), true);
eq('isValidPhoneNumber 拒绝 10 位以下短号码', parse.isValidPhoneNumber('900'), false);
eq('isValidPhoneNumber 拒绝字母发件人', parse.isValidPhoneNumber('Sberbank'), false);

[
  ['+1 (202) 555-0123', '+12025550123'], ['+82000000000', '+82000000000'],
  ['+9000000000', '+9000000000'], ['+79000000000', '79000000000'],
  ['89000000000', '79000000000'], ['9000000000', '79000000000'], ['900', '900']
].forEach(function (row) {
  var key = parse.smsConversationNumber(row[0]);
  eq('收件号码 ' + row[0], key, row[1]);
  eq('回复不改变号码 ' + row[0], parse.smsConversationNumber(key), key);
});
['T2', '123abc45', 'Bank12345', '++12345', '123+45', '12345;6'].forEach(function (raw) {
  eq('保留非电话号码 ' + raw, parse.smsConversationNumber(raw), raw);
  eq('拒绝向非电话号码发信 ' + raw, parse.isValidPhoneNumber(raw), false);
});

/* ---------------- 9. 服务设置页：探测目标列表校验器 ---------------- */
// settings.js 基于 CBI，无法整体加载；按文本锚点抽取纯函数区段
// （splitNtpServers .. probeTargetsValidator）后验证。该页保存时直接写 UCI、
// 不经过后端校验，所以这里的检查就是配置入口的全部防线。
var SETTINGS_SRC = fs.readFileSync(
  path.join(ROOT, 'htdocs/luci-static/resources/view/fm350/settings.js'), 'utf8');
var vs = SETTINGS_SRC.indexOf('function splitNtpServers');
var ve = SETTINGS_SRC.indexOf('function ntpStatusNode');
if (vs < 0 || ve < 0 || ve < vs) {
  console.error('抽取锚点失效，settings.js 结构已变化');
  process.exit(2);
}
var probeValidator = (0, eval)('(function(){ var _ = function(s){ return s; }; ' +
  SETTINGS_SRC.slice(vs, ve) + '\n return probeTargetsValidator; })()');
var val4 = probeValidator(false), val6 = probeValidator(true);
// want 为 true 表示必须通过，否则是错误文案前缀
function valCheck(name, fn, value, want) {
  var got = fn('main', value);
  t(name, want === true ? got === true : (typeof got === 'string' && got.indexOf(want) === 0),
    'value=' + JSON.stringify(value) + ' got=' + JSON.stringify(got));
}
// IPv4：默认值、空白容错、上限
valCheck('v4 默认列表通过', val4, '77.88.8.8,8.8.8.8', true);
valCheck('v4 首尾空白通过', val4, ' 77.88.8.8 , 8.8.8.8 ', true);
valCheck('v4 8 个地址通过', val4, [1,2,3,4,5,6,7,8].map(function(i) { return '10.0.0.' + i; }).join(','), true);
valCheck('v4 空列表被拒', val4, '', 'Введите от 1 до 8 адресов');
valCheck('v4 9 个地址被拒', val4, [1,2,3,4,5,6,7,8,9].map(function(i) { return '10.0.0.' + i; }).join(','), 'Введите от 1 до 8 адресов');
valCheck('v4 重复被拒', val4, '8.8.8.8,8.8.8.8', 'Повторяющийся адрес: 8.8.8.8');
valCheck('v4 段超过 255 被拒', val4, '8.8.8.256', 'Недопустимый адрес IPv4: 8.8.8.256');
valCheck('v4 前导 0 被拒', val4, '008.8.8.8', 'Недопустимый адрес IPv4: 008.8.8.8');
valCheck('v4 列表里的 IPv6 被拒', val4, '2001:4860:4860::8888', 'Недопустимый адрес IPv4');
valCheck('v4 域名被拒', val4, 'dns.example.org', 'Недопустимый адрес IPv4');
valCheck('v4 shell 元字符被拒', val4, '8.8.8.8;reboot', 'Недопустимый адрес IPv4');
// IPv6：压缩与完整写法、规范化后去重
valCheck('v6 默认列表通过', val6, '2a02:6b8::feed:0ff,2001:4860:4860::8888', true);
valCheck('v6 完整 8 组写法通过', val6, '2001:0486:4860:0000:0000:0000:0000:8888', true);
valCheck('v6 7 组 + :: 通过', val6, '1:2:3:4:5:6:7::', true);
valCheck('v6 不同写法的同一地址算重复', val6, '::1,0:0:0:0:0:0:0:1', 'Повторяющийся адрес: 0:0:0:0:0:0:0:1');
valCheck('v6 大小写不同的同一地址算重复', val6, '2a02:6B8::FEED:0FF,2a02:6b8::feed:0ff', 'Повторяющийся адрес');
valCheck('v6 列表里的 IPv4 被拒', val6, '77.88.8.8', 'Недопустимый адрес IPv6');
valCheck('v6 三个连续冒号被拒', val6, '2001:::1', 'Недопустимый адрес IPv6');
valCheck('v6 无 :: 且不足 8 组被拒', val6, '1:2:3:4:5:6:7', 'Недопустимый адрес IPv6');
valCheck('v6 8 组再加 :: 被拒', val6, '1:2:3:4:5:6:7:8::1', 'Недопустимый адрес IPv6');
valCheck('v6 组超过 4 位被拒', val6, '12345::', 'Недопустимый адрес IPv6');
valCheck('v6 方括号被拒', val6, '[2606:4700:4700::1111]', 'Недопустимый адрес IPv6');
valCheck('v6 zone id 被拒', val6, 'fe80::1%eth2', 'Недопустимый адрес IPv6');
valCheck('v6 shell 元字符被拒', val6, '::1;reboot', 'Недопустимый адрес IPv6');
valCheck('v6 空列表被拒', val6, '', 'Введите от 1 до 8 адресов');
['192.0.2.1 192.0.2.2', '192.0.2.1,,192.0.2.2', '192.0.2.1,', ',192.0.2.1', '0.0.0.0'].forEach(function (raw) {
  t('v4 拒绝无效目标或分隔符 ' + raw, val4('main', raw) !== true);
});
['::', '0:0:0:0:0:0:0:0', '0::0000', '::1 ::2', '::1, ,::2'].forEach(function (raw) {
  t('v6 拒绝无效目标或分隔符 ' + raw, val6('main', raw) !== true);
});
// 列表校验器返回的是函数，两个地址族互不串用
t('校验器对每个地址族各返回一个函数', typeof val4 === 'function' && typeof val6 === 'function' && val4 !== val6);
['lte', 'nr'].forEach(function (kind) {
  var message = '';
  try { parse.toLockLists(kind, 3, []); } catch (e) { message = e.message; }
  eq(kind + ' 空频段提示', message, 'Укажите хотя бы один допустимый диапазон ' + kind.toUpperCase());
});

/* ---------------- 10. 运营商 APN 快捷项 ---------------- */
var dialSrc = fs.readFileSync(path.join(ROOT, 'htdocs/luci-static/resources/view/fm350/dial.js'), 'utf8');
var presetsSrc = dialSrc.slice(dialSrc.indexOf('var apnPresets ='), dialSrc.indexOf('var pillsNodes ='));
var apns = require('vm').compileFunction(presetsSrc + 'return apnPresets;')();
[['МТС', 'internet.mts.ru'], ['Билайн', 'internet.beeline.ru'], ['Билайн (USB-модем)', 'home.beeline.ru'],
 ['МегаФон', 'internet'], ['T2 / Tele2', 'internet'], ['Yota', 'internet.yota'], ['Ростелеком', 'internet']
].forEach(function (row) {
  var preset = apns.find(function (p) { return p.label === row[0]; });
  eq('APN 快捷项 ' + row[0], preset && preset.val, row[1]);
});
t('APN 表单默认值仍为 internet', dialSrc.slice(dialSrc.indexOf("s.option(form.Value, 'apn'"),
  dialSrc.indexOf('var apnPresets =')).includes("o.default = 'internet'"));

console.log('');
console.log('test_network.js: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
