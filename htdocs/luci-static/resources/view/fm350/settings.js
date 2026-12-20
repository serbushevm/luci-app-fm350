/*
 * LuCI FM350-GL 5G 模组服务设置页面 (White Frosted Glass Edition)
 * 支持动态矢量动效、毛玻璃卡片、自适应响应式布局与现代化交互
 */
'use strict';
'require view';
'require form';
'require uci';
'require ui';
'require fm350.api as api';

/* IMEI Luhn 校验位验证（算法与后端 imei::luhn_ok 一致）。
   仅作客户端提示，不阻断提交——部分厂商 IMEI 不严格符合 Luhn。 */
function imeiLuhnOk(v) {
	if (!/^[0-9]{15}$/.test(v))
		return false;
	var sum = 0;
	for (var i = 0; i < 15; i++) {
		var d = v.charCodeAt(i) - 48;
		if ((14 - i) % 2 === 1) {
			d *= 2;
			if (d > 9)
				d -= 9;
		}
		sum += d;
	}
	return sum % 10 === 0;
}

/* 后端调用统一走 fm350.api（rpcd ucode 代理 → fm350d） */
function notify(res, okMsg) {
	api.notify(res, okMsg);
}

/* 权威时间展示：只格式化后端 epoch（/api/time 返回），不拿浏览器时钟当时间源。
 * 时区由后端解析：系统时区优先，未配置/UTC 时默认莫斯科时间（Europe/Moscow）。
 * 优先用 Intl 按 IANA 时区格式化（支持夏令时），失败再按后端偏移兜底。
 * 这里的缺省值必须与后端 nettime.rs 的 DEFAULT_TIMEZONE / DEFAULT_UTC_OFFSET_MINUTES 一致。 */
function fmtBackendTime(ms, t) {
	if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0)
		return '-';
	t = t || {};
	var zone = (typeof t.timezone === 'string' && t.timezone) ? t.timezone : 'Europe/Moscow';
	var offset = (typeof t.utcOffsetMinutes === 'number' && isFinite(t.utcOffsetMinutes))
		? t.utcOffsetMinutes : 180;
	function p2(n) { return n < 10 ? '0' + n : '' + n; }
	function fromOffset() {
		var d = new Date(ms + offset * 60000);
		if (isNaN(d.getTime()))
			return '-';
		return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' '
			+ p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds());
	}
	try {
		if (typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
			var fmt = new Intl.DateTimeFormat('en-CA', {
				timeZone: zone,
				year: 'numeric', month: '2-digit', day: '2-digit',
				hour: '2-digit', minute: '2-digit', second: '2-digit',
				hourCycle: 'h23'
			});
			var parts = {};
			fmt.formatToParts(new Date(ms)).forEach(function(p) { parts[p.type] = p.value; });
			if (parts.year && parts.month && parts.day && parts.hour && parts.minute && parts.second) {
				var hh = parts.hour === '24' ? '00' : parts.hour;
				return parts.year + '-' + parts.month + '-' + parts.day + ' '
					+ hh + ':' + parts.minute + ':' + parts.second;
			}
		}
	} catch (e) { /* 非 IANA 时区串等场景回退固定偏移 */ }
	return fromOffset();
}

function fmtOffsetMs(v) {
	if (typeof v !== 'number' || !isFinite(v))
		return '-';
	return (v >= 0 ? '+' : '') + v.toFixed(1).replace('.', ',') + ' мс';
}

function splitNtpServers(value) {
	if (Array.isArray(value))
		return value.map(function(v) { return String(v).trim(); }).filter(function(v) { return v.length > 0; });
	return String(value == null ? '' : value)
		.split(/[\s,]+/)
		.map(function(v) { return v.trim(); })
		.filter(function(v) { return v.length > 0; });
}

/* IPv4 字面量：四段十进制，每段 0-255 且不带前导 0（与标准库的严格解析一致）。 */
function isIpv4Literal(v) {
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v))
		return false;
	return v.split('.').every(function(p) {
		return (p === '0' || p.charAt(0) !== '0') && parseInt(p, 10) <= 255;
	});
}

/* IPv6 字面量（不含方括号与 zone id）：至多一个 `::`，每组 1-4 位十六进制，
 * 没有 `::` 时必须恰好 8 组。返回规范化键（供去重），非法返回 null。 */
function ipv6Key(v) {
	var halves = v.toLowerCase().split('::');
	if (halves.length > 2)
		return null;
	var head = halves[0] ? halves[0].split(':') : [];
	var tail = (halves.length === 2 && halves[1]) ? halves[1].split(':') : [];
	if (halves.length === 1 && head.length !== 8)
		return null;
	// 有 `::` 时显式组最多 7 个（`::` 至少代表一组 0）
	if (halves.length === 2 && head.length + tail.length > 7)
		return null;
	var groups = head.slice();
	if (halves.length === 2) {
		for (var z = 8 - head.length - tail.length; z > 0; z--)
			groups.push('0');
	}
	groups = groups.concat(tail);
	for (var i = 0; i < groups.length; i++) {
		if (!/^[0-9a-f]{1,4}$/.test(groups[i]))
			return null;
		groups[i] = String(parseInt(groups[i], 16));
	}
	return groups.join(':');
}

/* 公网连通性探测目标的列表校验器（逗号分隔的 IP 字面量，1-8 个）。
 * 服务设置页是 CBI 表单，保存时直接写 UCI、不经过后端的 config::validate_value，
 * 所以这里的检查必须是完整的：格式、地址族、重复项（IPv6 按规范化后的地址比较）。 */
function probeTargetsValidator(ipv6) {
	return function(section_id, value) {
		var items = String(value || '').split(',').map(function (v) { return v.trim(); });
		if (items.length > 8 || items.indexOf('') >= 0)
			return _('Введите от 1 до 8 адресов');
		var family = ipv6 ? 'IPv6' : 'IPv4';
		var seen = {};
		for (var i = 0; i < items.length; i++) {
			var v = items[i];
			var key = ipv6 ? ipv6Key(v) : (isIpv4Literal(v) ? v : null);
			if (key === null || key === '0.0.0.0' || key === '0:0:0:0:0:0:0:0')
				return _('Недопустимый адрес ') + family + ': ' + v;
			if (seen[key])
				return _('Повторяющийся адрес: ') + v;
			seen[key] = true;
		}
		return true;
	};
}

function ntpStatusNode(t) {
	t = t || {};
	var synced = t.synced === true;
	var enabled = t.enabled !== false;
	var warn = !synced && enabled;
	var title = synced
		? (_('Время синхронизировано по NTP') + (t.stale ? _(' (данные устарели, повторяем запрос)') : ''))
		: (enabled ? _('Время ещё не синхронизировано. Используются часы устройства.') : _('Синхронизация по NTP отключена. Используются часы устройства.'));
	if (enabled && t.syncing && !synced)
		title = _('Синхронизация времени по NTP…');
	var tz = t.timezone || 'Europe/Moscow';
	var tzSource = (t.timezoneSource === 'system') ? _('Системный часовой пояс') : _('Московское время (по умолчанию)');
	var stateClass = synced ? 'is-ok' : (enabled ? 'is-warn' : 'is-off');

	function kv(label, val, opts) {
		opts = opts || {};
		return E('div', { 'class': 'fm350-ntp-kv' + (opts.error ? ' is-error' : '') }, [
			E('span', { 'class': 'fm350-ntp-k' }, label),
			E('span', { 'class': 'fm350-ntp-v' + (opts.mono ? ' fm350-ntp-mono' : '') }, val)
		]);
	}

	var rows = [
		kv(_('Текущее время'), fmtBackendTime(t.nowMs, t), { mono: true }),
		kv(_('Часовой пояс'), tz + ' (' + tzSource + ')'),
		kv(_('Источник времени'), t.source === 'ntp' ? 'NTP' : _('Часы устройства'))
	];
	if (synced) {
		rows.push(kv(_('Сервер'), t.server || '-', { mono: true }));
		rows.push(kv(_('Смещение'), fmtOffsetMs(t.offsetMs), { mono: true }));
		rows.push(kv(_('Задержка (RTT)'), typeof t.rttMs === 'number' ? t.rttMs.toFixed(1).replace('.', ',') + ' мс' : '-', { mono: true }));
		rows.push(kv(_('Стратум'), String(t.stratum || '-')));
		rows.push(kv(_('Последняя синхронизация'), fmtBackendTime(t.lastSyncAtMs, t), { mono: true, error: false }));
	}
	if (t.lastError)
		rows.push(kv(_('Последняя ошибка'), t.lastError, { error: true }));

	return E('div', { 'class': 'fm350-hold-badge fm350-ntp-status ' + stateClass + (warn || t.lastError ? ' is-warn-style' : '') }, [
		E('div', { 'class': 'fm350-ntp-head' }, [
			E('span', { 'class': 'fm350-ntp-dot' }),
			E('strong', { 'class': 'fm350-ntp-title' }, title)
		]),
		E('div', { 'class': 'fm350-ntp-kv-list' }, rows)
	]);
}

function updateNtpStatusNode(t) {
	if (typeof document === 'undefined')
		return;
	var node = document.querySelector('[id$="-_ntp_status"]');
	if (!node)
		return;
	node.innerHTML = '';
	node.appendChild(ntpStatusNode(t));
}

/* ---------------- 移动网络二态开关 ---------------- */
function cfunLevel(raw) {
	if (typeof raw !== 'string')
		return null;

	var m = /\+CFUN:\s*(\d+)/.exec(raw);
	if (!m)
		return null;

	/* 官方 AT 手册 v2.2 §4.2：AT+CFUN? 返回的是 `+CFUN: <power_mode>,<STK_mode>`，
	   其中 <power_mode> 只有 1=开机 / 2=无效 / 4=飞行模式，**并非回显 <fun>**；
	   <fun> 的取值 0/1/4/5/6/7/8/15 只出现在 AT+CFUN=? 的测试响应里。
	   实测：下发 AT+CFUN=0（最小功能）后回读得到 4 —— 手册定义 4 即 Airplane mode，
	   故 4 必须映射为飞行态，否则用户切到飞行模式后刷新页面会看到「状态未知」。
	   0 与 15 属防御性冗余（个别固件可能直接回显 <fun>），其中 15 = Reset。 */
	if (m[1] === '0' || m[1] === '4')
		return false;
	if (m[1] === '1' || m[1] === '15')
		return true;
	return null;
}

/* 自绘二态开关：点击立即下发 AT+CFUN，下发期间锁定防止连点，
   失败回滚到点击前的状态。LuCI 的 form.Flag 语义是「保存后生效」，
   与「点击即下发」不符，因此这里自绘控件。 */
function createRadioSwitch(initial) {
	var state = { online: initial, busy: false, failed: false };

	var stateLabel = E('span', { 'class': 'fm350-switch-state' });
	var hint = E('span', { 'class': 'fm350-switch-hint' },
		_('Вкл. = рабочий режим: доступен интернет и SMS; выкл. = режим полёта: приём и передача отключены для экономии энергии и снижения нагрева'));
	var knob = E('span', { 'class': 'fm350-switch-knob' });
	var track = E('span', {
		'class': 'fm350-switch-track',
		'role': 'switch',
		'tabindex': '0',
		'aria-label': _('Мобильная сеть')
	}, [ knob ]);

	function paint() {
		var known = state.online === true || state.online === false;
		var on = state.online === true;

		track.classList.toggle('is-on', known && on);
		track.classList.toggle('is-unknown', !known);
		track.classList.toggle('is-busy', state.busy);
		track.setAttribute('aria-checked', known && on ? 'true' : 'false');
		track.setAttribute('aria-disabled', state.busy ? 'true' : 'false');

		stateLabel.classList.toggle('is-off', known && !on);

		if (state.busy)
			stateLabel.textContent = _('Отправка команды AT+CFUN, подождите…');
		else if (!known)
			stateLabel.textContent = state.failed
				? _('Не удалось получить текущее состояние (нажмите переключатель, чтобы вернуть режим онлайн)')
				: _('Текущее состояние неизвестно');
		else
			stateLabel.textContent = on
				? _('В сети · радиочасть работает')
				: _('Режим полёта · радиочасть отключена');
	}

	function toggle() {
		if (state.busy)
			return false;

		var target = state.online === true ? '0' : '1';
		var previous = state.online;

		state.busy = true;
		state.failed = false;
		paint();

		api.cfun(target).then(function(res) {
			state.busy = false;

			if (res && res.ok) {
				state.online = (target === '1');
				paint();
				ui.addNotification(null, E('p', target === '1'
					? _('Рабочий режим включён, модем заново регистрируется в сети, сигнал скоро появится')
					: _('Включён режим полёта, модем прекратил приём и передачу')), 'success');
			} else {
				state.online = previous;
				state.failed = true;
				paint();
				ui.addNotification(null, E('p', _('Ошибка переключения: ')
					+ ((res && res.error) || _('неизвестная ошибка'))
					+ _('. Если указано, что порт занят, проверьте его состояние в разделе «Управление AT-портом»')), 'danger');
			}
		});

		return false;
	}

	track.addEventListener('click', toggle);
	track.addEventListener('keydown', function(ev) {
		if (ev.key === 'Enter' || ev.key === ' ') {
			ev.preventDefault();
			toggle();
		}
	});

	paint();

	var root = E('div', { 'class': 'fm350-radio-switch' }, [
		track,
		E('div', { 'class': 'fm350-switch-meta' }, [ stateLabel, hint ])
	]);

	/* 异步状态注入接口：页面渲染不再等待 AT+CFUN?（模组缺席时该命令
	 * 以前要等满 at_timeout，经 rpcd 同步转发会堵住整个 ubus 通道），
	 * 现在先以「状态未知」渲染，数据回来后再更新。 */
	root.updateState = function(v) {
		state.online = v;
		state.failed = (v == null);
		paint();
	};

	return root;
}

/* ---------------- 动态矢量 SVG 渲染组件库 ---------------- */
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

var SVG_ICONS = {
	// 守护进程：双动力同步啮合齿轮
	cogs: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<g class="fm350-anim-spin-cw">
					<circle cx="9" cy="9" r="3.2"/>
					<path d="M9 1.5v2.2M9 14.3v2.2M1.5 9h2.2M14.3 9h2.2M3.7 3.7l1.6 1.6M12.7 12.7l1.6 1.6M3.7 14.3l1.6-1.6M12.7 5.3l1.6-1.6" stroke-linecap="round"/>
				</g>
				<g class="fm350-anim-spin-ccw">
					<circle cx="17.2" cy="17.2" r="2.2"/>
					<path d="M17.2 12.8v1.4M17.2 20.2v1.4M12.8 17.2h1.4M20.2 17.2h1.4M14.1 14.1l1 1M19.3 19.3l1 1M14.1 20.3l1-1M19.3 15.1l1-1" stroke-linecap="round"/>
				</g>
			</svg>
		`);
	},
	// 串口通信：端口端子与动态脉冲数据流
	serial: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<rect x="2.5" y="5.5" width="19" height="13" rx="3.5"/>
				<circle cx="6.5" cy="12" r="1.5" fill="currentColor"/>
				<circle cx="12" cy="12" r="1.5" fill="currentColor"/>
				<circle cx="17.5" cy="12" r="1.5" fill="currentColor"/>
				<line class="fm350-anim-tx" x1="6.5" y1="1.5" x2="6.5" y2="5.5" stroke="currentColor" stroke-linecap="round"/>
				<line class="fm350-anim-rx" x1="17.5" y1="1.5" x2="17.5" y2="5.5" stroke="currentColor" stroke-linecap="round"/>
				<circle class="fm350-anim-pulse-point" cx="12" cy="12" r="3.2" stroke="currentColor" stroke-opacity="0.3"/>
			</svg>
		`);
	},
	// 模组控制：无线电基站天线与动态脉冲波
	radioMode: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<path d="M12 18v3M8 21h8" stroke-linecap="round"/>
				<circle cx="12" cy="15" r="2" fill="currentColor"/>
				<path class="fm350-anim-wave-1" d="M8.5 11.5a5 5 0 0 1 7 0" stroke-linecap="round"/>
				<path class="fm350-anim-wave-2" d="M5.5 8.5a9 9 0 0 1 13 0" stroke-linecap="round"/>
				<path class="fm350-anim-wave-3" d="M2.5 5.5a13.5 13.5 0 0 1 19 0" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 安全警示盾牌：高危锁闭与呼吸光环 (IMEI 维护)
	shieldDanger: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<path d="M12 2.5l7 3.2v6.1c0 5.4-3.5 9.8-7 11.2-3.5-1.4-7-5.8-7-11.2V5.7l7-3.2z"/>
				<line x1="12" y1="8" x2="12" y2="12.5" stroke-width="2" stroke-linecap="round"/>
				<circle class="fm350-anim-danger-blink" cx="12" cy="16.2" r="1.3" fill="currentColor"/>
			</svg>
		`);
	},
	// 硬件诊断芯片：微处理器与发光引脚
	diagnostic: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<rect x="5" y="5" width="14" height="14" rx="2.5"/>
				<rect class="fm350-anim-chip-die fm350-svg-breathe" x="9" y="9" width="6" height="6" rx="1" fill="currentColor" fill-opacity="0.15"/>
				<path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" stroke-linecap="round"/>
			</svg>
		`);
	},
	// 权威时间：时钟表盘与指针
	clock: function(cls) {
		return parseSvg(`
			<svg class="fm350-svg-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
				<circle class="fm350-svg-ping" cx="12" cy="12" r="9.2" stroke-opacity="0.3"/>
				<circle cx="12" cy="12" r="9.2"/>
				<path d="M12 6.8V12l3.4 2.1" stroke-linecap="round" stroke-linejoin="round"/>
				<circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none"/>
				<path d="M12 2.8v1.4M21.2 12h-1.4M12 21.2v-1.4M2.8 12h1.4" stroke-linecap="round" opacity="0.55"/>
			</svg>
		`);
	},
	// 端口雷达探测
	probe: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<circle cx="12" cy="12" r="9.5" stroke-opacity="0.3"/>
				<path class="fm350-anim-spin-cw fm350-svg-spin" d="M12 2.5a9.5 9.5 0 0 1 9.5 9.5" stroke-linecap="round"/>
				<circle class="fm350-svg-breathe" cx="12" cy="12" r="2.2" fill="currentColor"/>
			</svg>
		`);
	},
	// SIM 卡切换
	simSwitch: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H14l5 5v12.5a2.5 2.5 0 0 1-2.5 2.5h-10A2.5 2.5 0 0 1 4 19.5v-15z"/>
				<path d="M8 12h8M13 9l3 3-3 3" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		`);
	},
	// USB 模式切换
	usbMode: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<circle cx="12" cy="19" r="2" fill="currentColor"/>
				<path d="M12 17V5M12 5l-2.5 2.5M12 5l2.5 2.5"/>
				<path d="M12 12h4.5a1.5 1.5 0 0 0 1.5-1.5V9"/>
				<circle cx="18" cy="8" r="1.5"/>
				<path d="M12 14.5H7.5A1.5 1.5 0 0 1 6 13V11"/>
				<rect x="4.5" y="8" width="3" height="3"/>
			</svg>
		`);
	},
	// 模组重启 / 冷复位
	reboot: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l.67.75" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
		`);
	},
	// 备份原厂 IMEI
	backup: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
				<polyline points="17 21 17 13 7 13 7 21"/>
				<polyline points="7 3 7 8 15 8"/>
			</svg>
		`);
	},
	// 下发写入 IMEI
	writeKey: function(cls) {
		return parseSvg(`
			<svg class="fm350-btn-icon ${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
				<path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
			</svg>
		`);
	}
};

/* ---------------- 注入白色毛玻璃现代设计系统 ---------------- */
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
	var styleId = 'fm350-service-glass-styles';
	if (document.getElementById(styleId)) return;

	var css = `
		:root {
			/* 白色毛玻璃核心变量体系 (Light Glass Theme) */
			--fm-glass-bg: rgba(255, 255, 255, 0.76);
			--fm-glass-bg-hover: rgba(255, 255, 255, 0.92);
			--fm-glass-bg-card: rgba(255, 255, 255, 0.82);
			--fm-glass-border: rgba(255, 255, 255, 0.95);
			--fm-glass-border-subtle: rgba(226, 232, 240, 0.8);
			--fm-glass-border-focus: rgba(37, 99, 235, 0.45);
			--fm-glass-shadow: 0 10px 30px -4px rgba(15, 23, 42, 0.05), 0 4px 12px -2px rgba(15, 23, 42, 0.02);
			--fm-glass-shadow-hover: 0 16px 38px -4px rgba(37, 99, 235, 0.09), 0 6px 16px -2px rgba(15, 23, 42, 0.03);
			--fm-glass-blur: blur(22px) saturate(190%);

			/* 品牌与状态色彩 */
			--fm-primary: #2563eb;
			--fm-primary-dark: #1d4ed8;
			--fm-primary-gradient: linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%);
			--fm-primary-glow: 0 6px 20px -2px rgba(37, 99, 235, 0.35);

			--fm-danger: #ef4444;
			--fm-danger-gradient: linear-gradient(135deg, #f43f5e 0%, #e11d48 100%);
			--fm-danger-glow: 0 6px 20px -2px rgba(225, 29, 72, 0.35);

			--fm-success: #10b981;
			--fm-warning: #f59e0b;

			--fm-text-title: #0f172a;
			--fm-text-body: #334155;
			--fm-text-muted: #64748b;
			--fm-text-light: #94a3b8;
		}

		/* 页面容器整体微调 */
		.fm350-service-page {
			font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
			color: var(--fm-text-body);
			padding: 6px 0 36px 0;
			position: relative;
		}

		/* 顶部服务 Hero 看板 (Bento 态势展示) */
		.fm350-serv-hero {
			background: linear-gradient(135deg, rgba(255, 255, 255, 0.92) 0%, rgba(240, 246, 255, 0.85) 100%);
			backdrop-filter: var(--fm-glass-blur);
			-webkit-backdrop-filter: var(--fm-glass-blur);
			border: 1px solid var(--fm-glass-border);
			border-radius: 22px;
			padding: 22px 28px;
			box-shadow: var(--fm-glass-shadow), inset 0 1px 1px 0 rgba(255, 255, 255, 0.95);
			display: flex;
			align-items: center;
			justify-content: space-between;
			flex-wrap: wrap;
			gap: 18px;
			margin-bottom: 24px;
			position: relative;
			overflow: hidden;
			transition: all 0.3s ease;
		}
		.fm350-serv-hero:hover {
			box-shadow: var(--fm-glass-shadow-hover);
			transform: translateY(-1px);
		}
		.fm350-serv-hero::after {
			content: "";
			position: absolute;
			top: -45px; right: -45px;
			width: 180px; height: 180px;
			background: radial-gradient(circle, rgba(14, 165, 233, 0.12) 0%, transparent 70%);
			border-radius: 50%;
			pointer-events: none;
		}
		.fm350-hero-left {
			display: flex;
			align-items: center;
			gap: 16px;
			z-index: 1;
		}
		.fm350-hero-avatar {
			width: 58px;
			height: 58px;
			border-radius: 17px;
			background: linear-gradient(135deg, rgba(37, 99, 235, 0.12) 0%, rgba(14, 165, 233, 0.16) 100%);
			border: 1px solid rgba(255, 255, 255, 0.9);
			color: var(--fm-primary);
			display: flex;
			align-items: center;
			justify-content: center;
			box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.18);
			position: relative;
			flex-shrink: 0;
		}
		.fm350-hero-meta h3 {
			margin: 0 0 5px 0;
			font-size: 1.35rem;
			font-weight: 700;
			display: flex;
			align-items: center;
			gap: 10px;
			color: var(--fm-text-title);
			letter-spacing: -0.01em;
		}
		.fm350-hero-meta p {
			margin: 0;
			font-size: 0.84rem;
			color: var(--fm-text-muted);
			display: flex;
			align-items: center;
			gap: 6px;
			flex-wrap: wrap;
		}

		/* 状态胶囊徽标 */
		.fm350-status-pill {
			display: inline-flex;
			align-items: center;
			gap: 6px;
			padding: 3px 10px;
			border-radius: 999px;
			font-size: 0.74rem;
			font-weight: 600;
			background: rgba(16, 185, 129, 0.12);
			color: #047857;
			border: 1px solid rgba(16, 185, 129, 0.25);
		}
		.fm350-status-pill.is-offline {
			background: rgba(239, 68, 68, 0.12);
			color: #b91c1c;
			border-color: rgba(239, 68, 68, 0.25);
		}
		.fm350-dot-pulse {
			width: 7px;
			height: 7px;
			border-radius: 50%;
			background: currentColor;
			box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.35);
			animation: fm350-pulse-ring 2s infinite ease-in-out;
		}
		.fm350-status-pill.is-offline .fm350-dot-pulse {
			box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.35);
			animation: none;
		}

		/* Hero 右侧监控芯片 */
		.fm350-hero-chips {
			display: flex;
			align-items: center;
			gap: 10px;
			flex-wrap: wrap;
			z-index: 1;
		}
		.fm350-chip-badge {
			display: inline-flex;
			align-items: center;
			gap: 7px;
			background: rgba(255, 255, 255, 0.88);
			border: 1px solid rgba(226, 232, 240, 0.9);
			padding: 6px 14px;
			border-radius: 12px;
			font-size: 0.82rem;
			font-weight: 600;
			color: var(--fm-text-body);
			box-shadow: 0 2px 6px rgba(15, 23, 42, 0.03);
			transition: all 0.2s ease;
		}
		.fm350-chip-badge:hover {
			border-color: rgba(37, 99, 235, 0.3);
			background: #ffffff;
		}
		.fm350-chip-badge code {
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
			color: var(--fm-primary);
			font-size: 0.84rem;
			background: rgba(37, 99, 235, 0.06);
			padding: 2px 6px;
			border-radius: 6px;
		}

		/* ---------------- 毛玻璃表单卡片 (Section) ---------------- */
		.fm350-service-page .cbi-map { margin: 0; }
		.fm350-service-page .cbi-map-descr {
			color: var(--fm-text-muted);
			font-size: 0.88rem;
			margin-bottom: 22px;
			padding-left: 4px;
			line-height: 1.5;
		}
		.fm350-service-page .cbi-section {
			background: var(--fm-glass-bg) !important;
			backdrop-filter: var(--fm-glass-blur) !important;
			-webkit-backdrop-filter: var(--fm-glass-blur) !important;
			border: 1px solid var(--fm-glass-border) !important;
			border-radius: 20px !important;
			padding: 24px 26px !important;
			box-shadow: var(--fm-glass-shadow), inset 0 1px 0 rgba(255, 255, 255, 0.95) !important;
			margin-bottom: 24px !important;
			transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1) !important;
			position: relative;
		}
		.fm350-service-page .cbi-section:hover {
			background: var(--fm-glass-bg-hover) !important;
			box-shadow: var(--fm-glass-shadow-hover), inset 0 1px 0 rgba(255, 255, 255, 0.95) !important;
		}

		/* 卡片标题与图标栏 */
		.fm350-service-page .cbi-section-legend,
		.fm350-service-page .cbi-section > h3 {
			font-size: 1.1rem !important;
			font-weight: 700 !important;
			color: var(--fm-text-title) !important;
			border-bottom: 1px solid rgba(226, 232, 240, 0.7) !important;
			padding-bottom: 14px !important;
			margin-bottom: 16px !important;
			display: flex !important;
			align-items: center !important;
			gap: 10px !important;
			letter-spacing: -0.01em;
		}
		.fm350-legend-icon {
			width: 26px;
			height: 26px;
			border-radius: 8px;
			background: rgba(37, 99, 235, 0.08);
			color: var(--fm-primary);
			display: inline-flex;
			align-items: center;
			justify-content: center;
			flex-shrink: 0;
		}
		.fm350-legend-icon svg {
			width: 17px;
			height: 17px;
		}

		.fm350-service-page .cbi-section-descr {
			font-size: 0.83rem !important;
			color: var(--fm-text-muted) !important;
			margin-bottom: 18px !important;
			line-height: 1.55 !important;
		}

		/* 表单项行样式 */
		.fm350-service-page .cbi-value {
			padding: 12px 0 !important;
			border-bottom: 1px dashed rgba(226, 232, 240, 0.65) !important;
			display: flex;
			align-items: center;
			flex-wrap: wrap;
			transition: background-color 0.15s ease;
		}
		.fm350-service-page .cbi-value:hover {
			background-color: rgba(248, 250, 252, 0.5);
			border-radius: 8px;
		}
		.fm350-service-page .cbi-value:last-child {
			border-bottom: none !important;
		}
		.fm350-service-page .cbi-value-title {
			font-size: 0.88rem !important;
			font-weight: 600 !important;
			color: #334155 !important;
			width: 26% !important;
			min-width: 140px !important;
		}
		.fm350-service-page .cbi-value-field {
			flex: 1 !important;
			min-width: 0;
		}

		/* ---------------- IMEI 高危区域专属毛玻璃样式 ---------------- */
		.fm350-danger-card {
			background: linear-gradient(135deg, rgba(255, 255, 255, 0.90) 0%, rgba(255, 241, 242, 0.84) 100%) !important;
			border: 1px solid rgba(244, 63, 94, 0.3) !important;
			box-shadow: 0 10px 30px -4px rgba(225, 29, 72, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.95) !important;
		}
		.fm350-danger-card::before {
			content: "";
			position: absolute;
			top: 0; left: 0; right: 0;
			height: 3.5px;
			background: var(--fm-danger-gradient);
			border-radius: 20px 20px 0 0;
		}
		.fm350-danger-card .fm350-legend-icon {
			background: rgba(244, 63, 94, 0.12);
			color: #e11d48;
		}

		/* 冷复位危险操作卡片：图标 + 标题/说明 + 右侧按钮，窄屏纵向堆叠 */
		.fm350-service-page .fm350-danger-row {
			display: flex !important;
			align-items: center !important;
			gap: 14px !important;
			background: linear-gradient(135deg, rgba(255, 251, 245, 0.97), rgba(255, 241, 242, 0.92)) !important;
			border: 1px solid rgba(244, 63, 94, 0.26) !important;
			border-left: 1px solid rgba(244, 63, 94, 0.26) !important;
			border-radius: 16px !important;
			padding: 15px 17px !important;
			margin-top: 14px !important;
			box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.95), 0 8px 20px -12px rgba(225, 29, 72, 0.22) !important;
		}
		.fm350-service-page .fm350-danger-row:hover,
		.fm350-service-page .fm350-danger-row:focus-within {
			background: linear-gradient(135deg, rgba(255, 252, 247, 0.99), rgba(255, 238, 240, 0.96)) !important;
			border-color: rgba(244, 63, 94, 0.38) !important;
		}
		.fm350-danger-icon {
			width: 40px;
			height: 40px;
			border-radius: 12px;
			background: rgba(244, 63, 94, 0.10);
			border: 1px solid rgba(244, 63, 94, 0.18);
			color: #e11d48;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			flex: 0 0 auto;
		}
		.fm350-danger-icon svg {
			width: 19px;
			height: 19px;
			display: block;
		}
		.fm350-danger-meta {
			flex: 1 1 auto;
			min-width: 0;
			display: flex;
			flex-direction: column;
			gap: 4px;
		}
		.fm350-danger-title {
			font-size: 0.92rem;
			font-weight: 700;
			color: #9f1239;
			line-height: 1.35;
			letter-spacing: -0.01em;
		}
		.fm350-danger-desc {
			font-size: 0.79rem;
			color: #64748b;
			line-height: 1.55;
			overflow-wrap: anywhere;
			white-space: normal;
		}
		.fm350-danger-action {
			flex: 0 0 auto;
			display: flex;
			align-items: center;
		}
		.fm350-danger-action .cbi-button-reset {
			min-width: 138px;
			min-height: 40px !important;
			padding: 8px 16px !important;
		}

		/* 输入框与选择控件优化 */
		.fm350-service-page input[type="text"],
		.fm350-service-page select {
			max-width: 100%;
			background: rgba(255, 255, 255, 0.92) !important;
			border: 1px solid var(--fm-glass-border-subtle) !important;
			border-radius: 11px !important;
			padding: 8px 14px !important;
			font-size: 0.88rem !important;
			color: #1e293b !important;
			transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1) !important;
			outline: none !important;
			box-shadow: 0 1px 3px rgba(0, 0, 0, 0.02) !important;
		}
		.fm350-service-page input[type="text"]:focus,
		.fm350-service-page select:focus {
			border-color: var(--fm-primary) !important;
			box-shadow: 0 0 0 3.5px rgba(37, 99, 235, 0.15), 0 2px 8px rgba(37, 99, 235, 0.08) !important;
			background: #ffffff !important;
		}
		.fm350-service-page .cbi-value-description {
			font-size: 0.79rem !important;
			color: var(--fm-text-muted) !important;
			margin-top: 6px !important;
			line-height: 1.5 !important;
			white-space: normal !important;
			overflow-wrap: anywhere;
		}
		.fm350-service-page textarea.cbi-input-textarea,
		.fm350-service-page textarea {
			width: 100% !important;
			max-width: 100% !important;
			min-height: 108px;
			box-sizing: border-box !important;
			background: rgba(255, 255, 255, 0.94) !important;
			border: 1px solid var(--fm-glass-border-subtle) !important;
			border-radius: 11px !important;
			padding: 10px 12px !important;
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important;
			font-size: 0.86rem !important;
			line-height: 1.6 !important;
			color: #1e293b !important;
			resize: vertical;
		}
		.fm350-service-page textarea:focus {
			border-color: var(--fm-primary) !important;
			box-shadow: 0 0 0 3.5px rgba(37, 99, 235, 0.15) !important;
			background: #fff !important;
			outline: none !important;
		}
		.fm350-service-page .fm350-ntp-status {
			display: block !important;
			width: 100%;
			max-width: 360px;
			box-sizing: border-box;
			padding: 0 !important;
			border: 1px solid rgba(203, 213, 225, 0.95) !important;
			border-radius: 14px !important;
			background: rgba(255, 255, 255, 0.92) !important;
			box-shadow: 0 4px 14px -8px rgba(15, 23, 42, 0.16) !important;
			font-family: inherit !important;
			font-size: 0.82rem !important;
			color: #334155 !important;
			line-height: 1.5 !important;
			white-space: normal !important;
			word-break: normal !important;
			overflow-wrap: anywhere;
			overflow: hidden;
		}
		.fm350-service-page .fm350-ntp-status.is-ok {
			border-color: rgba(16, 185, 129, 0.30) !important;
		}
		.fm350-service-page .fm350-ntp-status.is-warn {
			border-color: rgba(245, 158, 11, 0.38) !important;
			background: linear-gradient(135deg, #fffdf7 0%, #fff8eb 100%) !important;
		}
		.fm350-service-page .fm350-ntp-status.is-off {
			background: rgba(248, 250, 252, 0.92) !important;
		}
		.fm350-service-page .fm350-ntp-head {
			display: flex;
			align-items: center;
			gap: 8px;
			padding: 10px 13px;
			background: rgba(248, 250, 252, 0.72);
			border-bottom: 1px solid rgba(226, 232, 240, 0.82);
		}
		.fm350-service-page .fm350-ntp-status.is-ok .fm350-ntp-head {
			background: linear-gradient(90deg, rgba(236, 253, 245, 0.96), rgba(240, 253, 250, 0.72));
			border-bottom-color: rgba(16, 185, 129, 0.18);
		}
		.fm350-service-page .fm350-ntp-status.is-warn .fm350-ntp-head {
			background: linear-gradient(90deg, rgba(255, 251, 235, 0.96), rgba(255, 247, 237, 0.72));
			border-bottom-color: rgba(245, 158, 11, 0.22);
		}
		.fm350-service-page .fm350-ntp-dot {
			width: 8px;
			height: 8px;
			border-radius: 50%;
			background: #94a3b8;
			box-shadow: 0 0 0 3px rgba(148, 163, 184, 0.15);
			flex: 0 0 auto;
		}
		.fm350-service-page .fm350-ntp-status.is-ok .fm350-ntp-dot {
			background: #10b981;
			box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16);
			animation: fm350-ntp-pulse 2.4s ease-in-out infinite;
		}
		.fm350-service-page .fm350-ntp-status.is-warn .fm350-ntp-dot {
			background: #f59e0b;
			box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18);
		}
		@keyframes fm350-ntp-pulse {
			0%, 100% { box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16); }
			50% { box-shadow: 0 0 0 5px rgba(16, 185, 129, 0.07); }
		}
		.fm350-service-page .fm350-ntp-title {
			display: block;
			margin: 0 !important;
			font-size: 0.84rem !important;
			font-weight: 700 !important;
			line-height: 1.4 !important;
			color: #334155;
			overflow-wrap: anywhere;
		}
		.fm350-service-page .fm350-ntp-status.is-ok .fm350-ntp-title { color: #047857; }
		.fm350-service-page .fm350-ntp-status.is-warn .fm350-ntp-title { color: #b45309; }
		.fm350-service-page .fm350-ntp-status.is-off .fm350-ntp-title { color: #64748b; }
		.fm350-service-page .fm350-ntp-kv-list {
			display: flex;
			flex-direction: column;
			container-type: inline-size;
			padding: 7px 13px 8px;
		}
		.fm350-service-page .fm350-ntp-kv {
			display: grid;
			grid-template-columns: 40% minmax(0, 1fr);
			gap: 8px;
			align-items: baseline;
			padding: 4px 0;
			border-bottom: 1px dashed rgba(226, 232, 240, 0.62);
		}
		.fm350-service-page .fm350-ntp-kv:last-child {
			border-bottom: 0;
			padding-bottom: 2px;
		}
		.fm350-service-page .fm350-ntp-k {
			min-width: 0;
			font-size: 0.74rem;
			font-weight: 500;
			color: #64748b;
			line-height: 1.5;
			white-space: normal;
			overflow-wrap: anywhere;
		}
		/* 以卡片实际可用宽度为准，窄栏下让数值独占一行。 */
		@container (max-width: 280px) {
			.fm350-service-page .fm350-ntp-kv {
				grid-template-columns: minmax(0, 1fr);
				gap: 2px;
			}
		}
		.fm350-service-page .fm350-ntp-v {
			min-width: 0;
			font-size: 0.8rem;
			font-weight: 500;
			color: #1e293b;
			line-height: 1.5;
			overflow-wrap: anywhere;
			word-break: break-word;
		}
		.fm350-service-page .fm350-ntp-mono {
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
			font-size: 0.77rem !important;
			letter-spacing: -0.01em;
		}
		.fm350-service-page .fm350-ntp-kv.is-error .fm350-ntp-v { color: #dc2626; }

		/* ---------------- 现代化按钮体系 (美观毛玻璃与交互) ---------------- */
		.fm350-service-page .cbi-button {
			display: inline-flex !important;
			align-items: center !important;
			justify-content: center !important;
			gap: 7px !important;
			padding: 8px 18px !important;
			border-radius: 12px !important;
			font-size: 0.86rem !important;
			font-weight: 600 !important;
			cursor: pointer !important;
			transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1) !important;
			text-decoration: none !important;
			user-select: none !important;
			border: none !important;
		}

		/* 主要操作按钮 (蓝色渐变) */
		.fm350-service-page .cbi-button-apply {
			background: var(--fm-primary-gradient) !important;
			color: #ffffff !important;
			box-shadow: var(--fm-primary-glow) !important;
		}
		.fm350-service-page .cbi-button-apply:hover {
			filter: brightness(1.08) !important;
			transform: translateY(-1.5px) !important;
			box-shadow: 0 8px 24px -2px rgba(37, 99, 235, 0.42) !important;
		}
		.fm350-service-page .cbi-button-apply:active {
			transform: translateY(0.5px) scale(0.98) !important;
		}

		/* 危险 / 复位按钮 (玫瑰红渐变与警示毛玻璃) */
		.fm350-service-page .cbi-button-reset {
			background: linear-gradient(135deg, rgba(254, 242, 242, 0.95), rgba(255, 228, 230, 0.95)) !important;
			border: 1px solid rgba(244, 63, 94, 0.35) !important;
			color: #e11d48 !important;
			box-shadow: 0 2px 8px rgba(225, 29, 72, 0.08) !important;
		}
		.fm350-service-page .cbi-button-reset:hover {
			background: var(--fm-danger-gradient) !important;
			color: #ffffff !important;
			border-color: transparent !important;
			transform: translateY(-1.5px) !important;
			box-shadow: var(--fm-danger-glow) !important;
		}
		.fm350-service-page .cbi-button-reset:active {
			transform: translateY(0.5px) scale(0.98) !important;
		}

		/* 按钮内部内联 SVG 微标 */
		.fm350-btn-icon {
			width: 15px;
			height: 15px;
			flex-shrink: 0;
			vertical-align: -2px;
		}

		/* 状态微徽章 (AT Hold Badge) */
		.fm350-hold-badge {
			display: inline-block;
			background: rgba(255, 255, 255, 0.9);
			border: 1px solid rgba(203, 213, 225, 0.8);
			border-radius: 10px;
			padding: 8px 14px;
			font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
			font-size: 0.82rem;
			color: #334155;
			line-height: 1.6;
			box-shadow: 0 2px 6px rgba(0, 0, 0, 0.02);
		}
		.fm350-hold-badge.is-warn {
			background: rgba(254, 242, 242, 0.95);
			border-color: rgba(239, 68, 68, 0.4);
			color: #b91c1c;
		}

		/* ---------------- SVG 动效关键帧 ---------------- */
		.fm350-svg-icon {
			width: 22px;
			height: 22px;
			display: block;
		}
		@keyframes fm350-spin-clockwise {
			from { transform: rotate(0deg); }
			to { transform: rotate(360deg); }
		}
		@keyframes fm350-spin-c-clockwise {
			from { transform: rotate(0deg); }
			to { transform: rotate(-360deg); }
		}
		.fm350-anim-spin-cw {
			transform-origin: 9px 9px;
			animation: fm350-spin-clockwise 7.5s linear infinite;
		}
		.fm350-anim-spin-ccw {
			transform-origin: 17.2px 17.2px;
			animation: fm350-spin-c-clockwise 5s linear infinite;
		}

		/* 串口收发数据流动效 */
		@keyframes fm350-data-tx {
			0%, 100% { opacity: 0.3; transform: translateY(0); }
			50% { opacity: 1; transform: translateY(2px); stroke: #0ea5e9; }
		}
		@keyframes fm350-data-rx {
			0%, 100% { opacity: 0.3; transform: translateY(0); }
			50% { opacity: 1; transform: translateY(-2px); stroke: #2563eb; }
		}
		.fm350-anim-tx { animation: fm350-data-tx 1.3s infinite ease-in-out; }
		.fm350-anim-rx { animation: fm350-data-rx 1.3s infinite ease-in-out 0.65s; }
		@keyframes fm350-pulse-pt {
			0%, 100% { transform: scale(0.9); opacity: 0.2; }
			50% { transform: scale(1.3); opacity: 0.8; }
		}
		.fm350-anim-pulse-point {
			transform-origin: 12px 12px;
			animation: fm350-pulse-pt 2s infinite ease-in-out;
		}

		/* 射频天线广播波 */
		@keyframes fm350-wave-pulse {
			0% { opacity: 0.2; }
			50% { opacity: 1; stroke: #2563eb; }
			100% { opacity: 0.2; }
		}
		.fm350-anim-wave-1 { animation: fm350-wave-pulse 2s infinite ease-in-out; }
		.fm350-anim-wave-2 { animation: fm350-wave-pulse 2s infinite ease-in-out 0.4s; }
		.fm350-anim-wave-3 { animation: fm350-wave-pulse 2s infinite ease-in-out 0.8s; }

		/* 危险闪烁 */
		@keyframes fm350-danger-blink {
			0%, 100% { opacity: 0.35; }
			50% { opacity: 1; filter: drop-shadow(0 0 4px #ef4444); }
		}
		.fm350-anim-danger-blink { animation: fm350-danger-blink 1.8s ease-in-out infinite; }

		@keyframes fm350-pulse-ring {
			0%, 100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.4); }
			50% { box-shadow: 0 0 0 4px rgba(16, 185, 129, 0); }
		}

		/* ---------------- 移动网络二态开关 (iOS/macOS 白色毛玻璃风格) ---------------- */
		.fm350-radio-switch {
			display: flex;
			align-items: center;
			gap: 16px;
			flex-wrap: wrap;
		}
		.fm350-switch-track {
			position: relative;
			flex: none;
			box-sizing: border-box;
			width: 56px;
			height: 32px;
			border-radius: 999px;
			background: rgba(148, 163, 184, 0.38);
			border: 1px solid rgba(148, 163, 184, 0.55);
			cursor: pointer;
			outline: none;
			transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1);
			box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.05);
		}
		.fm350-switch-track.is-on {
			background: var(--fm-primary-gradient);
			border-color: rgba(37, 99, 235, 0.85);
			box-shadow: 0 4px 14px -2px rgba(37, 99, 235, 0.38), inset 0 1px 1px rgba(255, 255, 255, 0.4);
		}
		.fm350-switch-track.is-unknown {
			border-style: dashed;
		}
		.fm350-switch-track.is-busy {
			cursor: progress;
			opacity: 0.65;
		}
		.fm350-switch-track:focus-visible {
			box-shadow: 0 0 0 3.5px rgba(37, 99, 235, 0.28);
		}
		.fm350-switch-knob {
			position: absolute;
			top: 3.5px;
			left: 4px;
			width: 23px;
			height: 23px;
			border-radius: 50%;
			background: #ffffff;
			box-shadow: 0 2px 6px rgba(15, 23, 42, 0.25);
			transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
		}
		.fm350-switch-track.is-on .fm350-switch-knob {
			transform: translateX(25px);
		}
		.fm350-switch-meta {
			display: flex;
			flex-direction: column;
			gap: 3px;
			min-width: 0;
		}
		.fm350-switch-state {
			font-size: 0.88rem;
			font-weight: 600;
			color: #334155;
		}
		.fm350-switch-state.is-off {
			color: #b45309;
		}
		.fm350-switch-hint {
			font-size: 0.78rem;
			color: var(--fm-text-muted);
		}

		/* ---------------- 移动端与响应式适配 ---------------- */
		@media (max-width: 767px) {
			.fm350-serv-hero { padding: 18px 20px; gap: 14px; }
			.fm350-service-page .cbi-section { padding: 18px 18px !important; }
			.fm350-service-page .cbi-value { align-items: flex-start !important; padding: 11px 0 !important; }
			.fm350-service-page .cbi-value-title { width: 100% !important; min-width: 0 !important; margin-bottom: 6px; line-height: 1.35; }
			.fm350-service-page .cbi-value-description { margin-top: 6px !important; line-height: 1.55 !important; }
			.fm350-service-page .cbi-section-legend,
			.fm350-service-page .cbi-section > h3 { flex-wrap: wrap; }
			.fm350-hero-meta h3 { flex-wrap: wrap; }
			.fm350-hold-badge { word-break: break-all; }
			.fm350-service-page .cbi-button { width: 100%; margin-top: 4px; }
			.fm350-service-page .fm350-danger-row { flex-wrap: wrap; align-items: flex-start !important; gap: 11px !important; padding: 13px 13px !important; }
			.fm350-danger-meta { flex: 1 1 calc(100% - 56px); }
			.fm350-danger-action { flex: 1 1 100%; }
			.fm350-danger-action .cbi-button-reset { width: 100%; margin-top: 0 !important; }
			.fm350-service-page .fm350-ntp-status { max-width: 100%; }
		}
		@media (max-width: 480px) {
			.fm350-serv-hero { padding: 14px 16px; border-radius: 16px; }
			.fm350-service-page .cbi-section { padding: 15px 14px !important; border-radius: 16px !important; }
			.fm350-service-page .cbi-map-descr { margin-bottom: 14px; }
		}
	`;

	var style = E('style', { 'id': styleId }, css);
	document.head.appendChild(style);
}

return view.extend({
	/* 页面加载只做 sysfs 只读扫描（probe=0）：不做逐口独占探测、不碰 AT 通道。
	 * 模组未识别时本页必须在亚秒内渲染完成 —— 此前 load 即 probe=1 + AT 透传，
	 * 后端慢时经 rpcd 同步转发把整个 ubus 通道堵住，高级配置页会拖垮全局 LuCI。
	 * 占用探测只由「重新探测扫描」按钮显式触发。 */
	load: function() {
		return Promise.all([
			uci.load('fm350'),
			api.info(),
			api.imeiRead(),
			api.ports('0'),
			api.time()
	,
			api.cssReady()
		]);
	},

	render: function(data) {
		api.injectCss();
		injectFrostedGlassTheme();
		api.injectMobileCss();

		var info = (data[1] && data[1].ok && data[1].value) || {};
		var imei = (data[2] && data[2].ok && data[2].value) || {};
		var portsRes = data[3] || {};
		var pdata = (portsRes.ok && portsRes.value) || {};
		var timeRes = data[4] || {};
		var timeInfo = (timeRes.ok && timeRes.value) || { enabled: true, source: 'device' };
		var portList = pdata.ports || [];
		var atStats = pdata.stats || {};
		/* 端口扫描失败原因：用于在 AT 串口管理区给出显式诊断，
		   而不是让用户面对一个静默的空下拉框 */
		var portsError = portsRes.ok ? '' : (portsRes.error || _('Бэкенд не отвечает'));
		var curPort = pdata.current
			|| uci.get('fm350', 'main', 'at_port')
			|| '/dev/ttyUSB1';
		var writeEnabled = ('' + uci.get('fm350', 'main', 'imei_write')) === '1'
			|| imei.write_enabled === true;

		var isExclOk = atStats.open === true && (!atStats.other_pids || atStats.other_pids.length === 0);
		/* CFUN 状态不再阻塞页面渲染：渲染时按「状态未知」绘制，render 完成后
		   异步拉取并注入（见下方 _radio 选项与 fetchCfun）。 */
		var cfunNow = null;

		var m, s, o;

		m = new form.Map('fm350', _('Настройки службы FM350'),
			_('Основные параметры работы демона fm350d и взаимодействия с оборудованием. Кроме «Локального порта API» (для него требуется перезапуск службы), изменения применяются сразу после сохранения.'));

		/* ---------------- 一、服务设置 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Настройки демона'));
		s.anonymous = false;

		o = s.option(form.Flag, 'enabled', _('Включить демон'),
			_('После отключения фоновые периодические проверки и автопереподключение прекращаются; команды из LuCI по-прежнему можно отправлять вручную'));
		o.default = '1';

		o = s.option(form.Value, 'poll_interval', _('Интервал проверки (с)'),
			_('Интервал, с которым демон проверяет состояние PDP и наличие маршрута по умолчанию; минимум 5 секунд'));
		o.datatype = 'and(uinteger,min(5))';
		o.default = '30';

		o = s.option(form.Value, 'api_port', _('Локальный порт API'),
			_('Слушает только 127.0.0.1 для вызовов от прокси rpcd ucode; по умолчанию 8766; извне и из локальной сети недоступен'));
		o.datatype = 'and(port,min(1))';
		o.default = '8766';

		/* ---------------- 一之二、蜂窝接口与网关 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Сотовый интерфейс и шлюз'));
		s.description = _('Канал данных RNDIS не предоставляет DHCP, IPv4 настраивается демоном статически. Режим auto по умолчанию '
			+ 'определяет шлюз .1 в той же подсети и проверяет по ARP, разрешается ли он: если доступен, маршрут по умолчанию задаётся как «/24 + шлюз», '
			+ 'если недоступен — выполняется откат к маршруту на устройство без шлюза, onlink (прежнее поведение). '
			+ 'Вариант без шлюза полагается на ARP-прокси модема для любого публичного IP; у некоторых операторов он полностью не работает.');
		s.anonymous = false;

		o = s.option(form.ListValue, 'gateway_mode', _('Режим шлюза'),
			_('auto: определить и проверить шлюз .1 в той же подсети, при неудаче — откат; static: использовать указанный ниже шлюз; off: без шлюза (/32 + onlink)'));
		o.value('auto', _('auto (автоопределение с проверкой)'));
		o.value('static', _('static (заданный шлюз)'));
		o.value('off', _('off (без шлюза, onlink)'));
		o.default = 'auto';
		o.rmempty = false;

		o = s.option(form.Value, 'gateway', _('Статический шлюз'),
			_('Обязательно при gateway_mode=static; в режиме auto после успешной проверки фактический шлюз записывается сюда для удобства диагностики'));
		o.datatype = 'ip4addr';
		o.depends('gateway_mode', 'static');
		o.rmempty = false;

		o = s.option(form.Value, 'netmask', _('Маска подсети'),
			_('Пусто = определяется режимом шлюза: с шлюзом 255.255.255.0, без шлюза 255.255.255.255'));
		o.datatype = 'ip4addr';
		o.rmempty = true;

		o = s.option(form.Flag, 'data_guard', _('Контроль и самовосстановление канала данных'),
			_('Если передача данных по RNDIS остановилась (tx_errors растёт, а tx_packets не меняется), '
				+ 'поочерёдно применяются три ступени: «сброс сетевого интерфейса → переподключение → перезагрузка модема» с паузой 5 минут между ступенями'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'data_guard_rounds', _('Циклов до самовосстановления'),
			_('Сколько циклов подряд без прогресса по каналу данных требуется для запуска самовосстановления; минимум 1'));
		o.datatype = 'and(uinteger,min(1))';
		o.default = '3';
		o.depends('data_guard', '1');

		o = s.option(form.ListValue, 'unbound_policy', _('Восстановление связи без привязки RNDIS'),
			_('Если TX растёт, а rx_packets остаётся равным нулю, RNDIS не привязан к PDN. '
				+ 'В режиме auto роутер ждёт привязки со стороны модема и по истечении заданного времени сам восстанавливает связь. '
				+ 'В режиме assisted за привязку отвечает прошивка модема с atproxy 2.3.0, а роутер не вмешивается. '
				+ 'В режиме legacy роутер сразу использует поэтапное восстановление. Во всех режимах до привязки обслуживание субинтерфейса IPv6 приостановлено.'));
		o.value('auto', _('auto — с ожиданием (рекомендуется)'));
		o.value('assisted', _('assisted — отвечает модем'));
		o.value('legacy', _('legacy — отвечает роутер'));
		o.default = 'auto';
		o.rmempty = false;

		o = s.option(form.Value, 'unbound_fallback_secs', _('Ожидание сопутствующей прошивки (с)'),
			_('Только для auto: время, в течение которого самовосстановление хоста подавляется в ожидании привязки внутри модема. '
				+ 'По истечении времени ступенчатое самовосстановление хоста включается обратно с записью предупреждения, чтобы устройства без сопутствующей прошивки не оставались пассивными навсегда'));
		o.datatype = 'uinteger';
		o.validate = function(section_id, value) {
			var n = parseInt(value, 10);
			if (/^\d+$/.test(value) && n >= 30 && n <= 3600)
				return true;
			return _('Введите целое число секунд от 30 до 3600');
		};
		o.default = '600';
		o.rmempty = false;
		o.depends('unbound_policy', 'auto');

		/* ---------------- 一之二之二、公网连通性探测目标 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Проверка доступа в интернет'));
		s.description = _('Контроль доступа отправляет эхо-запрос (ICMP) с сотового интерфейса каждому адресу из списков; '
			+ 'адреса разделяются запятыми, в каждом списке от 1 до 8. '
			+ 'Если ни один адрес не ответил на ICMP, выполняется DNS-запрос к тем же адресам: ответ DNS также считается признаком доступности. '
			+ 'Указывайте адреса, которые стабильно отвечают из сети вашего оператора. '
			+ 'По умолчанию: 77.88.8.8, 8.8.8.8 (IPv4) и 2a02:6b8::feed:0ff, 2001:4860:4860::8888 (IPv6)');
		s.anonymous = false;

		o = s.option(form.Value, 'net_check_targets4', _('Адреса для проверки IPv4'),
			_('Если ни один адрес не отвечает, доступ считается потерянным и запускается самовосстановление'));
		o.default = '77.88.8.8,8.8.8.8';
		o.rmempty = false;
		o.validate = probeTargetsValidator(false);

		o = s.option(form.Value, 'net_check_targets6', _('Адреса для проверки IPv6'),
			_('Если ни один адрес не отвечает, пересоздаётся только субинтерфейс IPv6; переподключение возможно лишь при одновременной недоступности IPv4'));
		o.default = '2a02:6b8::feed:0ff,2001:4860:4860::8888';
		o.rmempty = false;
		o.validate = probeTargetsValidator(true);

		/* ---------------- 一之三、强制 DNS ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Принудительные DNS'));
		s.description = _('После успешного подключения плагин записывает четыре указанных ниже публичных DNS напрямую в созданные им '
			+ 'интерфейсы fm350 / fm350v6 и отключает peerdns, перекрывая DNS, сообщённые оператором через AT+GTDNS / '
			+ 'AT+CGCONTRDP. DNS IPv6 также записываются в dhcp.lan.dns и анонсируются локальной сети — '
			+ 'сначала через odhcpd, а если odhcpd не запущен, через dnsmasq. '
			+ 'Изменения применяются демоном в следующем цикле проверки без переподключения; '
			+ 'после отключения DNS оператора восстанавливаются со следующего подключения; пустое поле пропускается.');
		s.anonymous = false;

		o = s.option(form.Flag, 'dns_force', _('Включить принудительные DNS'),
			_('После отключения перекрытие прекращается: со следующего подключения используются DNS оператора, сообщённые модемом'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'dns4_primary', _('Основной DNS IPv4'),
			_('Рекомендуемое значение: 77.88.8.8 (Yandex DNS)'));
		o.datatype = 'ip4addr';
		o.default = '77.88.8.8';
		o.rmempty = false;
		o.depends('dns_force', '1');

		o = s.option(form.Value, 'dns4_secondary', _('Резервный DNS IPv4'),
			_('Рекомендуемое значение: 77.88.8.1 (Yandex DNS)'));
		o.datatype = 'ip4addr';
		o.default = '77.88.8.1';
		o.rmempty = false;
		o.depends('dns_force', '1');

		o = s.option(form.Value, 'dns6_primary', _('Основной DNS IPv6'),
			_('Рекомендуемое значение: 2a02:6b8::feed:0ff (Yandex DNS)'));
		o.datatype = 'ip6addr';
		o.default = '2a02:6b8::feed:0ff';
		o.rmempty = false;
		o.depends('dns_force', '1');

		o = s.option(form.Value, 'dns6_secondary', _('Резервный DNS IPv6'),
			_('Рекомендуемое значение: 2a02:6b8:0:1::feed:0ff (Yandex DNS)'));
		o.datatype = 'ip6addr';
		o.default = '2a02:6b8:0:1::feed:0ff';
		o.rmempty = false;
		o.depends('dns_force', '1');

		/* ---------------- 一之四、权威 NTP 时间同步 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Синхронизация времени (NTP)'));
		s.description = _('Независимый источник точного времени: демон периодически сверяет смещение часов с NTP-сервером; '
			+ 'на него опираются время отправки SMS и метки времени событий и задач. Без синхронизации или при её сбое используются часы устройства, '
			+ 'подключение, проверки и LuCI не блокируются. Изменения вступают в силу со следующего цикла синхронизации после сохранения.');
		s.anonymous = false;

		o = s.option(form.Flag, 'ntp_enable', _('Включить синхронизацию времени по NTP'),
			_('После отключения запросы NTP не отправляются, для времени в модулях плагина используются часы устройства'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.DynamicList, 'ntp_servers', _('Серверы NTP'),
			_('Опробуются по порядку, не более 8; допустимы домен, IP или host:port. По умолчанию: '
				+ 'ru.pool.ntp.org, ntp.msk-ix.ru, time.cloudflare.com'));
		o.placeholder = _('Введите адрес и нажмите +, чтобы добавить');
		o.default = 'ru.pool.ntp.org,ntp.msk-ix.ru,time.cloudflare.com';
		o.rmempty = false;
		o.allowduplicates = false;
		o.depends('ntp_enable', '1');
		/* 后端与 UCI 保存逗号分隔字符串；界面使用可增删的地址列表（与 DNS 列表一致），
		 * 每项独立输入框 + × 删除，底部输入框 + 添加。 */
		o.cfgvalue = function(section_id) {
			var raw = uci.get('fm350', section_id || 'main', 'ntp_servers');
			if (raw == null || raw === '')
				raw = this.default;
			return splitNtpServers(raw);
		};
		o.onchange = function(ev, section_id, value) {
			if (Array.isArray(value) && value.length > 8)
				ui.addNotification(_('Не более 8 серверов NTP; лишние будут проигнорированы при сохранении'), 'warning');
		};
		o.write = function(section_id, formvalue) {
			var items = splitNtpServers(formvalue);
			var cleaned = [];
			items.forEach(function(v) {
				if (cleaned.indexOf(v) === -1 && cleaned.length < 8) cleaned.push(v);
			});
			uci.set('fm350', section_id || 'main', 'ntp_servers', cleaned.join(','));
		};
		o.validate = function(section_id, value) {
			/* CBI 校验器挂在列表容器 div 上，触发校验时传入的 value 恒为空串；
			 * 此时应从控件实例读取完整条目数组。新增输入框的即时校验传入的是
			 * 字符串，直接按单项校验并拒绝空白/逗号。 */
			var items;
			if (Array.isArray(value)) {
				items = splitNtpServers(value);
			} else if (value != null && String(value).trim() !== '') {
				if (/[\s,]/.test(String(value).trim()))
					return _('Недопустимый формат адреса сервера: ') + String(value).trim();
				items = splitNtpServers(value);
			} else {
				var elem = this.getUIElement(section_id);
				items = splitNtpServers(elem && typeof elem.getValue === 'function'
					? elem.getValue() : this.cfgvalue(section_id));
			}
			if (items.length < 1 || items.length > 8)
				return _('Введите от 1 до 8 адресов серверов');
			var seen = {};
			for (var i = 0; i < items.length; i++) {
				if (seen[items[i]])
					return _('Повторяющийся адрес сервера: ') + items[i];
				seen[items[i]] = true;
				if (!/^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(:\d{1,5})?$/.test(items[i]))
					return _('Недопустимый формат адреса сервера: ') + items[i];
				var m = /:(\d{1,5})$/.exec(items[i]);
				if (m && (parseInt(m[1], 10) < 1 || parseInt(m[1], 10) > 65535))
					return _('Порт должен быть в диапазоне 1–65535: ') + items[i];
			}
			return true;
		};

		o = s.option(form.Value, 'ntp_sync_interval', _('Интервал синхронизации (с)'),
			_('60–86400 с, по умолчанию 1800 с (30 минут). Синхронизация выполняется сразу после запуска, далее — с этим интервалом'));
		o.datatype = 'and(uinteger,min(60),max(86400))';
		o.default = '1800';
		o.rmempty = false;
		o.depends('ntp_enable', '1');

		o = s.option(form.DummyValue, '_ntp_status', _('Текущее состояние синхронизации времени'));
		o.description = _('Снимок источника точного времени бэкенда в реальном времени, AT-порт не затрагивается; при сбое NTP сохраняется последнее смещение и используются часы устройства');
		o.rawhtml = true;
		o.cfgvalue = function() { return ntpStatusNode(timeInfo); };

		o = s.option(form.Button, '_btn_ntp_sync', _('Синхронизировать вручную'));
		o.inputtitle = _('Синхронизировать время сейчас');
		o.inputstyle = 'apply';
		o.description = _('Запросить у бэкенда немедленный цикл синхронизации NTP (ответ в фоне в течение 1 секунды); по завершении состояние выше обновится автоматически');
		o.onclick = function() {
			var baseline = timeInfo.lastAttemptAtMs || 0;
			return api.timeSync().then(function(res) {
				if (!res || !res.ok) {
					ui.addNotification(null,
						E('p', _('Ошибка запроса синхронизации: ') + ((res && res.error) || _('неизвестная ошибка'))), 'danger');
					return;
				}
				var tries = 0;
				function poll() {
					return api.time().then(function(r) {
						var t = (r && r.ok) ? r.value : null;
						if (t)
							updateNtpStatusNode(t);
						tries++;
						if (t && !t.syncing && t.lastAttemptAtMs > baseline) {
							if (t.lastError) {
								ui.addNotification(null,
									E('p', _('Сбой синхронизации NTP: ') + t.lastError), 'danger');
							} else {
								ui.addNotification(null,
									E('p', _('Время синхронизировано по NTP, источник: ') + t.server), 'success');
							}
							return;
						}
						if (tries >= 16) {
							ui.addNotification(null,
								E('p', _('Запрос на синхронизацию отправлен, результат ещё ожидается; обновите страницу чуть позже')), 'info');
							return;
						}
						return new Promise(function(resolve) {
							setTimeout(resolve, 500);
						}).then(poll);
					});
				}
				return poll();
			});
		};

		/* ---------------- 二、IPv6 接口 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Интерфейс IPv6'));
		s.description = _('По умолчанию используется режим dhcpv6: odhcp6c от netifd принимает RA/'
			+ 'DHCPv6 в пользовательском пространстве, не зависит от accept_ra ядра и может делегировать префикс /64 в LAN. '
			+ 'В режиме ra ядро получает параметры из RA оператора. В режиме static плагин задаёт адрес модема с маской /128. '
			+ 'В режиме off плагин не управляет IPv6. Изменения вступают в силу после переподключения или перезапуска службы.');
		s.anonymous = false;

		o = s.option(form.Flag, 'ipv6', _('Включить субинтерфейс IPv6'),
			_('После отключения субинтерфейс fm350v6 больше не создаётся, на сотовой стороне используется только IPv4'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.ListValue, 'v6_mode', _('Способ получения IPv6'),
			_('dhcpv6: odhcp6c от netifd (как в большинстве сторонних плагинов; рекомендуется) — '
				+ 'odhcp6c сам принимает RA в пользовательском пространстве и не зависит от accept_ra ядра '
				+ 'и может делегировать префикс /64 в LAN; '
				+ 'ra: ядро настраивается автоматически по RA оператора; '
				+ 'static: адрес модема статически записывается с маской /128 и добавляется маршрут по умолчанию без шлюза; '
				+ 'off — плагин не управляет IPv6'));
		o.value('dhcpv6', _('dhcpv6 (через odhcp6c, возможно делегирование префикса в LAN)'));
		o.value('ra', _('ra (ядро настраивается по RA оператора)'));
		o.value('static', _('static (адрес модема записывается статически)'));
		o.value('off', _('off (плагин не управляет IPv6)'));
		o.default = 'dhcpv6';
		o.rmempty = false;
		o.depends('ipv6', '1');

		o = s.option(form.Value, 'v6_poll_interval', _('Интервал опроса модема по IPv6 (с)'),
			_('С этой периодичностью демон читает актуальный IPv6 модема через AT+CGPADDR/AT+CGCONTRDP; при изменении IPv6 на стороне модема он статически применяется к интерфейсу IPv6. Значение 0 отключает отдельный опрос IPv6'));
		o.datatype = 'uinteger';
		o.validate = function(section_id, value) {
			var n = parseInt(value, 10);
			if (/^\d+$/.test(value) && (n === 0 || n >= 60))
				return true;
			return _('Введите 0 или целое число секунд не меньше 60');
		};
		o.default = '300';
		o.rmempty = false;
		o.depends('ipv6', '1');

		o = s.option(form.Value, 'v6_refresh_interval', _('Интервал обновления IPv6 (с)'),
			_('С этой периодичностью демон проверяет адреса IPv6 на интерфейсе и при необходимости заново применяет адрес модема; 0 отключает периодическое обновление. Даже при отключении, если проверка не найдёт действительного глобального IPv6, восстановление выполнится автоматически'));
		o.datatype = 'uinteger';
		o.validate = function(section_id, value) {
			var n = parseInt(value, 10);
			if (/^\d+$/.test(value) && (n === 0 || n >= 60))
				return true;
			return _('Введите 0 или целое число секунд не меньше 60');
		};
		o.default = '1800';
		o.rmempty = false;
		o.depends('ipv6', '1');

		/* ---------------- 三、AT 串口管理 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Управление AT-портом'));
		s.description = _('Пока служба fm350d работает, она держит AT-порт открытым. Другие программы, которые проверяют блокировку порта, не смогут использовать его одновременно. '
			+ 'Если другой процесс откроет порт в обход блокировки, его PID появится в строке состояния ниже. '
			+ 'Для каждого порта указаны драйвер ядра и сведения о занятости. Рекомендуем выбирать пути с отметкой ★. '
			+ 'Они остаются действительными при изменении нумерации ttyUSB. С udev используется путь /dev/serial/by-id/… с серийным номером USB. '
			+ 'Без udev путь определяется по расположению устройства в дереве USB в sysfs (например, usb-usb2-2-1:1.6). '
			+ 'Изменение порта вступает в силу сразу после сохранения.');

		/* 扫描失败或未发现候选端口时，给出显式诊断与操作指引，
		   而不是只留下一个空下拉框让用户无从下手 */
		if (portsError || portList.length === 0) {
			o = s.option(form.DummyValue, '_port_scan_warn', _('Состояние сканирования портов'));
			o.rawhtml = true;
			o.cfgvalue = function() {
				var msg = portsError
					? _('Ошибка сканирования бэкендом: ') + portsError
						+ _('. Убедитесь, что /usr/sbin/fm350d установлен и может быть запущен из rpcd '
							+ '(после переустановки выполните /etc/init.d/rpcd reload), '
							+ 'либо воспользуйтесь пунктом «Ввести другой путь вручную…» ниже.')
					: _('Не найдено ни одного порта-кандидата (/dev/ttyUSB*, /dev/ttyACM*). '
						+ 'Убедитесь, что модем корректно определился в системе (проверьте командой ls /dev/ttyUSB* в терминале), '
						+ 'либо воспользуйтесь пунктом «Ввести другой путь вручную…» ниже.');
				return E('div', { 'class': 'fm350-hold-badge is-warn' }, msg);
			};
		}

		var latestPortList = portList.slice();

		function portValue(p) {
			return p.by_id || p.stable || p.path;
		}
		function findPortForValue(list, value) {
			if (!value) return null;
			for (var i = 0; i < list.length; i++) {
				var p = list[i];
				if (p.path === value || p.by_id === value || p.stable === value || portValue(p) === value)
					return p;
			}
			return null;
		}
		function portIfaceTag(p) {
			var m = /:(\d+\.\d+)$/.exec(p.stable || '');
			if (m) return _('Интерфейс ') + m[1];
			if (p.interface && p.interface !== 'USB COM Port') return p.interface;
			return '';
		}
		function portStatusText(p, isCur) {
			if (isCur) return p.at_ok === true ? _('Используется · отвечает на AT') : _('Используется');
			if (p.at_ok === true) return _('Отвечает на AT');
			if (p.at_ok === false) return _('Не отвечает на AT');
			if (p.busy === true) return _('Занят');
			if (p.busy === false) return _('Свободен');
			return _('Не проверен');
		}
		function portLabel(p, selected) {
			var isCur = p.current || (selected && (
				selected === p.path || selected === p.by_id ||
				selected === p.stable || selected === portValue(p)));
			var parts = [ (isCur ? '★ ' : '') + (p.name || p.path.replace(/^\/dev\//, '')) ];
			var iface = portIfaceTag(p);
			if (iface) parts.push(iface);
			parts.push(portStatusText(p, isCur));
			if (!p.likely_fm350) parts.push(_('не FM350'));
			return parts.join(' · ');
		}
		function buildPortItems(list, selected) {
			var items = [];
			var seen = {};
			var ordered = list.slice().sort(function(a, b) {
				var ac = (a.current || portValue(a) === selected || a.path === selected) ? 1 : 0;
				var bc = (b.current || portValue(b) === selected || b.path === selected) ? 1 : 0;
				if (ac !== bc) return bc - ac;
				var at = a.at_ok === true ? 1 : 0, bt = b.at_ok === true ? 1 : 0;
				if (at !== bt) return bt - at;
				return (a.name || '').localeCompare(b.name || '');
			});
			ordered.forEach(function(p) {
				var v = portValue(p);
				if (seen[v]) return;
				seen[v] = true;
				items.push([ v, portLabel(p, selected) ]);
			});
			if (selected && selected !== '__custom__' && !seen[selected])
				items.unshift([ selected, selected + _(' (настроен)') ]);
			items.push([ '__custom__', _('Ввести другой путь вручную…') ]);
			return items;
		}
		function currentPortValue() {
			var saved = uci.get('fm350', 'main', 'at_port') || pdata.current || '/dev/ttyUSB1';
			var match = findPortForValue(latestPortList, saved);
			return match ? portValue(match) : saved;
		}

		var curPortValue = currentPortValue();
		var curPort = curPortValue;

		var atPortOption = o = s.option(form.ListValue, 'at_port', _('Выбор AT-порта'),
			_('Порты-кандидаты приходят из сканирования бэкендом; для каждого показаны номер интерфейса и состояние ответа на AT, '
				+ 'порты с нормальным ответом AT идут первыми. Нажмите «Пересканировать», чтобы обновить результаты'));
		o.default = '/dev/ttyUSB1';
		o.rmempty = false;
		o.forcewrite = true;
		o.cfgvalue = function(section_id) {
			return currentPortValue();
		};

		buildPortItems(latestPortList, curPortValue).forEach(function(it) {
			o.value(it[0], it[1]);
		});

		o.write = function(section_id, formvalue) {
			if (formvalue === '__custom__')
				formvalue = (this.section.getOption('_at_port_manual').formvalue(section_id) || '').trim();

			if (!formvalue)
				return;

			var matched = findPortForValue(latestPortList, formvalue);
			if (matched)
				formvalue = portValue(matched);

			uci.set('fm350', section_id, 'at_port', formvalue);
		};

		function refreshPortSelect(list) {
			if (!Array.isArray(list) || list.length === 0)
				return;
			latestPortList = list.slice();
			/* widget.node 是 CBI 外层容器，真正的 <select> 是带 widget.* id 的节点 */
			var el = document.getElementById('widget.cbid.fm350.main.at_port');
			if (!el) {
				var widget = atPortOption.getUIElement(s.section);
				var node = widget && widget.node;
				el = node ? (node.tagName === 'SELECT' ? node : node.querySelector('select')) : null;
			}
			if (!el)
				return;
			var selected = el.value;
			var items = buildPortItems(latestPortList, selected);
			el.innerHTML = '';
			items.forEach(function(it) {
				var optEl = document.createElement('option');
				optEl.value = it[0];
				optEl.textContent = it[1];
				el.appendChild(optEl);
			});
			var valid = false;
			for (var i = 0; i < items.length; i++) {
				if (items[i][0] === selected) { valid = true; break; }
			}
			if (!valid && items.length)
				selected = items[0][0];
			el.value = selected;
			if (typeof el.dispatchEvent === 'function')
				el.dispatchEvent(new Event('change', { bubbles: true }));
		}

		/* 页面先用 probe=0 秒开，随后后台静默发 AT 识别真正的 AT 口，
		 * 结果回来后就地刷新下拉选项（不阻塞首屏、不改已选端口）。 */
		function autoProbePorts() {
			api.ports('1').then(function(res) {
				if (res && res.ok && res.value && Array.isArray(res.value.ports) && res.value.ports.length)
					refreshPortSelect(res.value.ports);
			}).catch(function() {});
		}

		var hasAnyStable = latestPortList.some(function(p) {
			return !!(p.by_id || p.stable);
		});

		/* 稳定路径不可用时的显式说明：不要让用户面对一个「推荐选 ★」
		   却永远看不到 ★ 的下拉框。给出后端实际能力与替代方案。 */
		if (!hasAnyStable && latestPortList.length > 0) {
			var stableHint = s.option(form.DummyValue, '_stable_hint', _('Доступность стабильного пути'));
			stableHint.rawhtml = true;
			stableHint.cfgvalue = function() {
				return E('div', { 'class': 'fm350-hold-badge' },
					_('На этом устройстве стабильные пути недоступны: бэкенд не нашёл созданный udev '
						+ '/dev/serial/by-id и не смог вывести идентификатор топологии USB из sysfs. '
						+ 'В этом случае выбирайте порт с пометкой «вероятно FM350»; если после повторного обнаружения USB-устройства '
						+ 'нумерация ttyUSB сдвинется и связь пропадёт, просто сохраните порт заново.'));
			};
		}

		o = s.option(form.Value, '_at_port_manual', _('Свой AT-порт'),
			_('Действует только при выборе выше пункта «Ввести другой путь вручную…». Укажите абсолютный путь, например /dev/ttyUSB2'));
		o.cfgvalue = function() { return ''; };
		o.write = function() {};
		o.depends('at_port', '__custom__');

		o = s.option(form.Button, '_port_probe', _('Проверка занятости порта'));
		o.inputtitle = _('Пересканировать');
		o.inputstyle = 'apply';
		o.description = _('Принудительно запускает сканирование бэкендом портов-кандидатов AT и их занятости. Сохранённая конфигурация не изменяется');
		o.onclick = function() {
			return api.ports('1').then(function(res) {
				if (!res || !res.ok) {
					ui.addNotification(null,
						E('p', _('Ошибка проверки: ') + ((res && res.error) || _('неизвестная ошибка'))), 'danger');
					return;
				}

				var plist = res.ports || [];
				var atPorts = plist.filter(function(p) { return p.current || p.at_ok === true; });
				refreshPortSelect(plist);

				var list = plist.map(function(p) {
					return portLabel(p, null);
				});

				ui.addNotification(null, E('div', {}, [
					E('p', {}, _('Проверка завершена: ') + (atPorts.length
						? _('Найдено AT-портов: ') + atPorts.length + _(', список обновлён')
						: _('Не найдено портов, отвечающих на AT'))),
					E('p', { 'style': 'font-size:0.85em;opacity:0.85;' },
						list.length ? list.join('; ') : _('Порты-кандидаты не найдены'))
				]), atPorts.length ? 'info' : 'warning');
			});
		};

		o = s.option(form.DummyValue, '_at_hold', _('Текущее состояние AT-порта'));
		o.description = _('Как долго fm350d удерживает порт, сколько раз открывал и освобождал его и какие ещё процессы используют порт.');
		o.rawhtml = true;
		o.cfgvalue = function() {
			var hold = atStats.open === true
				? (_('Порт открыт уже ') + (atStats.held_secs || 0) + _(' с'))
				: _('Ещё не открыт (активируется при первом запросе связи)');

			var others = atStats.other_pids || [];
			var isWarn = others.length > 0;
			var excl = atStats.open !== true ? ''
				: (others.length
					? _(' | Других процессов на порту — ') + others.length + _(' (PID ') + others.join(', ') + _('). Монопольный доступ нарушен!')
					: _(' | Другие процессы не используют порт'));

			var statsText = _(' | Всего открытий: ') + (atStats.opens || 0) + _(', освобождений: ') + (atStats.releases || 0);
			return E('div', { 'class': 'fm350-hold-badge' + (isWarn ? ' is-warn' : '') }, hold + excl + statsText);
		};

		o = s.option(form.ListValue, 'baudrate', _('Скорость порта (бауд)'));
		[9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].forEach(function(b) {
			o.value(String(b), String(b));
		});
		o.default = '115200';

		o = s.option(form.Value, 'at_timeout', _('Тайм-аут команды (с)'));
		o.datatype = 'and(uinteger,min(1))';
		o.default = '10';

		/* ---------------- 四、模组控制指令 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Управление модемом'));
		s.description = _('Часто используемые команды управления. Переключатель «Мобильная сеть» действует сразу после нажатия; после смены режима USB модем заново определяется в системе, это занимает около 20–30 секунд.');

		o = s.option(form.DummyValue, '_radio', _('Мобильная сеть'));
		o.rawhtml = true;
		o.description = _('Включено = режим онлайн (CFUN=1), выключено = режим полёта (CFUN=0). Переключатель действует сразу, сохранение не требуется');
		o.cfgvalue = function() {
			var sw = createRadioSwitch(cfunNow);
			/* 页面渲染完成后异步读取 CFUN 状态（不阻塞 render，不参与 load 的
			   Promise.all）——模组缺席时这里只会安静失败，开关保持「状态未知」 */
			api.at('AT+CFUN?').then(function(res) {
				sw.updateState(cfunLevel((res && res.ok && res.value) || null));
			});
			return sw;
		};

		o = s.option(form.ListValue, '_sim', _('Слот SIM'));
		o.description = _('Выберите физический слот или встроенную eSIM и нажмите кнопку справа, чтобы отправить команду');
		o.value('0', _('Слот 0 (физическая SIM)'));
		o.value('1', _('Слот 1 (встроенная eSIM)'));
		o.cfgvalue = function() { return null; };
		o.write = function() {};

		o = s.option(form.Button, '_btn_sim', _('Переключить слот SIM'));
		o.inputtitle = _('Переключить слот');
		o.inputstyle = 'apply';
		o.onclick = function() {
			var slot = this.section.getOption('_sim').formvalue(this.section.section) || '0';
			return api.sim(slot).then(function(res) {
				notify(res, _('Команда переключения слота SIM отправлена'));
			});
		};

		var usbNow = ('' + (info.usb_mode || '')).trim();

		o = s.option(form.ListValue, '_usb', _('Режим USB'));
		o.description = _('Конфигурация комбинации USB-портов модема. Режим 40 — стандартная комбинация (интернет + управление AT + навигация GNSS); '
			+ 'режим 41 дополнительно открывает каналы журналов и метаданных модема и подходит для глубокой диагностики. После записи модем заново определяется в системе.');
		o.value('40', _('Стандартный (рекомендуется) · интернет + управление + навигация'));
		o.value('41', _('Диагностический · стандартный + низкоуровневые журналы модема / метаданные'));
		if (usbNow !== '' && usbNow !== '40' && usbNow !== '41')
			o.value(usbNow, _('Текущая настройка ') + usbNow + _(' (своя комбинация)'));
		o.cfgvalue = function() { return usbNow !== '' ? usbNow : '40'; };
		o.write = function() {};

		o = s.option(form.Button, '_btn_usb', _('Применить режим USB'));
		o.inputtitle = _('Переключить режим');
		o.inputstyle = 'apply';
		o.onclick = function() {
			var mode = this.section.getOption('_usb').formvalue(this.section.section) || '';

			if (!mode)
				return ui.addNotification(null, E('p', _('Сначала выберите целевой режим USB')), 'warning');
			if (mode === usbNow)
				return ui.addNotification(null, E('p', _('Этот режим уже активен, повторная отправка не требуется')), 'info');

			return api.usbmode(mode).then(function(res) {
				notify(res, _('Режим USB переключён, модем заново определяется в системе; связь восстановится примерно через 20–30 секунд'));
			});
		};

		o = s.option(form.Button, '_reboot', _('Холодная перезагрузка модема'));
		o.inputtitle = _('Перезагрузить модем');
		o.inputstyle = 'reset';
		o.description = _('Отправляется команда AT+CFUN=1,1; модем программно перезагружается на низком уровне и заново регистрируется в сети. Связь прервётся примерно на 30 секунд.');
		o.onclick = function() {
			return api.reboot().then(function(res) { notify(res, _('Команда перезагрузки отправлена')); });
		};

		/* ---------------- 五、IMEI / 设备识别码维护 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('IMEI / идентификаторы устройства'));
		s.description = _('Предупреждение безопасности: запись IMEI — рискованная низкоуровневая операция; неправильное изменение может привести к сбою аутентификации у базовой станции или отказу в регистрации в сети. '
			+ 'Допускается только для ремонта устройства и восстановления легального заводского IMEI. По умолчанию доступ заблокирован.');

		o = s.option(form.Flag, 'imei_write', _('Разрешить запись IMEI'),
			_('По умолчанию заблокировано. После включения и сохранения всё равно потребуется повторное подтверждение ниже, чтобы отправить запись'));
		o.default = '0';

		o = s.option(form.DummyValue, '_imei_now', _('Текущий IMEI'));
		o.cfgvalue = function() { return imei.imei || _('Ошибка чтения'); };

		o = s.option(form.DummyValue, '_imei_backup', _('Автоматическая резервная копия'));
		o.cfgvalue = function() { return imei.backup || _('Файла резервной копии нет'); };

		o = s.option(form.Value, '_imei_new', _('Новый IMEI'),
			_('Введите 15 цифр. Интерфейс автоматически проверит контрольную цифру по алгоритму Луна'));
		o.cfgvalue = function() { return ''; };
		o.write = function() {};

		o = s.option(form.Flag, '_imei_confirm', _('Я понимаю риск и подтверждаю'),
			_('Отмечая этот пункт, вы подтверждаете, что заводской IMEI надёжно сохранён в резервной копии, и принимаете на себя риск операции'));
		o.cfgvalue = function() { return '0'; };
		o.write = function() {};

		o = s.option(form.Button, '_btn_imei', _('Записать'));
		o.inputtitle = _('Записать новый IMEI');
		o.inputstyle = 'reset';
		o.onclick = function() {
			var sec = this.section.section;
			var value = (this.section.getOption('_imei_new').formvalue(sec) || '').trim();
			var confirmed = this.section.getOption('_imei_confirm').formvalue(sec);

			if (!/^[0-9]{15}$/.test(value))
				return ui.addNotification(null, E('p', _('IMEI должен состоять из 15 цифр подряд')), 'warning');
			if (!writeEnabled)
				return ui.addNotification(null,
					E('p', _('Сначала отметьте выше «Разрешить запись IMEI» и нажмите «Сохранить» внизу страницы')), 'warning');
			if (!confirmed)
				return ui.addNotification(null,
					E('p', _('Сначала отметьте флажок повторного подтверждения «Я понимаю риск и подтверждаю»')), 'warning');

			if (!imeiLuhnOk(value))
				ui.addNotification(null,
					E('p', _('Предупреждение: введённый IMEI не проходит проверку контрольной цифры по алгоритму Луна; ядро сети оператора может отказать в регистрации — обязательно проверьте!')),
					'warning');

			return api.imeiWrite(value, '1').then(function(res) {
				notify(res, _('Команда записи IMEI отправлена'));
				if (!res || !res.ok)
					return;

				var warn = res.value && res.value.warning;
				if (warn)
					ui.addNotification(null, E('p', _(warn)), 'warning');

				setTimeout(function() { window.location.reload(); }, warn ? 3200 : 1500);
			});
		};

		o = s.option(form.Button, '_btn_imei_backup', _('Резервная копия заводского IMEI'));
		o.inputtitle = _('Создать копию текущего IMEI');
		o.inputstyle = 'apply';
		o.onclick = function() {
			return api.imeiBackup().then(function(res) {
				notify(res, _('Заводской IMEI сохранён в резервную копию'));
				if (res && res.ok)
					setTimeout(function() { window.location.reload(); }, 800);
			});
		};

		/* ---------------- 六、模组硬件诊断信息 ---------------- */
		s = m.section(form.NamedSection, 'main', 'fm350', _('Диагностическая информация модема'));
		s.description = _('Версии низкоуровневой прошивки модема и действующие параметры; только для чтения');

		o = s.option(form.DummyValue, '_imei', _('Идентификатор IMEI'));
		o.cfgvalue = function() { return info.imei || '-'; };

		o = s.option(form.DummyValue, '_fw', _('Прошивка модема'));
		o.cfgvalue = function() { return info.firmware || '-'; };

		o = s.option(form.DummyValue, '_usbnow', _('Текущий режим USB'));
		o.cfgvalue = function() { return info.usb_mode || '-'; };

		/* 渲染整体容器并前置插入 Hero 看板与动效增强 */
		return m.render().then(function(mapNode) {
			var sections = mapNode.querySelectorAll('.cbi-section');

			// 按标题文本定位 section，不使用硬编码索引：新增或调整 section 会让
			// 后续索引整体后移，曾导致「IPv6 接口」误用 IMEI 的高危卡片样式
			// （红色顶边 + 盾牌图标），而真正的 IMEI 卡片反而丢了危险提示。
			var sectionStyles = [
				[ 'Настройки демона', 'cogs', null ],
				[ 'Сотовый интерфейс и шлюз', 'serial', null ],
				[ 'Принудительные DNS', 'radioMode', null ],
				[ 'Синхронизация времени (NTP)', 'clock', null ],
				[ 'Интерфейс IPv6', 'radioMode', null ],
				[ 'Управление AT-портом', 'serial', null ],
				[ 'Управление модемом', 'usbMode', null ],
				[ 'IMEI / идентификаторы устройства', 'shieldDanger', 'fm350-danger-card' ],
				[ 'Диагностическая информация модема', 'diagnostic', null ]
			];

			sectionStyles.forEach(function(spec) {
				var title = spec[0], iconName = spec[1], extraClass = spec[2];
				for (var i = 0; i < sections.length; i++) {
					var leg = sections[i].querySelector('.cbi-section-legend, h3');
					if (!leg || leg.textContent.indexOf(title) < 0)
						continue;
					if (extraClass)
						sections[i].classList.add(extraClass);
					if (SVG_ICONS[iconName])
						leg.insertBefore(E('span', { 'class': 'fm350-legend-icon' }, [ SVG_ICONS[iconName]() ]), leg.firstChild);
					break;
				}
			});

			// 冷复位危险操作卡片：重组为「图标 + 标题/说明 + 右侧按钮」，保持按钮事件引用
			var rebootAnchor = mapNode.querySelector('[id$="-_reboot"]');
			if (rebootAnchor) {
				var rebootRow = rebootAnchor.closest('.cbi-value');
				if (rebootRow) {
					rebootRow.classList.add('fm350-danger-row');
					var rebootBtn = rebootRow.querySelector('button');
					var rebootTitleEl = rebootRow.querySelector('.cbi-value-title');
					var rebootDescEl = rebootRow.querySelector('.cbi-value-description');
					var rebootTitleText = rebootTitleEl ? rebootTitleEl.textContent.trim() : _('Холодная перезагрузка модема');
					var rebootDescText = rebootDescEl ? rebootDescEl.textContent.trim() : '';
					var keepInputs = rebootRow.querySelectorAll('input, select, textarea');
					var dangerMeta = E('div', { 'class': 'fm350-danger-meta' }, [
						E('div', { 'class': 'fm350-danger-title' }, rebootTitleText),
						rebootDescText ? E('div', { 'class': 'fm350-danger-desc' }, rebootDescText) : ''
					]);
					while (rebootRow.firstChild)
						rebootRow.removeChild(rebootRow.firstChild);
					rebootRow.appendChild(E('span', { 'class': 'fm350-danger-icon' }, [ SVG_ICONS.reboot() ]));
					rebootRow.appendChild(dangerMeta);
					if (rebootBtn) {
						rebootBtn.classList.add('fm350-danger-btn');
						rebootRow.appendChild(E('div', { 'class': 'fm350-danger-action' }, [ rebootBtn ]));
					}
					for (var ri = 0; ri < keepInputs.length; ri++)
						rebootRow.appendChild(keepInputs[ri]);
				}
			}

			// 为各个操作按钮注入动态 SVG 图标
			var btnProbe = mapNode.querySelector('[id$="-_port_probe"] button, [id$="-_port_probe"] input[type="button"]');
			if (btnProbe && btnProbe.tagName === 'BUTTON') {
				btnProbe.insertBefore(SVG_ICONS.probe(), btnProbe.firstChild);
			}

			var btnSim = mapNode.querySelector('[id$="-_btn_sim"] button');
			if (btnSim) {
				btnSim.insertBefore(SVG_ICONS.simSwitch(), btnSim.firstChild);
			}

			var btnUsb = mapNode.querySelector('[id$="-_btn_usb"] button');
			if (btnUsb) {
				btnUsb.insertBefore(SVG_ICONS.usbMode(), btnUsb.firstChild);
			}

			var btnReboot = mapNode.querySelector('[id$="-_reboot"] button');
			if (btnReboot) {
				btnReboot.insertBefore(SVG_ICONS.reboot(), btnReboot.firstChild);
			}

			var btnImeiWrite = mapNode.querySelector('[id$="-_btn_imei"] button');
			if (btnImeiWrite) {
				btnImeiWrite.insertBefore(SVG_ICONS.writeKey(), btnImeiWrite.firstChild);
			}

			var btnImeiBackup = mapNode.querySelector('[id$="-_btn_imei_backup"] button');
			if (btnImeiBackup) {
				btnImeiBackup.insertBefore(SVG_ICONS.backup(), btnImeiBackup.firstChild);
			}

			var btnNtpSync = mapNode.querySelector('[id$="-_btn_ntp_sync"] button');
			if (btnNtpSync) {
				btnNtpSync.insertBefore(SVG_ICONS.clock(), btnNtpSync.firstChild);
			}

			/* 首屏渲染完成后后台识别 AT 端口（不阻塞 load） */
			window.setTimeout(autoProbePorts, 600);

			var isDaemonActive = uci.get('fm350', 'main', 'enabled') !== '0';

			var heroBanner = E('div', { 'class': 'fm350-serv-hero' }, [
				E('div', { 'class': 'fm350-hero-left' }, [
					E('div', { 'class': 'fm350-hero-avatar' }, [ SVG_ICONS.cogs() ]),
					E('div', { 'class': 'fm350-hero-meta' }, [
						E('h3', {}, [
							_('Демон FM350D'),
							isDaemonActive
								? E('span', { 'class': 'fm350-status-pill' }, [
									E('span', { 'class': 'fm350-dot-pulse' }),
									_('Работает нормально')
								  ])
								: E('span', { 'class': 'fm350-status-pill is-offline' }, [
									E('span', { 'class': 'fm350-dot-pulse' }),
									_('Отключён')
								  ])
						]),
						E('p', {}, [
							E('span', {}, _('Интервал проверки: ') + (uci.get('fm350', 'main', 'poll_interval') || '30') + _(' с')),
							E('span', { 'style': 'opacity:0.5;' }, '•'),
							E('span', {}, _('Опрос IPv6: ') + (uci.get('fm350', 'main', 'v6_poll_interval') || '300') + _(' с')),
							E('span', { 'style': 'opacity:0.5;' }, '•'),
							E('span', {}, _('Обновление IPv6: ') + (uci.get('fm350', 'main', 'v6_refresh_interval') || '1800') + _(' с')),
							E('span', { 'style': 'opacity:0.5;' }, '•'),
							E('span', {}, _('Порт API: ') + (uci.get('fm350', 'main', 'api_port') || '8766'))
						])
					])
				]),
				E('div', { 'class': 'fm350-hero-chips' }, [
					E('div', { 'class': 'fm350-chip-badge' }, [
						_('AT-порт'),
						E('code', {}, curPort)
					]),
					E('div', { 'class': 'fm350-chip-badge' }, [
						_('Монопольный доступ'),
						isExclOk
							? E('span', { 'style': 'color:#10b981;font-weight:700;' }, _('Активен'))
							: E('span', { 'style': 'color:#f59e0b;font-weight:700;' }, _('Требует внимания'))
					]),
					E('div', { 'class': 'fm350-chip-badge' }, [
						_('Прошивка модема'),
						E('code', {}, info.firmware || '-')
					])
				])
			]);

			return E('div', { 'class': 'fm350-service-page' }, [
				heroBanner,
				mapNode
			]);
		});
	}
});
