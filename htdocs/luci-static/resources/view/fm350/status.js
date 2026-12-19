'use strict';
'require view';
'require ui';
'require fm350.api as api';

/*
 * luci-app-fm350 —— 状态总览
 * 数据全部来自 Rust 后端 fm350d 实时上报。
 */

function parseSvg(svgStr) {
	var div = document.createElement('div');
	div.innerHTML = svgStr.trim();
	var svg = div.firstElementChild;
	if (svg) {
		svg.setAttribute('aria-hidden', 'true');
		svg.setAttribute('focusable', 'false');
	}
	return svg;
}

/* ---------------- 动态 SVG 图标库 ---------------- */
var SVG_ICONS = {
	// 动态升腾热浪测温计
	thermometer: function() {
		return parseSvg(`
			<svg class="fm350-svg-thermo" viewBox="0 0 24 24" fill="none" stroke="currentColor">
				<!-- 顶部交替升腾的热浪微气流 -->
				<path class="fm350-anim-heat-wave fm350-hw-1" d="M9 3.5c-.8.8-.8 1.8 0 2.5" stroke-width="1.6" stroke-linecap="round"/>
				<path class="fm350-anim-heat-wave fm350-hw-2" d="M12 2c-.8.9-.8 2 0 2.8" stroke-width="1.6" stroke-linecap="round"/>
				<path class="fm350-anim-heat-wave fm350-hw-3" d="M15 3.5c-.8.8-.8 1.8 0 2.5" stroke-width="1.6" stroke-linecap="round"/>
				<!-- 玻璃管本体 -->
				<path d="M10 7.5v8.13a4 4 0 1 0 4 0V7.5a2 2 0 0 0-4 0z" stroke-width="1.8" stroke-linejoin="round"/>
				<!-- 液柱与底球 -->
				<path d="M12 11v4.5" stroke-width="2" stroke-linecap="round"/>
				<circle class="fm350-anim-thermo-core" cx="12" cy="18" r="2.2" fill="currentColor"/>
			</svg>
		`);
	},
	// 5G 信号塔
	tower: function() {
		return parseSvg(`
			<svg class="fm350-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<path d="M12 20V10M9 20l3-10 3 10M7 16h10" stroke-linecap="round" stroke-linejoin="round"/>
				<circle cx="12" cy="7" r="2" fill="currentColor"/>
				<circle class="fm350-anim-wave fm350-anim-wave-1" cx="12" cy="7" r="4" stroke="currentColor" stroke-width="1.2" fill="none"/>
				<circle class="fm350-anim-wave fm350-anim-wave-2" cx="12" cy="7" r="7" stroke="currentColor" stroke-width="1" stroke-dasharray="2 2" fill="none"/>
			</svg>
		`);
	},
	// 雷达旋转扫描
	radar: function() {
		return parseSvg(`
			<svg class="fm350-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<circle cx="12" cy="12" r="9" stroke-opacity="0.3"/>
				<circle cx="12" cy="12" r="5" stroke-opacity="0.5"/>
				<circle cx="12" cy="12" r="1.5" fill="currentColor"/>
				<line class="fm350-anim-spin" x1="12" y1="12" x2="12" y2="3" stroke="currentColor" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 芯片硬件
	chip: function() {
		return parseSvg(`
			<svg class="fm350-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<rect x="5" y="5" width="14" height="14" rx="2.5"/>
				<rect class="fm350-anim-pulse-subtle" x="8.5" y="8.5" width="7" height="7" rx="1.5" fill="currentColor" fill-opacity="0.15"/>
				<path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 逐路传感器专用迷你芯片图标
	sensorMini: function(isHot) {
		return parseSvg(`
			<svg class="fm350-svg-sensor-mini ${isHot ? 'fm350-anim-hot-shake' : ''}" viewBox="0 0 20 20" fill="none" stroke="currentColor">
				<rect x="4" y="4" width="12" height="12" rx="2.5" stroke-width="1.5"/>
				<circle cx="10" cy="10" r="${isHot ? 3 : 2}" fill="currentColor" fill-opacity="${isHot ? '0.85' : '0.35'}"/>
				<path d="M7 2v2M13 2v2M7 16v2M13 16v2M2 7h2M2 13h2M16 7h2M16 13h2" stroke-width="1.2" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 网络接口
	ethernet: function() {
		return parseSvg(`
			<svg class="fm350-svg-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<rect x="3" y="4" width="18" height="14" rx="3"/>
				<path d="M7 18v2M17 18v2M9 14v-3M12 14v-3M15 14v-3" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 刷新
	refresh: function() {
		return parseSvg(`
			<svg class="fm350-svg-icon fm350-icon-btn fm350-svg-hover-rotate" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		`);
	}
};

/* ---------------- 基础数据与逻辑 ---------------- */
function bars(csq) {
	var n = parseInt(csq);
	if (isNaN(n) || n < 0 || n >= 99) return 0;
	return Math.min(5, Math.floor(n / 6));
}

function barsFromRsrp(rsrp) {
	var n = parseFloat(rsrp);
	if (isNaN(n)) return 0;
	if (n >= -80) return 5;
	if (n >= -90) return 4;
	if (n >= -100) return 3;
	if (n >= -110) return 2;
	if (n >= -120) return 1;
	return 0;
}

function fmt1(x) {
	if (x == null || x === '') return null;
	var n = parseFloat(x);
	if (isNaN(n)) return '' + x;
	return (Math.round(n * 10) / 10).toFixed(1);
}

function grade(rsrp, sinr) {
	var s = parseFloat(sinr);
	if (!isNaN(s))
		return s >= 20 ? 'good' : (s >= 13 ? 'ok' : (s >= 0 ? 'mid' : 'bad'));
	var r = parseFloat(rsrp);
	if (isNaN(r)) return null;
	return r >= -80 ? 'good' : (r >= -90 ? 'ok' : (r >= -100 ? 'mid' : 'bad'));
}

function gradeText(g) {
	return g === 'good' ? _('Отл.') : (g === 'ok' ? _('Хор.') : (g === 'mid' ? _('Сред.') : (g === 'bad' ? _('Плох.') : null)));
}

function rsrqKind(rsrq) {
	var n = parseFloat(rsrq);
	if (isNaN(n)) return null;
	return n >= -10 ? 'good' : (n >= -15 ? 'ok' : (n >= -19.5 ? 'mid' : 'bad'));
}

function overallKind(score) {
	var n = parseFloat(score);
	if (isNaN(n)) return null;
	return n >= 75 ? 'good' : (n >= 50 ? 'ok' : (n >= 25 ? 'mid' : 'bad'));
}

function v(x, dflt) {
	if (x == null || x === '') return (dflt != null) ? dflt : '-';
	return '' + x;
}

function dot(on) {
	return E('span', { 'class': 'fm350-status-indicator ' + (on ? 'fm350-is-up' : 'fm350-is-down') }, [
		E('span', { 'class': 'fm350-indicator-ping' }),
		E('span', { 'class': 'fm350-indicator-core' })
	]);
}

function signalBars(level) {
	var out = [];
	for (var i = 0; i < 5; i++) {
		var active = i < level;
		out.push(E('span', {
			'class': 'fm350-bar' + (active ? ' fm350-bar-on fm350-bar-lvl-' + level : ''),
			'style': 'height: ' + (25 + i * 18) + '%'
		}));
	}
	return E('div', { 'class': 'fm350-bars-wrap' }, out);
}

function tag(text, kind) {
	if (!text) return null;
	return E('span', { 'class': 'fm350-pill-tag ' + (kind ? 'fm350-tag-' + kind : '') }, text);
}

function card(title, valueNode, subText, iconType) {
	var headerNodes = [
		iconType && SVG_ICONS[iconType] ? E('div', { 'class': 'fm350-card-icon-box' }, SVG_ICONS[iconType]()) : '',
		E('span', { 'class': 'fm350-card-title' }, title)
	];
	return E('div', { 'class': 'fm350-glass-card' }, [
		E('div', { 'class': 'fm350-card-header' }, headerNodes),
		E('div', { 'class': 'fm350-card-body' }, [
			E('div', { 'class': 'fm350-card-value' }, valueNode),
			subText ? E('div', { 'class': 'fm350-card-sub' }, subText) : ''
		])
	]);
}

function row(key, value) {
	return E('tr', {}, [
		E('td', { 'class': 'fm350-table-key' }, key),
		E('td', { 'class': 'fm350-table-val' }, v(value))
	]);
}

function joinParts(parts) {
	return parts.filter(function(x) { return x && x !== '-'; }).join(' · ');
}

function operatorText(sig) {
	if (!sig.operator_name) return v(sig.operator);
	return sig.operator_name + (sig.operator ? ' (' + sig.operator + ')' : '');
}

/* 把 AT+GTDUALSIM? 的原始三段响应转成可读文案。
 *
 * 官方格式（FM350 AT Commands User Manual V2.10 §4.3）：
 *   +GTDUALSIM: <sim_app>,<sub_app>,<sys_mode>
 *   <sim_app>   0 = SIM1（物理卡，默认），1 = SIM2（eSIM）
 *   <sub_app>   SUB1 / SUB2（订阅标识）
 *   <sys_mode>  No Service / N(5G) / L(4G) / W(3G)
 *
 * 后端原样透传 `0,"SUB1","NO SERVICE"`；这里按语义翻译，未知取值保留原文，
 * 避免把无法识别的状态误译成已知含义。 */
function simSlotText(raw) {
	var s = ('' + (raw == null ? '' : raw)).trim();
	if (!s) return '';
	var parts = s.split(',').map(function(x) {
		return x.trim().replace(/^"+|"+$/g, '').trim();
	});
	if (parts.length < 2 || (parts[0] !== '0' && parts[0] !== '1')) return s;
	var slot = parts[0] === '0' ? _('Слот 0 (физическая SIM)') : _('Слот 1 (eSIM)');
	var sub = parts[1] || '';
	var mode = (parts[2] || '').toUpperCase();
	var service = {
		'NO SERVICE': _('Нет сервиса'),
		'N': _('5G'),
		'L': _('4G'),
		'W': _('3G')
	}[mode] || parts[2] || '';
	return [slot, sub, service].filter(function(x) { return x; }).join(' · ');
}

/* 传感器元数据映射：代码与人类友好的中文释义
 *
 * 完整 23 路以手册 §18.3 的表为权威依据（`AT+GTSENRDTEMP=0` 一次就回全部
 * 23 路）。旧实现只列了 16 路，缺的 5 / 6 / 11 / 12 / 17 / 18 / 23 在界面上
 * 只能降级显示成「传感器 #11」这种占位名；其中 **11 md_4g、12 md_3g、
 * 17 md_rf 正是射频频温升最关键的几路**，缺名字直接影响排障可读性。
 * 与后端 temp.rs::sensor_name 保持逐路一致。 */
function sensorMeta(id) {
	var map = {
		1:  { code: 'soc_max',      name: 'Пик SoC (общий)' },
		2:  { code: 'cpu_little0',  name: 'Ядро CPU 0' },
		3:  { code: 'cpu_little1',  name: 'Ядро CPU 1' },
		4:  { code: 'cpu_little2',  name: 'Ядро CPU 2' },
		5:  { code: 'cpu_little3',  name: 'Ядро CPU 3' },
		6:  { code: 'gpu0',         name: 'Ядро GPU 0' },
		7:  { code: 'gpu1',         name: 'Графический движок GPU' },
		8:  { code: 'dramc',        name: 'Контроллер памяти DRAM' },
		9:  { code: 'mmsys',        name: 'Мультимедиа-система' },
		10: { code: 'md_5g',        name: 'Ядро baseband 5G' },
		11: { code: 'md_4g',        name: 'Ядро baseband 4G' },
		12: { code: 'md_3g',        name: 'Ядро baseband 3G' },
		13: { code: 'soc_dram_ntc', name: 'Термистор SoC/DRAM' },
		14: { code: 'ltepa_ntc',    name: 'NTC усилителя 4G LTE' },
		15: { code: 'nrpa_ntc',     name: 'NTC усилителя 5G NR' },
		16: { code: 'rf_ntc',       name: 'NTC радиочипа' },
		17: { code: 'md_rf',        name: 'Радиочастотный тракт baseband' },
		18: { code: 'conn_gps',     name: 'Подсистема подключения/GNSS' },
		19: { code: 'pmic',         name: 'Основной контроллер питания' },
		20: { code: 'pmic_vcore',   name: 'Питание ядра VCore' },
		21: { code: 'pmic_vproc',   name: 'Питание процессора VProc' },
		22: { code: 'pmic_vgpu',    name: 'Питание VGPU' },
		23: { code: 'crystal',      name: 'Кварцевый резонатор' }
	};
	return map[id] || { code: 'sensor_' + id, name: _('Датчик № ') + id };
}

/* 温度梯级判定：低于45℃清凉(cool)，45~60℃正常(normal)，60~72℃温热(warm)，高于72℃极热(hot) */
function getTempLevel(val) {
	var t = parseFloat(val);
	if (isNaN(t)) return 'normal';
	if (t < 45) return 'cool';
	if (t < 60) return 'normal';
	if (t < 72) return 'warm';
	return 'hot';
}

/* ---------------- 全局样式注入 ---------------- */
/* 移动端视口保证：部分固件 LuCI 基座未注入 viewport meta，手机浏览器会按
   980px 布局宽度渲染，导致响应式媒体查询不生效。这里幂等补注，不覆盖已有值。 */
function ensureViewport() {
	if (document.querySelector('meta[name="viewport"]'))
		return;
	var meta = document.createElement('meta');
	meta.setAttribute('name', 'viewport');
	meta.setAttribute('content', 'width=device-width, initial-scale=1.0');
	document.head.appendChild(meta);
}

function injectFrostedGlassTheme() {
	ensureViewport();
	var styleId = 'fm350-theme-glass-styles';
	if (document.getElementById(styleId)) return;

	var css = `
		:root {
			--fm-glass-bg: rgba(255, 255, 255, 0.78);
			--fm-glass-bg-hover: rgba(255, 255, 255, 0.94);
			--fm-glass-border: rgba(255, 255, 255, 0.88);
			--fm-glass-shadow: 0 6px 18px 0 rgba(31, 38, 135, 0.05), 0 1px 3px 0 rgba(0, 0, 0, 0.02);
			--fm-glass-blur: blur(12px) saturate(170%);
			--fm-primary: #2563eb;
			--fm-primary-gradient: linear-gradient(135deg, #2563eb 0%, #06b6d4 100%);
			--fm-text-main: #1e293b;
			--fm-text-muted: #64748b;
			--fm-temp-cool: #10b981;
			--fm-temp-normal: #0ea5e9;
			--fm-temp-warm: #f59e0b;
			--fm-temp-hot: #ef4444;
		}

		/* 紧凑基线：所有间距、字号、栅格阈值统一收紧；颜色与动画保持不变。 */
		.fm350-dashboard {
			font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
			color: var(--fm-text-main);
			padding: 2px 0 16px 0;
		}

		.fm350-hero {
			background: linear-gradient(135deg, rgba(255, 255, 255, 0.9), rgba(240, 246, 255, 0.78));
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 14px;
			padding: 12px 16px;
			box-shadow: var(--fm-glass-shadow);
			display: flex;
			align-items: center;
			justify-content: space-between;
			flex-wrap: wrap;
			gap: 10px;
			margin-bottom: 12px;
		}
		.fm350-hero-info h2 {
			margin: 0 0 3px 0;
			font-size: 1.18rem;
			font-weight: 700;
			letter-spacing: -0.02em;
			display: flex;
			align-items: center;
			flex-wrap: wrap;
			gap: 8px;
		}
		.fm350-hero-desc { color: var(--fm-text-muted); font-size: 0.76rem; line-height: 1.35; }

		.fm350-glass-card {
			background: var(--fm-glass-bg);
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 12px;
			padding: 10px 12px;
			box-shadow: var(--fm-glass-shadow);
			transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
			display: flex;
			flex-direction: column;
			justify-content: space-between;
		}
		.fm350-glass-card:hover {
			background: var(--fm-glass-bg-hover);
			transform: translateY(-1px);
			box-shadow: 0 8px 20px 0 rgba(31, 38, 135, 0.08);
			border-color: #fff;
		}
		.fm350-card-header { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
		.fm350-card-icon-box {
			width: 24px; height: 24px; border-radius: 7px;
			background: rgba(37, 99, 235, 0.08); color: var(--fm-primary);
			display: flex; align-items: center; justify-content: center; flex: 0 0 auto;
		}
		.fm350-card-title {
			font-size: 0.72rem; font-weight: 600; text-transform: uppercase;
			letter-spacing: 0.03em; color: #64748b;
		}
		.fm350-card-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
		.fm350-card-value {
			font-size: 1.06rem; font-weight: 700; color: #0f172a;
			display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px;
			overflow-wrap: anywhere; word-break: break-word;
		}
		.fm350-card-sub {
			font-size: 0.7rem; color: #64748b; line-height: 1.3;
			overflow-wrap: anywhere; word-break: break-word;
		}

		.fm350-section-title {
			font-size: 0.92rem; font-weight: 700; color: #1e293b;
			margin: 14px 0 8px 2px;
			display: flex; align-items: center; gap: 6px;
		}
		/* 阈值 260/280 -> 200/210：桌面同样能多排 1~2 列，不必滚动找信息。 */
		.fm350-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
		.fm350-grid-wide { grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); }

		.fm350-thermal-dashboard {
			background: linear-gradient(135deg, rgba(255, 255, 255, 0.85), rgba(248, 250, 252, 0.75));
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 14px;
			padding: 12px 16px;
			box-shadow: var(--fm-glass-shadow);
			margin-bottom: 10px;
			display: flex; align-items: center; justify-content: space-between;
			flex-wrap: wrap; gap: 12px;
		}
		.fm350-thermal-left { display: flex; align-items: center; gap: 10px; }
		.fm350-thermo-badge {
			width: 44px; height: 44px; border-radius: 12px; flex: 0 0 auto;
			background: linear-gradient(135deg, rgba(239, 68, 68, 0.12), rgba(245, 158, 11, 0.12));
			color: #ef4444; display: flex; align-items: center; justify-content: center;
			box-shadow: 0 3px 9px rgba(239, 68, 68, 0.1);
		}
		.fm350-thermo-badge.level-cool   { background: rgba(16, 185, 129, 0.12); color: #10b981; box-shadow: 0 4px 12px rgba(16, 185, 129, 0.1); }
		.fm350-thermo-badge.level-normal { background: rgba(14, 165, 233, 0.12); color: #0ea5e9; box-shadow: 0 4px 12px rgba(14, 165, 233, 0.1); }
		.fm350-thermo-badge.level-warm   { background: rgba(245, 158, 11, 0.12); color: #f59e0b; box-shadow: 0 4px 12px rgba(245, 158, 11, 0.1); }
		.fm350-thermo-badge.level-hot    { background: rgba(239, 68, 68, 0.14); color: #ef4444; box-shadow: 0 4px 14px rgba(239, 68, 68, 0.16); }
		.fm350-thermal-main-stat { display: flex; flex-direction: column; }
		.fm350-thermal-main-label {
			font-size: 0.72rem; font-weight: 600; color: #64748b;
			text-transform: uppercase; letter-spacing: 0.05em;
		}
		.fm350-thermal-main-val {
			font-size: 1.5rem; font-weight: 800; color: #0f172a; line-height: 1.15;
			display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
		}
		.fm350-thermal-main-val small { font-size: 0.85rem; font-weight: 600; color: #64748b; }
		.fm350-thermal-right-metrics { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
		.fm350-thermal-metric-item { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
		.fm350-thermal-metric-k { font-size: 0.68rem; color: #64748b; font-weight: 500; }
		.fm350-thermal-metric-v { font-size: 0.95rem; font-weight: 700; color: #1e293b; overflow-wrap: anywhere; }

		/* 240 -> 165：23 路传感器从单页长列表收成 5~6 列的紧凑矩阵。 */
		.fm350-sensors-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(165px, 1fr)); gap: 8px; }
		.fm350-sensor-card {
			background: var(--fm-glass-bg);
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 10px;
			padding: 8px 10px;
			box-shadow: 0 2px 10px rgba(0, 0, 0, 0.02);
			transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
			display: flex; flex-direction: column; justify-content: space-between;
			position: relative; overflow: hidden; min-width: 0;
		}
		.fm350-sensor-card:hover {
			background: var(--fm-glass-bg-hover); transform: translateY(-1px);
			box-shadow: 0 6px 16px rgba(31, 38, 135, 0.08); border-color: #fff;
		}
		.fm350-sensor-card.fm350-is-peak {
			background: linear-gradient(135deg, rgba(255, 255, 255, 0.95), rgba(254, 242, 242, 0.85));
			border-color: rgba(239, 68, 68, 0.35);
			box-shadow: 0 5px 16px rgba(239, 68, 68, 0.08);
		}
		.fm350-sensor-card.fm350-is-peak::before {
			content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px;
			background: linear-gradient(90deg, #f59e0b, #ef4444);
		}
		.fm350-sensor-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; margin-bottom: 4px; }
		.fm350-sensor-info { display: flex; align-items: center; gap: 5px; min-width: 0; }
		.fm350-sensor-id {
			font-size: 0.68rem; font-weight: 700; color: #64748b;
			background: rgba(100, 116, 139, 0.1); padding: 1px 5px; border-radius: 5px; flex: 0 0 auto;
		}
		.fm350-sensor-name { font-size: 0.74rem; font-weight: 600; color: #334155; overflow-wrap: break-word; }
		.fm350-sensor-temp-box {
			display: flex; align-items: baseline; justify-content: space-between;
			gap: 4px; margin-top: 2px; margin-bottom: 6px;
		}
		.fm350-sensor-val { font-size: 1.08rem; font-weight: 800; color: #0f172a; letter-spacing: -0.02em; }
		.fm350-sensor-code {
			font-size: 0.66rem; color: #94a3b8; overflow-wrap: anywhere;
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		}
		.fm350-temp-bar-bg { height: 4px; background: rgba(226, 232, 240, 0.7); border-radius: 999px; overflow: hidden; position: relative; }
		.fm350-temp-bar-fill { height: 100%; border-radius: 999px; transition: width 0.4s ease; }
		.fill-cool   { background: linear-gradient(90deg, #34d399, #10b981); }
		.fill-normal { background: linear-gradient(90deg, #38bdf8, #0ea5e9); }
		.fill-warm   { background: linear-gradient(90deg, #fbbf24, #f59e0b); }
		.fill-hot    { background: linear-gradient(90deg, #f87171, #ef4444); }

		.fm350-pill-tag {
			font-size: 0.68rem; font-weight: 600; padding: 1px 7px; border-radius: 9999px;
			background: rgba(148, 163, 184, 0.15); color: #475569;
			display: inline-flex; align-items: center; flex: 0 0 auto;
		}
		.fm350-tag-good { background: rgba(16, 185, 129, 0.15); color: #047857; }
		.fm350-tag-ok   { background: rgba(6, 182, 212, 0.15); color: #0e7490; }
		.fm350-tag-mid  { background: rgba(245, 158, 11, 0.15); color: #b45309; }
		.fm350-tag-bad  { background: rgba(239, 68, 68, 0.15); color: #b91c1c; }
		.fm350-peak-badge {
			font-size: 0.64rem; font-weight: 700; padding: 1px 5px; border-radius: 5px;
			background: linear-gradient(135deg, #ef4444, #f59e0b); color: #ffffff;
			box-shadow: 0 2px 6px rgba(239, 68, 68, 0.35); flex: 0 0 auto;
			animation: fm350-pulse-subtle 2s infinite ease-in-out;
		}

		.fm350-table-card {
			background: var(--fm-glass-bg);
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 12px;
			box-shadow: var(--fm-glass-shadow);
			overflow: hidden;
		}
		.fm350-table-card table { width: 100%; border-collapse: collapse; margin: 0; }
		.fm350-table-card tr { border-bottom: 1px solid rgba(226, 232, 240, 0.5); transition: background 0.2s ease; }
		.fm350-table-card tr:last-child { border-bottom: none; }
		.fm350-table-card tr:hover { background: rgba(255, 255, 255, 0.65); }
		.fm350-table-key { padding: 7px 12px; font-size: 0.78rem; font-weight: 500; color: #64748b; width: 34%; }
		.fm350-table-val {
			padding: 7px 12px; font-size: 0.8rem; font-weight: 600; color: #1e293b;
			overflow-wrap: anywhere; word-break: break-word;
		}

		.fm350-refresh-btn {
			background: var(--fm-primary-gradient) !important;
			border: none !important; color: #ffffff !important;
			padding: 6px 12px !important; border-radius: 9px !important;
			font-size: 0.8rem !important; font-weight: 600 !important;
			display: inline-flex !important; align-items: center !important; gap: 6px !important;
			cursor: pointer; box-shadow: 0 3px 10px rgba(37, 99, 235, 0.28);
			transition: all 0.25s ease !important;
		}
		.fm350-refresh-btn:hover { filter: brightness(1.05); transform: translateY(-1px); }
		.fm350-status-indicator { position: relative; display: inline-flex; width: 9px; height: 9px; margin-right: 5px; flex: 0 0 auto; }
		.fm350-indicator-core { width: 9px; height: 9px; border-radius: 50%; background: #94a3b8; }
		.fm350-indicator-ping { position: absolute; top: 0; left: 0; width: 9px; height: 9px; border-radius: 50%; opacity: 0.75; }
		.fm350-is-up .fm350-indicator-core { background: #10b981; }
		.fm350-is-up .fm350-indicator-ping { background: #34d399; animation: fm350-ping 2s cubic-bezier(0, 0, 0.2, 1) infinite; }
		.fm350-is-down .fm350-indicator-core { background: #ef4444; }
		.fm350-bars-wrap { display: inline-flex; align-items: flex-end; gap: 2px; height: 16px; vertical-align: middle; flex: 0 0 auto; }
		.fm350-bar { width: 3px; background: #cbd5e1; border-radius: 2px; }
		.fm350-bar-on.fm350-bar-lvl-1 { background: #ef4444; }
		.fm350-bar-on.fm350-bar-lvl-2 { background: #f97316; }
		.fm350-bar-on.fm350-bar-lvl-3 { background: #f59e0b; }
		.fm350-bar-on.fm350-bar-lvl-4 { background: #06b6d4; }
		.fm350-bar-on.fm350-bar-lvl-5 { background: #10b981; }

		.fm350-loading-hint {
			display: flex; align-items: center; gap: 8px;
			padding: 8px 12px; margin: 0 0 10px 0; border-radius: 10px;
			background: rgba(37, 99, 235, 0.06); border: 1px solid rgba(37, 99, 235, 0.18);
			color: #1d4ed8; font-size: 0.76rem; font-weight: 600;
			backdrop-filter: blur(8px) saturate(160%);
		}
		.fm350-loading-spin {
			width: 12px; height: 12px; flex: 0 0 auto; border-radius: 50%;
			border: 2px solid rgba(37, 99, 235, 0.25); border-top-color: #2563eb;
			animation: fm350-loading-rotate 0.9s linear infinite;
		}
		@keyframes fm350-loading-rotate { to { transform: rotate(360deg); } }
		/* 无卡 / 后端暂未就绪的轻量提示：中性配色，不制造「插件坏了」的错觉。
		   文字色跟随主题变量，深浅色模式下都保持可读。 */
		.fm350-soft-hint {
			padding: 8px 12px; margin: 0 0 10px 0; border-radius: 10px;
			background: rgba(100, 116, 139, 0.08); border: 1px solid rgba(100, 116, 139, 0.20);
			color: var(--fm-text-muted); font-size: 0.78rem; line-height: 1.5;
		}
		.fm350-soft-hint code { font-size: 0.92em; opacity: 0.8; }
		.fm350-dashboard-host { display: block; }

		/* 底部长说明：改为可折叠，默认只占一行，内容一条不删。 */
		.fm350-footer-note {
			margin-top: 14px; background: rgba(255, 255, 255, 0.55);
			backdrop-filter: var(--fm-glass-blur);
			border: 1px dashed rgba(203, 213, 225, 0.8); border-radius: 10px;
			font-size: 0.72rem; line-height: 1.45; color: #64748b; padding: 0;
		}
		.fm350-footer-summary {
			padding: 7px 12px; cursor: pointer; font-weight: 600; color: #475569;
			list-style: none; user-select: none;
		}
		.fm350-footer-summary::-webkit-details-marker { display: none; }
		.fm350-footer-summary::before {
			content: ""; display: inline-block; width: 0; height: 0;
			margin-right: 7px; vertical-align: middle;
			border-left: 5px solid #64748b;
			border-top: 4px solid transparent; border-bottom: 4px solid transparent;
			transition: transform 0.2s ease;
		}
		.fm350-footer-note[open] .fm350-footer-summary::before { transform: rotate(90deg); }
		.fm350-footer-body { padding: 0 12px 9px 12px; }
		.fm350-footer-note[open] .fm350-footer-body { padding-top: 7px; border-top: 1px dashed rgba(203, 213, 225, 0.8); }

		.fm350-svg-icon { width: 15px; height: 15px; display: block; flex: 0 0 auto; }
		.fm350-svg-thermo { width: 22px; height: 22px; display: block; }
		.fm350-svg-sensor-mini { width: 13px; height: 13px; display: block; flex: 0 0 auto; }
		.fm350-icon-btn { width: 13px; height: 13px; }

		@keyframes fm350-steam-rise {
			0% { transform: translateY(0); opacity: 0.1; }
			50% { opacity: 0.9; }
			100% { transform: translateY(-4px); opacity: 0; }
		}
		.fm350-anim-heat-wave { animation: fm350-steam-rise 1.8s ease-in-out infinite; }
		.fm350-hw-1 { animation-delay: 0.2s; }
		.fm350-hw-2 { animation-delay: 0.6s; }
		.fm350-hw-3 { animation-delay: 1.0s; }
		@keyframes fm350-thermo-pulse {
			0%, 100% { transform: scale(1); opacity: 0.9; }
			50% { transform: scale(1.2); opacity: 1; filter: drop-shadow(0 0 3px currentColor); }
		}
		.fm350-anim-thermo-core { transform-origin: 12px 18px; animation: fm350-thermo-pulse 2.2s ease-in-out infinite; }
		@keyframes fm350-heat-shake {
			0%, 100% { transform: scale(1); }
			50% { transform: scale(1.08); filter: drop-shadow(0 0 2px #ef4444); }
		}
		.fm350-anim-hot-shake { transform-origin: 10px 10px; animation: fm350-heat-shake 1.6s ease-in-out infinite; }
		@keyframes fm350-ping { 75%, 100% { transform: scale(2.2); opacity: 0; } }
		@keyframes fm350-wave { 0% { transform: scale(0.85); opacity: 1; } 100% { transform: scale(1.6); opacity: 0; } }
		.fm350-anim-wave { transform-origin: 12px 7px; animation: fm350-wave 2.2s cubic-bezier(0.2, 0.8, 0.2, 1) infinite; }
		.fm350-anim-wave-1 { animation-delay: 0s; }
		.fm350-anim-wave-2 { animation-delay: 1.1s; }
		@keyframes fm350-spin-radar { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
		.fm350-anim-spin { transform-origin: 12px 12px; animation: fm350-spin-radar 3.5s linear infinite; }
		@keyframes fm350-pulse-subtle { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.05); opacity: 0.85; } }
		.fm350-anim-pulse-subtle { transform-box: fill-box; transform-origin: center; animation: fm350-pulse-subtle 2s infinite ease-in-out; }

		/* ---------------- 手机 / 窄屏专项 ----------------
		   桌面 auto-fit 在窄容器里会退化成单列，长页要滚很久；这里显式固定
		   双列并让长值换行，温控区纵向重排，表格取消横向滚动。 */
		@media (max-width: 767px) {
			.fm350-dashboard { padding: 2px 0 12px 0; }
			.fm350-hero {
				flex-direction: column; align-items: stretch; gap: 8px;
				padding: 10px 12px; margin-bottom: 10px; border-radius: 12px;
			}
			.fm350-hero-info h2 { font-size: 1.02rem; gap: 6px; }
			.fm350-hero-desc { font-size: 0.72rem; }
			.fm350-hero-action { display: flex; justify-content: flex-end; }
			.fm350-refresh-btn { padding: 5px 10px !important; font-size: 0.75rem !important; }
			.fm350-section-title { margin: 12px 0 6px 0; font-size: 0.85rem; gap: 6px; }
			/* 历史样式表 fm350/css/fm350.css 里的 .fm350-grid.fm350-grid-wide（280px 阈值）
			 * 权重为 0,2,0，会压过本块 0,1,0 的媒体查询，导致「网络概览」在手机上仍是单列。
			 * 这里带上外层容器补足权重，且不依赖样式表加载顺序。 */
			.fm350-grid, .fm350-grid-wide,
			.fm350-dashboard .fm350-grid.fm350-grid-wide {
				grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;
			}
			.fm350-glass-card { padding: 10px 11px; border-radius: 12px; }
			.fm350-card-header { gap: 5px; margin-bottom: 6px; align-items: flex-start; }
			.fm350-card-icon-box { width: 23px; height: 23px; border-radius: 6px; }
			.fm350-card-title { font-size: 0.71rem; line-height: 1.35; letter-spacing: 0; text-transform: none; }
			.fm350-card-value { font-size: 1rem; line-height: 1.3; gap: 4px; }
			.fm350-card-sub { font-size: 0.7rem; line-height: 1.5; }
			/* 两列后副标题变窄，平衡换行避免出现单字孤行；
			 * 不支持 text-wrap: balance 的内核自动回退为普通换行。 */
			.fm350-card-sub { text-wrap: pretty; }
			.fm350-hero-desc { text-wrap: balance; }
			.fm350-bars-wrap { height: 14px; }
			.fm350-thermal-dashboard {
				flex-direction: column; align-items: stretch; gap: 8px;
				padding: 10px 12px; border-radius: 12px;
			}
			.fm350-thermal-left { gap: 9px; }
			.fm350-thermo-badge { width: 40px; height: 40px; border-radius: 10px; }
			.fm350-thermal-main-val { font-size: 1.32rem; }
			.fm350-thermal-right-metrics {
				display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
				gap: 8px; width: 100%;
			}
			.fm350-thermal-metric-v { font-size: 0.88rem; }
			.fm350-sensors-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
			.fm350-sensor-card { padding: 7px 9px; border-radius: 9px; }
			.fm350-sensor-name { font-size: 0.68rem; }
			.fm350-sensor-val { font-size: 0.98rem; }
			.fm350-sensor-code { display: none; }
			.fm350-table-card { overflow-x: visible; }
			.fm350-table-card table { table-layout: fixed; }
			.fm350-table-key { width: 38%; padding: 6px 8px; font-size: 0.72rem; }
			.fm350-table-val { padding: 6px 8px; font-size: 0.74rem; }
			.fm350-footer-note { margin-top: 12px; }
			.fm350-footer-summary { padding: 6px 10px; }
			.fm350-footer-body { padding: 0 10px 8px 10px; }
			.fm350-loading-hint { padding: 8px 10px; margin-bottom: 8px; font-size: 0.72rem; }
		}
		@media (max-width: 480px) {
			.fm350-grid, .fm350-grid-wide, .fm350-sensors-grid { gap: 8px; }
			.fm350-card-title { font-size: 0.7rem; }
			.fm350-card-value { font-size: 0.98rem; }
			.fm350-card-sub { font-size: 0.69rem; }
			.fm350-sensor-info { gap: 4px; }
			.fm350-sensor-id { padding: 1px 4px; }
			.fm350-pill-tag { font-size: 0.64rem; padding: 1px 5px; }
		}
		@media (max-width: 340px) {
			.fm350-grid, .fm350-grid-wide, .fm350-sensors-grid { grid-template-columns: 1fr; }
		}
		@media (hover: none) {
			.fm350-glass-card:hover, .fm350-sensor-card:hover {
				transform: none; box-shadow: var(--fm-glass-shadow);
			}
		}
		@media (prefers-reduced-motion: reduce) {
			.fm350-glass-card, .fm350-sensor-card, .fm350-temp-bar-fill,
			.fm350-refresh-btn, .fm350-footer-summary::before { transition: none; }
			.fm350-anim-heat-wave, .fm350-anim-thermo-core, .fm350-anim-hot-shake,
			.fm350-anim-wave, .fm350-anim-spin, .fm350-anim-pulse-subtle,
			.fm350-indicator-ping, .fm350-loading-spin, .fm350-peak-badge { animation: none; }
		}
	`;

	var style = E('style', { 'id': styleId }, css);
	document.head.appendChild(style);
}

return view.extend({
	load: function() {
		/* 关键：不在 load 里阻塞等待后端采集。
		   背景：后端原先每条 AT 命令前会 drain 空等 200 ms，一次 status 串 26 条命令
		   实测约 5.7 s；而 LuCI 在 load() 的 Promise resolve 之前不会调用 render()，
		   整页因此白屏数秒。
		   后端已修复（去空等 + 命令间隔限速），status 现约 1.0 s，但这里仍保留骨架化：
		   一是 AT 通道本身会波动（模组重注册、信号差时单条命令可达数百毫秒），
		   二是界面先可见、再原地补数据，比「整页等一个 Promise」体验稳定得多。 */
		return api.cssReady().then(function() { return null; });
	},

	render: function() {
		api.injectCss();
		injectFrostedGlassTheme();
		api.injectMobileCss();

		var self = this;

		/* build() 即原来的整段渲染逻辑；data 为 null 表示骨架阶段 */
		function build(data, loading) {
		var stRes = (data && data[0]) || {};
		var netRes = (data && data[1]) || {};
		var st = stRes.ok ? (stRes.value || {}) : (loading === true ? {} : null);
		var net = netRes.ok ? (netRes.value || null) : null;

		var info = st ? (st.info || {}) : {};
		var sig = st ? (st.signal || {}) : {};
		var pdp = st ? (st.pdp || {}) : {};
		/* PDP 状态与 IP/DNS 来自 fm350d 对模组的 AT 查询，是会话信息的权威数据源。
		   net.status 仅是主机内核快照，用于接口/路由就绪态，不用于展示当前 PDP IP/DNS。 */
		var pdpActive = !!pdp.active;
		var pdpHasIpv4 = pdpActive && !!pdp.ipv4;
		var pdpHasIpv6 = pdpActive && !!pdp.ipv6;
		var pdpStatus = pdpActive ? _('Подключено') :
			(!info.iccid ? _('SIM не готова / нет сервиса') :
				/* ВАЖНО: проверка регистрозависима — «Зарегистрирован (…)» из modem/signal.rs (reg_text)
				 * содержит токен с прописной, а «Не зарегистрирован» — нет; меняя текст, сохрани это различие. */
				(sig.reg_state && sig.reg_state.indexOf('Зарегистрирован') < 0 ? _('Нет сервиса / не зарегистрирован') : _('PDP не активирован')));
		var temp = st ? (st.temperature || null) : null;
		var sensors = (temp && temp.sensors) ? temp.sensors : [];
		/* 无模组工作状态：/api/status 在模组缺席/端口失配时返回结构化待机
		   状态（ok:true + modem_present:false），页面明确提示已暂停拨号与路由守卫，
		   不再把「离线」误显示成固件通道正常。 */
		var modemState = st ? (st.modem_state || (st.modem_present === false ? 'absent' : 'ready')) : '';
		var noModem = modemState === 'absent';
		var portMismatch = modemState === 'port-mismatch';
		var standby = noModem || portMismatch;

		var level = bars(sig.csq) || barsFromRsrp(sig.rsrp);
		var g = grade(sig.rsrp, sig.sinr);
		var gText = gradeText(g);

		var nodes = [];

		/* 顶部 Hero 控制栏 */
		nodes.push(E('div', { 'class': 'fm350-hero' }, [
			E('div', { 'class': 'fm350-hero-info' }, [
				E('h2', {}, [
					SVG_ICONS.tower(),
					_('Состояние модема FM350-GL'),
					loading === true ? tag(_('Загрузка…'), 'ok')
					                 : noModem ? tag(_('Модем не обнаружен'), 'bad')
					                 : portMismatch ? tag(_('AT-порт недоступен'), 'bad')
					                 : (st && st.at_ready ? tag(_('В сети'), 'good') : tag(_('Не в сети'), 'bad'))
				]),
				E('div', { 'class': 'fm350-hero-desc' }, [
					noModem
						? _('Ожидание без модема: подключение, контроль маршрутов и проверки самовосстановления приостановлены; после подключения модема работа возобновится автоматически')
						: portMismatch
							? _('Обнаружены порты Fibocom, но настроенный AT-порт недоступен: выполняются только контроль порта и автовыбор')
							: _('Версия прошивки: ') + v(info.firmware, '-') + ' · ' + _('канал PCIe/USB работает штатно')
				])
			]),
			E('div', { 'class': 'fm350-hero-action' }, [
				E('button', {
					'class': 'fm350-refresh-btn',
					'click': ui.createHandlerFn(self, function(ev) { ev.preventDefault(); location.reload(); })
				}, [
					SVG_ICONS.refresh(),
					_('Обновить данные')
				])
			])
		]));

		if (loading === true) {
			nodes.push(E('div', { 'class': 'fm350-loading-hint' }, [
				E('span', { 'class': 'fm350-loading-spin' }),
				_('Чтение данных из модема в реальном времени… (AT-канал опрашивается последовательно и монопольно, обычно это занимает несколько секунд)')
			]));
		}

		if (standby) {
			var standbyRows = [
				E('strong', {}, noModem ? _('Модем FM350 не обнаружен') : _('AT-порт недоступен')),
				E('br'),
				E('span', {}, noModem
					? _('Плагин перешёл в режим ожидания без модема: опрос AT, подключение, контроль маршрутов, самовосстановление канала данных и проверка публичной сети пропускаются, сетевая конфигурация хоста не изменяется; запросы LuCI возвращаются сразу и не блокируют страницу управления.')
					: _('Обнаружены порты Fibocom, но настроенный AT-порт недоступен; плагин выполняет только контроль порта и автовыбор, подключение и сетевые проверки приостановлены.')),
				E('br'),
				E('span', {}, _('Настроен AT-порт: ') + v(st.at_port, '-')),
				st.reason ? E('div', { 'style': 'margin-top: 8px;' }, [ E('code', {}, st.reason) ]) : ''
			];
			nodes.push(E('div', {
				'class': 'fm350-soft-hint',
				'style': 'margin-bottom: 20px;'
			}, standbyRows));
			return E('div', { 'class': 'fm350-dashboard' }, nodes);
		}

		if (!st) {
			/* 后端暂未就绪 / 采集超时属于暂时状态：用轻量提示，
			   只有确认守护未运行 / ubus 调用失败时才给出可操作的排查指引。 */
			var cause = stRes.cause || '';
			var transient = (cause === 'no-envelope' || cause === 'empty' ||
				cause === 'bad-shape' || cause === 'timeout' || cause === 'backend' ||
				cause === 'circuit-open' || cause === 'not-listening');
			var tip = transient
				? _('Состояние модема временно недоступно (нет SIM, не готов или бэкенд выполняет опрос). Оно восстановится автоматически, действий не требуется.')
				: _('Не удалось получить состояние от бэкенда fm350d. Убедитесь, что служба запущена и AT-порт не занят другим процессом.');
			nodes.push(E('div', {
				'class': transient ? 'fm350-soft-hint' : 'alert-message warning',
				'style': 'margin-bottom: 20px;'
			}, [
				tip,
				E('br'),
				E('code', {}, v(stRes.error, ''))
			]));
		}

		/* ---------------- 一、网络概览 ---------------- */
		nodes.push(E('div', { 'class': 'fm350-section-title' }, [ SVG_ICONS.radar(), _('Обзор сети') ]));
		nodes.push(E('div', { 'class': 'fm350-grid fm350-grid-wide' }, [
			card(_('Общий сигнал (SIGNAL)'),
				[ signalBars(sig.overall_level || 0),
				  v(sig.overall != null ? fmt1(sig.overall) + ' / 100' : null, _('Неизвестно')),
				  sig.overall_grade ? tag(sig.overall_grade, overallKind(sig.overall)) : '' ],
				(sig.overall_used && sig.overall_used.length)
					? _('Взвешенная оценка: ') + sig.overall_used.join(' + ')
					: _('Недостаточно данных для расчёта'),
				'radar'),

			card(_('Оператор'), operatorText(sig), v(sig.reg_state, _('Неизвестно')), 'tower'),

			card(_('Тип сети'),
				v(sig.rat, _('Неизвестно')),
				joinParts([
					sig.band ? _('Диапазон ') + sig.band : '',
					sig.bandwidth ? _('Ширина канала ') + sig.bandwidth : ''
				]),
				'tower'),

			card(_('Уровень сигнала (RSRP)'),
				[ signalBars(level),
				  v(sig.rsrp != null ? sig.rsrp + ' dBm' : null, _('Неизвестно')) ],
				joinParts([
					sig.rssi_dbm != null ? 'RSSI ' + sig.rssi_dbm + ' dBm' : '',
					'CSQ ' + v(sig.csq)
				])),

			card(_('Качество сигнала (RSRQ)'),
				[ v(sig.rsrq != null ? fmt1(sig.rsrq) + ' dB' : null, _('Неизвестно')),
				  sig.rsrq_grade ? tag(sig.rsrq_grade, rsrqKind(sig.rsrq)) : '' ],
				_('Отл. ≥ -10 dB, хор. ≥ -15 dB, сред. ≥ -19.5 dB')),

			card(_('Сигнал/шум (SINR)'),
				v(sig.sinr != null ? fmt1(sig.sinr) + ' dB' : null, _('Неизвестно')),
				joinParts([
					gText ? _('Оценка ') + gText : '',
					_('Отл. ≥ 20 dB, хор. ≥ 13 dB')
				])),

			card(_('Обслуживающая сота'),
				sig.pci ? 'PCI ' + sig.pci : _('Неизвестно'),
				joinParts([
					sig.arfcn ? 'ARFCN ' + sig.arfcn : '',
					sig.lac ? 'TAC ' + sig.lac : '',
					sig.cid ? 'CID ' + sig.cid : ''
				])),

			card(_('Температура модема'),
				temp ? v(temp.modem != null ? fmt1(temp.modem) + ' ℃'
					: (temp.peak != null ? fmt1(temp.peak) + ' ℃' : null), _('Неизвестно')) : _('Неизвестно'),
				temp ? joinParts([
					temp.soc_max != null ? _('Пик SoC ') + fmt1(temp.soc_max) + ' ℃' : '',
					temp.peak != null ? _('Максимум на кристалле ') + fmt1(temp.peak) + ' ℃' : '',
					sensors.length ? _('Активных датчиков: ') + sensors.length : ''
				]) : '',
				'thermometer')
		]));

		/* ---------------- 二、连接与接口 ---------------- */
		nodes.push(E('div', { 'class': 'fm350-section-title' }, [ SVG_ICONS.chip(), _('Подключение и интерфейсы') ]));
		nodes.push(E('div', { 'class': 'fm350-grid' }, [
			card(_('Модель модема'),
				v(info.model, _('Неизвестно')),
				joinParts([ info.manufacturer, info.firmware ]),
				'chip'),

			card(_('AT-канал'),
				[ dot(st && st.at_ready), v(st && st.at_ready ? _('Готов') : _('Недоступен')) ],
				v(st ? st.at_port : '', '')),

			card(_('Контекст PDP'),
				[ dot(pdpActive), pdpStatus ],
				_('APN ') + v(pdp.apn) + ' · ' + v(pdp.pdp_type, '')),

			card(_('IPv4-адрес'), v(pdpActive ? pdp.ipv4 : null, pdpActive ? _('Не назначен') : _('Не подключено')),
				pdpActive ? v(pdp.ipv6, '') : '', 'ethernet'),
			card(_('DNS-серверы'), (pdpActive && pdp.dns && pdp.dns.length) ? pdp.dns.join(', ') : '-', _('По состоянию PDP модема'))
		]));

		/* ---------------- 三、信号细节 ---------------- */
		nodes.push(E('div', { 'class': 'fm350-section-title' }, [ SVG_ICONS.tower(), _('Детали сигнала') ]));
		nodes.push(E('div', { 'class': 'fm350-table-card' }, [
			E('table', {}, [
				E('tbody', {}, [
					row(_('Оператор'), operatorText(sig)),
					row(_('Тип сети'), sig.rat),
					row(_('Состояние регистрации'), sig.reg_state),
					row(_('Диапазон'), sig.band),
					row(_('Источник диапазона'), sig.band_source),
					row(_('Ширина канала'), sig.bandwidth),
					row('RSRP', sig.rsrp != null ? sig.rsrp + ' dBm' : null),
					row('RSRQ', sig.rsrq != null ? fmt1(sig.rsrq) + ' dB' : null),
					row(_('Оценка RSRQ'), sig.rsrq_grade),
					row('SINR', sig.sinr != null ? fmt1(sig.sinr) + ' dB' : null),
					row(_('Оценка сигнала'), gText ? gText + ' (' + (g === 'good' ? 'SINR ≥ 20 dB' : g === 'ok' ? 'SINR ≥ 13 dB' : g === 'mid' ? 'SINR ≥ 0 dB' : 'SINR < 0 dB') + ')' : null),
					row(_('Общий сигнал'), sig.overall != null
						? fmt1(sig.overall) + ' / 100 (' + v(sig.overall_grade, '') + _(', веса SINR 0.40 / RSRP 0.35 / RSRQ 0.25') + ')'
						: null),
					row(_('Состав общего сигнала'), (sig.overall_used && sig.overall_used.length) ? sig.overall_used.join(' + ') : null),
					row('RSSI', sig.rssi_dbm != null ? sig.rssi_dbm + ' dBm' : null),
					row('CSQ', sig.csq != null ? sig.csq + (parseInt(sig.csq) >= 99 ? _(' (не поддерживается модемом)') : '') : null),
					row('BER', sig.ber != null ? sig.ber + (parseInt(sig.ber) >= 99 ? _(' (недоступно)') : '') : null),
					row('PCI', sig.pci),
					row('ARFCN', sig.arfcn),
					row(_('LAC / TAC'), sig.lac),
					row(_('ID соты'), sig.cid),
					row(_('Агрегация несущих'), (sig.ca && sig.ca.length) ? sig.ca.join(' / ') : null),
					row(_('Источник сигнала'), sig.source)
				])
			])
		]));

		/* ---------------- 四、温度传感器（重点优化） ---------------- */
		if (temp && sensors.length) {
			nodes.push(E('div', { 'class': 'fm350-section-title' }, [
				SVG_ICONS.thermometer(),
				_('Матрица датчиков температуры'),
				E('span', { 'class': 'fm350-pill-tag' }, _('Активных датчиков: ') + sensors.length)
			]));

			// 统计计算
			var peakVal = temp.peak != null ? parseFloat(temp.peak) : null;
			var sum = 0, count = 0, peakMeta = null;
			sensors.forEach(function(s) {
				var id = Array.isArray(s) ? s[0] : (s && s.id);
				var val = Array.isArray(s) ? s[1] : (s && s.value);
				var f = parseFloat(val);
				if (!isNaN(f)) {
					sum += f;
					count++;
					if (peakVal != null && f === peakVal && !peakMeta) {
						peakMeta = sensorMeta(id);
					}
				}
			});
			var avgVal = count > 0 ? (sum / count) : null;
			var overallLevel = getTempLevel(peakVal != null ? peakVal : 45);

			var levelLabelMap = {
				'cool': _('Прохладно'),
				'normal': _('В норме'),
				'warm': _('Небольшой нагрев'),
				'hot': _('Перегрев')
			};

			/* 1. 毛玻璃温控总览看板 */
			var thermalBanner = E('div', { 'class': 'fm350-thermal-dashboard' }, [
				E('div', { 'class': 'fm350-thermal-left' }, [
					E('div', { 'class': 'fm350-thermo-badge level-' + overallLevel }, SVG_ICONS.thermometer()),
					E('div', { 'class': 'fm350-thermal-main-stat' }, [
						E('div', { 'class': 'fm350-thermal-main-label' }, _('Максимальная температура датчиков')),
						E('div', { 'class': 'fm350-thermal-main-val' }, [
							peakVal != null ? fmt1(peakVal) : '-',
							E('small', {}, '℃'),
							tag(levelLabelMap[overallLevel], overallLevel === 'cool' ? 'good' : (overallLevel === 'normal' ? 'ok' : (overallLevel === 'warm' ? 'mid' : 'bad')))
						])
					])
				]),
				E('div', { 'class': 'fm350-thermal-right-metrics' }, [
					E('div', { 'class': 'fm350-thermal-metric-item' }, [
						E('div', { 'class': 'fm350-thermal-metric-k' }, _('Источник максимальной температуры')),
						E('div', { 'class': 'fm350-thermal-metric-v' }, peakMeta ? peakMeta.name : _('SoC/PA'))
					]),
					E('div', { 'class': 'fm350-thermal-metric-item' }, [
						E('div', { 'class': 'fm350-thermal-metric-k' }, _('Средняя по кристаллу')),
						E('div', { 'class': 'fm350-thermal-metric-v' }, avgVal != null ? fmt1(avgVal) + ' ℃' : '-')
					]),
					temp.soc_max != null ? E('div', { 'class': 'fm350-thermal-metric-item' }, [
						E('div', { 'class': 'fm350-thermal-metric-k' }, _('Пик ядра SoC')),
						E('div', { 'class': 'fm350-thermal-metric-v' }, fmt1(temp.soc_max) + ' ℃')
					]) : ''
				])
			]);
			nodes.push(thermalBanner);

			/* 2. 传感器网格排版 (Frosted Card Grid) */
			var sensorCards = sensors.map(function(s) {
				var id = Array.isArray(s) ? s[0] : (s && s.id);
				var val = Array.isArray(s) ? s[1] : (s && s.value);
				var meta = sensorMeta(id);
				var fVal = parseFloat(val);
				var hot = (peakVal != null && !isNaN(fVal) && fVal === peakVal);
				var lvl = getTempLevel(val);

				// 进度百分比标定：按 30℃～85℃ 区间换算
				var pct = 0;
				if (!isNaN(fVal)) {
					pct = Math.min(100, Math.max(0, Math.round(((fVal - 30) / (85 - 30)) * 100)));
				}

				return E('div', { 'class': 'fm350-sensor-card' + (hot ? ' fm350-is-peak' : '') }, [
					E('div', { 'class': 'fm350-sensor-head' }, [
						E('div', { 'class': 'fm350-sensor-info' }, [
							SVG_ICONS.sensorMini(hot),
							E('span', { 'class': 'fm350-sensor-id' }, '#' + id),
							E('span', { 'class': 'fm350-sensor-name' }, meta.name)
						]),
						hot ? E('span', { 'class': 'fm350-peak-badge' }, _('Пик PEAK')) : ''
					]),
					E('div', { 'class': 'fm350-sensor-temp-box' }, [
						E('span', { 'class': 'fm350-sensor-val' }, [
							fmt1(val),
							E('span', { 'style': 'font-size: 0.85rem; font-weight: 500; color: #64748b; margin-left: 2px;' }, '℃')
						]),
						E('span', { 'class': 'fm350-sensor-code' }, meta.code)
					]),
					E('div', { 'class': 'fm350-temp-bar-bg' }, [
						E('div', {
							'class': 'fm350-temp-bar-fill fill-' + lvl,
							'style': 'width: ' + pct + '%'
						})
					])
				]);
			});

			nodes.push(E('div', { 'class': 'fm350-sensors-grid' }, sensorCards));
		}

		/* ---------------- 五、识别信息 ---------------- */
		nodes.push(E('div', { 'class': 'fm350-section-title' }, [ SVG_ICONS.chip(), _('Идентификация') ]));
		nodes.push(E('div', { 'class': 'fm350-table-card' }, [
			E('table', {}, [
				E('tbody', {}, [
					row('IMEI', info.imei),
					row(_('Серийный номер'), info.serial),
					row('IMSI', info.imsi),
					row('ICCID', info.iccid),
					row(_('Режим USB'), info.usb_mode),
					row(_('Слот SIM'), simSlotText(info.sim_slot)),
					row(_('Центр SMS'), info.sms_center)
				])
			])
		]));

		/* ---------------- 六、网络接口 ---------------- */
		if (net) {
			nodes.push(E('div', { 'class': 'fm350-section-title' }, [ SVG_ICONS.ethernet(), _('Сетевые интерфейсы') ]));
			nodes.push(E('div', { 'class': 'fm350-table-card' }, [
				E('table', {}, [
					E('tbody', {}, [
						row(_('Интерфейс IPv4'), net.iface),
						row(_('Интерфейс IPv6'), net.iface_v6),
						row(_('Физический сетевой интерфейс'), net.dev),
						row(_('IPv4-адрес PDP'), pdpHasIpv4 ? pdp.ipv4 : null),
						row(_('IPv6-адрес PDP'), pdpHasIpv6 ? pdp.ipv6 : null),
						/* 观测主机侧默认路由是否就位（v4/v6 分开看），并结合模组 PDP
						   状态与内核接口/路由快照给出链路就绪结论。 */
						row(_('Маршрут по умолчанию IPv4'), pdpHasIpv4 && net.default4 != null ? (net.default4 ? _('Установлен') : _('Не установлен')) : null),
						(pdpHasIpv6 && net.ipv6 && net.ipv6.length)
							? row(_('Маршрут по умолчанию IPv6'), net.default6 != null ? (net.default6 ? _('Установлен') : _('Не установлен')) : null)
							: null,
						row(_('PDP DNS'), (pdpActive && pdp.dns && pdp.dns.length) ? pdp.dns.join(', ') : null),
						row(_('Маршруты интерфейса'), ((pdpHasIpv4 || pdpHasIpv6) && net.routes && net.routes.length) ? net.routes.join('  |  ') : null),
						row(_('Состояние интерфейса'), net.up ? _('Включён') : _('Не включён')),
						row(_('Канал готов'), (pdpActive && net.up &&
							((pdpHasIpv4 && net.default4) ||
								(pdpHasIpv6 && net.ipv6 && net.ipv6.length && net.default6)))
							? _('Да') : _('Нет'))
					])
				])
			]));
		}

		/* 底部半透明提示卡 */
		nodes.push(E('details', { 'class': 'fm350-footer-note' }, [
			E('summary', { 'class': 'fm350-footer-summary' }, _('Пояснения к данным (нажмите, чтобы развернуть)')),
			E('div', { 'class': 'fm350-footer-body' }, [
			_('Все значения на этой странице поступают от модема в реальном времени; если значение получить не удалось, показывается «-».'),
			_('«Диапазон» и «Ширина канала» — это декодированные из исходных кодов, сообщённых модемом, названия диапазонов и значения ширины канала; '),
			_('если модем не сообщил диапазон, он рассчитывается по ARFCN; в обоих случаях источник указан в строке «Источник диапазона»; '),
			_('название «Оператора» берётся из встроенной в плагин таблицы MCC/MNC, цифровой код — как сообщил модем.'),
			E('br'),
			_('«Оценка RSRQ», «Оценка сигнала» и «Общий сигнал (SIGNAL)» — производные значения: '),
			_('общий сигнал получается нормированием RSRP / RSRQ / SINR к 0..100 и '),
			_('взвешиванием SINR 0.40 / RSRP 0.35 / RSRQ 0.25 (только по полученным показателям, '),
			_('с перенормировкой по доступным весам); состав оценки см. в таблице «Детали сигнала»; в решениях о состоянии канала он не участвует.'),
			E('br'),
			_('IMEI и серийный номер на этой странице доступны только для чтения. Для записи нужно явно включить разрешение на странице «Настройки службы» и подтвердить действие, '),
			_('перед записью бэкенд автоматически сохранит прежнее значение в /etc/fm350/imei.backup.')
		])
	]));

		return E('div', { 'class': 'fm350-dashboard' }, nodes);
		}

		var host = E('div', { 'class': 'fm350-dashboard-host' });

		/* 1) 先出骨架：界面立刻可见，不再是数秒白屏 */
		host.appendChild(build(null, true));

		/* 2) 并发取数，到达后在同一容器内原地重绘（不整页刷新） */
		Promise.all([ api.status(), api.net() ]).then(function(data) {
			host.removeChild(host.firstChild);
			host.appendChild(build(data, false));
		}).catch(function(e) {
			var hint = host.querySelector('.fm350-loading-hint');
			if (hint)
				hint.textContent = _('Ошибка чтения данных реального времени: ') + e;
		});

		return host;
	}
});
