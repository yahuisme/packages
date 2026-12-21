'use strict';
'require view';
'require rpc';
'require poll';

var getStatus = rpc.declare({ object: 'luci.airoha_npu', method: 'getStatus', expect: { '': {} }, reject: true, nobatch: true });
var getInfo = rpc.declare({ object: 'luci.airoha_npu', method: 'getInfo', expect: { '': {} }, reject: true });
var getFlow = rpc.declare({ object: 'luci.airoha_npu', method: 'getFlowOffload', expect: { '': {} }, reject: true });
var getPpe = rpc.declare({ object: 'luci.airoha_npu', method: 'getPpeStatus', expect: { '': {} }, reject: true, nobatch: true });

var themeCSS = '\
.npu-dashboard{--npu-chart-accent:var(--success,light-dark(#15803d,#16a34a))}\
.npu-dashboard .npu-summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,150px),1fr));gap:8px;margin:16px 0}\
.npu-dashboard .npu-summary-card,.npu-dashboard .npu-panel{background:var(--cbi-section-bg,transparent);border:1px solid var(--cbi-border-color,var(--hairline,#ddd));border-radius:6px;box-sizing:border-box}\
.npu-dashboard .npu-summary-card{min-width:0;min-height:96px;padding:8px 16px;display:flex;flex-direction:column;justify-content:center;gap:4px;line-height:1.5;overflow-wrap:anywhere}.npu-dashboard .npu-card-title,.npu-dashboard .npu-detail-group-title{color:var(--cbi-muted-color,var(--text-muted,inherit))}.npu-dashboard .npu-card-value{display:block;font-size:1.125em;font-weight:600;font-variant-numeric:tabular-nums}.npu-dashboard .npu-card-sub{color:var(--cbi-muted-color,var(--text-muted,inherit))}\
.npu-dashboard .npu-frequency-chart{margin:16px 0;min-width:0}.npu-dashboard .npu-chart-header{display:flex;justify-content:space-between;gap:8px;}.npu-dashboard .npu-frequency-chart svg{display:block;width:100%;height:200px;color:inherit}.npu-dashboard .npu-chart-caption{text-align:center}.npu-dashboard .npu-chart-grid{stroke:currentColor;stroke-width:1;opacity:.12}.npu-dashboard .npu-chart-line{fill:none;stroke:var(--npu-chart-accent);stroke-width:1.5;stroke-linejoin:round;stroke-linecap:round}.npu-dashboard .npu-chart-point{fill:var(--npu-chart-accent)}.npu-dashboard .npu-chart-area{fill:var(--npu-chart-accent);fill-opacity:.10;stroke:none}\
.npu-dashboard .npu-panel{padding:16px;margin:16px 0}.npu-dashboard .npu-panel-title{padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--cbi-border-color,var(--hairline,#ddd))}.npu-dashboard .npu-detail-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:0 24px}.npu-dashboard .npu-detail-group-title{margin:8px 0}.npu-dashboard .npu-detail-row{display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid var(--cbi-border-color,var(--hairline,rgba(128,128,128,.12)))}.npu-dashboard .npu-detail-label{color:var(--cbi-muted-color,var(--text-muted,inherit))}.npu-dashboard .npu-detail-group{min-width:0}.npu-dashboard .npu-detail-value{min-width:0;text-align:right;overflow-wrap:anywhere}\
@media(max-width:760px){.npu-dashboard .npu-summary-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.npu-dashboard .npu-detail-grid{grid-template-columns:1fr}}@media(max-width:480px){.npu-dashboard .npu-summary-grid{grid-template-columns:1fr}.npu-dashboard .npu-panel{padding:8px}}\
';


function text(value) { return value == null || value === '' ? _('Unknown') : String(value); }
function nodeText(value) { return [text(value)]; }
function frequency(value) { return typeof value === 'number' && isFinite(value) && value > 0 ? (value / 1000) + ' MHz' : _('Unknown'); }
function governor(value) {
	var labels = {
		performance: _('Performance'),
		powersave: _('Power saving'),
		schedutil: _('Scheduler utilization'),
		ondemand: _('On demand'),
		conservative: _('Conservative'),
		userspace: _('Userspace')
	};
	return labels[value] || text(value);
}

function setText(node, value) { if (node.textContent !== value) node.textContent = value; }

function detailRow(label, valueNode) {
	return E('div', { 'class': 'npu-detail-row' }, [
		E('span', { 'class': 'npu-detail-label' }, label),
		valueNode
	]);
}

return view.extend({
	load: function() {
		// Timestamp each reply, not the completion of the slowest request.
		var times = {};
		function timed(request, key) {
			return request.then(function(value) {
				times[key] = performance.now();
				return value;
			}, function() { return null; });
		}
		return Promise.all([getInfo().catch(function() { return null; }),
			timed(getStatus(), 'cpu'), timed(getFlow(), 'flow'), times]);
	},

	render: function(data) {
		var self = this;
		var info = data[0] || {};
		var status = data[1] || {};
		var flow = data[2] || {};
		self.cleanup();

		var cards = {
			freq: { val: E('span', { 'class': 'npu-card-value' }, '—'), sub: E('span', { 'class': 'npu-card-sub' }, '—') },
			gov:  { val: E('span', { 'class': 'npu-card-value' }, '—'), sub: E('span', { 'class': 'npu-card-sub' }, '—') },
			npu:  { val: E('span', { 'class': 'npu-card-value' }, '—'), sub: E('span', { 'class': 'npu-card-sub' }, '—') },
			flow: { val: E('span', { 'class': 'npu-card-value' }, '—'), sub: E('span', { 'class': 'npu-card-sub' }, '—') }
		};

		function summaryCard(id, title, card) {
			return E('div', { id: 'npu-summary-' + id, 'class': 'npu-summary-card' }, [
				E('div', { 'class': 'npu-card-title' }, title),
				card.val,
				card.sub
			]);
		}

		// Relative chart time and poll deadlines must survive wall-clock corrections.
		var times = data[3] || {}, now = performance.now();
		var lastRequest = data[1] ? times.cpu ?? now : -Infinity;
		var lastFlowRequest = data[2] ? times.flow ?? now : -Infinity;
		var samples = [], lastPpeRequest = -Infinity, ceiling = 1000;
		var chartValue = E('span', { id: 'npu-chart-value' }, '—');
		function svgNode(tag, attrs, text) {
			var node = document.createElementNS('http://www.w3.org/2000/svg', tag);
			Object.keys(attrs || {}).forEach(function(key) { node.setAttribute(key, attrs[key]); });
			if (text != null) node.textContent = text;
			return node;
		}
		// Build the grid at the mounted width, not at a detached fallback size.
		var chart = svgNode('svg', { role: 'img', 'aria-label': _('CPU Frequency Changes'), preserveAspectRatio: 'none' });
		var areaNode = svgNode('path', { 'class': 'npu-chart-area' });
		var lineNode = svgNode('path', { 'class': 'npu-chart-line', 'vector-effect': 'non-scaling-stroke' });
		var unitNode = svgNode('text', { x: 48, y: 14, fill: 'currentColor', 'font-size': 12 }, 'MHz');
		chart.appendChild(areaNode);
		chart.appendChild(unitNode);
		chart.appendChild(lineNode);
		function setAttribute(node, name, value) {
			value = String(value);
			if (node.getAttribute(name) !== value) node.setAttribute(name, value);
		}
		var ticks = [], axisKey;
		function drawChart() {
			if (document.visibilityState === 'hidden') return;
			var now = performance.now();
			var cutoff = now - 120000, peak = Math.max(ceiling, 100);
			// Samples arrive in monotonic order. Only the expired prefix can leave.
			while (samples.length && samples[0].time < cutoff) {
				var expired = samples.shift();
				if (expired.node) chart.removeChild(expired.node);
			}
			for (var p of samples)
				if (p.value > peak) peak = p.value;
			var width = chart.clientWidth || 600, left = 48, right = width - 16;
			var top = 24, bottom = 168;
			var step = Math.ceil(peak / 6 / 100) * 100, max = Math.ceil(peak / step) * step;
			setAttribute(chart, 'viewBox', '0 0 ' + width + ' 200');
			var key = width + ':' + max + ':' + step;
			if (key !== axisKey) {
				var tickIndex = 0;
				function tick(lineAttrs, textAttrs, label) {
					var pair = ticks[tickIndex++];
					if (!pair) {
						pair = [svgNode('line', { 'class': 'npu-chart-grid' }), svgNode('text', { fill: 'currentColor', 'font-size': 12 })];
						ticks.push(pair);
						var anchor = samples.find(function(p) { return p.node; });
						chart.insertBefore(pair[0], anchor ? anchor.node : lineNode);
						chart.insertBefore(pair[1], anchor ? anchor.node : lineNode);
					}
					Object.keys(lineAttrs).forEach(function(k) { setAttribute(pair[0], k, lineAttrs[k]); });
					Object.keys(textAttrs).forEach(function(k) { setAttribute(pair[1], k, textAttrs[k]); });
					setText(pair[1], String(label));
				}
				for (var value = 0; value <= max; value += step) {
					var y = bottom - value / max * (bottom - top);
					tick({ x1: left, x2: right, y1: y, y2: y }, { x: left - 8, y: y + 4, 'text-anchor': 'end' }, value);
				}
				var timeStep = width < 480 ? 30 : width < 800 ? 20 : 15;
				for (var seconds = -120; seconds <= 0; seconds += timeStep) {
					var x = left + (seconds + 120) / 120 * (right - left);
					tick({ x1: x, x2: x, y1: top, y2: bottom }, { x: x, y: 190, 'text-anchor': 'middle' }, seconds + ' s');
				}
				while (ticks.length > tickIndex) ticks.pop().forEach(function(n) { chart.removeChild(n); });
				axisKey = key;
			}
			var path = '', area = '', areaStart = null, areaEnd = null, previous = null;
			function closeArea() {
				if (areaStart != null) area += ' L ' + areaEnd + ' ' + bottom + ' L ' + areaStart + ' ' + bottom + ' Z ';
				areaStart = null;
			}
			samples.forEach(function(p, i) {
				if (p.value == null) { closeArea(); previous = null; return; }
				var x = left + (p.time - cutoff) / 120000 * (right - left);
				var y = bottom - p.value / max * (bottom - top);
				var connected = previous && p.time - previous.time < 4500;
				var next = samples[i + 1];
				// Hold the previous observed value only between healthy readings.
				// The display hold below never appends synthetic samples.
				var segment = connected ? ' H ' + x + ' V ' + y : ' M ' + x + ' ' + y;
				if (!connected) { closeArea(); areaStart = x; }
				path += segment; area += segment; areaEnd = x;
				var isolated = !connected && !(next && next.value != null && next.time - p.time < 4500);
				if (!p.node) {
					p.node = svgNode('circle', { 'class': 'npu-chart-point', 'data-time': p.time, 'data-mhz': p.value });
					chart.insertBefore(p.node, lineNode);
				}
				setAttribute(p.node, 'cx', x);
				setAttribute(p.node, 'cy', y);
				setAttribute(p.node, 'r', isolated ? 2 : 1);
				previous = p;
			});
			if (previous && now - previous.time <= 3000) { path += ' H ' + right; area += ' H ' + right; areaEnd = right; }
			closeArea();
			setAttribute(areaNode, 'd', area);
			setAttribute(lineNode, 'd', path);
		}
		function sample(s, time = performance.now()) {
			var value = s && s.cpu_cur_freq;
			value = typeof value === 'number' && isFinite(value) && value > 0 ? value / 1000 : null;
			if (s && typeof s.cpu_max_freq === 'number' && isFinite(s.cpu_max_freq) && s.cpu_max_freq > 0)
				ceiling = s.cpu_max_freq / 1000;
			samples.push({ time: time, value: value });
			setText(chartValue, value == null ? _('Unknown') : value + ' MHz');
			if (chart.isConnected) drawChart();
		}

		var detailNodes = {
			soc: E('span', { id: 'npu-soc', 'class': 'npu-detail-value' }, nodeText(info.soc_compat)),
			online: E('span', { id: 'npu-online', 'class': 'npu-detail-value' }, nodeText(status.cpu_count)),
			current: E('span', { id: 'npu-current', 'class': 'npu-detail-value' }, frequency(status.cpu_cur_freq)),
			maximum: E('span', { id: 'npu-maximum', 'class': 'npu-detail-value' }, frequency(status.cpu_max_freq)),
			governor: E('span', { id: 'npu-governor', 'class': 'npu-detail-value' }, governor(status.cpu_governor)),
			driver: E('span', { id: 'npu-driver', 'class': 'npu-detail-value' }, '—'),
			clock: E('span', { id: 'npu-clock', 'class': 'npu-detail-value' }, '—'),
			version: E('span', { id: 'npu-version', 'class': 'npu-detail-value' }, nodeText(info.firmware_file_version)),
			firmware: E('span', { id: 'npu-firmware', 'class': 'npu-detail-value' }, nodeText(info.firmware_file)),
			offload: E('span', { id: 'npu-offload', 'class': 'npu-detail-value' }, '—')
		};

		function updateStatus(s) {
			s = s || {};

			var curFreqStr = frequency(s.cpu_cur_freq);
			var maxFreqStr = frequency(s.cpu_max_freq);
			var govStr = governor(s.cpu_governor);
			var npuClockStr = typeof s.npu_clock === 'number' && s.npu_clock > 0 ? (s.npu_clock / 1000000) + ' MHz' : _('Unknown');
			var npuBoundStr = s.npu_bound === true ? _('Bound') : s.npu_bound === false ? _('Not bound') : _('Unknown');

			setText(cards.freq.val, curFreqStr);
			setText(cards.freq.sub, _('Max limit:') + ' ' + maxFreqStr);
			setText(cards.gov.val, govStr);
			setText(cards.gov.sub, _('Online CPUs:') + ' ' + text(s.cpu_count));
			setText(cards.npu.val, npuBoundStr);
			setText(cards.npu.sub, npuClockStr);

			setText(detailNodes.online, text(s.cpu_count));
			setText(detailNodes.current, curFreqStr);
			setText(detailNodes.maximum, maxFreqStr);
			setText(detailNodes.governor, govStr);
			setText(detailNodes.driver, npuBoundStr);
			setText(detailNodes.clock, npuClockStr);
		}
		function updateFlow(f) {
			var enabled = f && f.enabled;
			setText(cards.flow.val, enabled === true ? _('Enabled') : enabled === false ? _('Disabled') : _('Unknown'));
			setText(detailNodes.offload, enabled === true ? _('Enabled in firewall') : enabled === false ? _('Disabled in firewall') : _('Unknown'));
		}
		function updatePpe(p) {
			var count = p && p.bound_entries;
			setText(cards.flow.sub, _('Bound PPE entries:') + ' ' + (Number.isInteger(count) && count >= 0 ? count : _('Unknown')));
		}

		var page = E('div', { 'class': 'cbi-map npu-dashboard' }, [
			E('style', {}, themeCSS),
			E('h2', {}, _('Airoha SoC Status')),
			E('div', { 'class': 'cbi-map-descr' }, _('View real-time Airoha SoC frequency, NPU acceleration, and system status.')),
			E('div', { 'class': 'npu-summary-grid' }, [
				summaryCard('freq', _('CPU Frequency'), cards.freq),
				summaryCard('gov', _('Governor'), cards.gov),
				summaryCard('npu', _('NPU Status'), cards.npu),
				summaryCard('flow', _('Firewall Offload Setting'), cards.flow)
			]),
			E('div', { 'class': 'npu-frequency-chart' }, [
				E('h3', { 'class': 'npu-chart-header cbi-section-title' }, [
					E('span', {}, _('CPU Frequency Changes')), chartValue
				]),
				chart,
				E('div', { 'class': 'npu-chart-caption' }, _('Last 120 seconds'))
			]),
			E('div', { 'class': 'npu-panel' }, [
				E('h3', { 'class': 'npu-panel-title cbi-section-title' }, _('SoC & NPU Details')),
				E('div', { 'class': 'npu-detail-grid' }, [
					E('div', { 'class': 'npu-detail-group' }, [
						E('div', { 'class': 'npu-detail-group-title' }, _('SoC & CPU Architecture')),
						detailRow(_('SoC Compatible'), detailNodes.soc),
						detailRow(_('Online CPUs'), detailNodes.online),
						detailRow(_('Current Frequency'), detailNodes.current),
						detailRow(_('Frequency Limit'), detailNodes.maximum),
						detailRow(_('Current Governor'), detailNodes.governor)
					]),
					E('div', { 'class': 'npu-detail-group' }, [
						E('div', { 'class': 'npu-detail-group-title' }, _('NPU & Acceleration Engine')),
						detailRow(_('Driver Binding'), detailNodes.driver),
						detailRow(_('Clock Rate'), detailNodes.clock),
						detailRow(_('Firmware Version'), detailNodes.version),
						detailRow(_('Firmware File'), detailNodes.firmware),
						detailRow(_('Hardware PPE Offload'), detailNodes.offload)
					])
				])
			])
		]);

		updateStatus(status);
		updateFlow(flow);
		updatePpe(null);
		sample(status, times.cpu);

		var statusPending = false, flowPending = false, ppePending = false;
		function ownsPage() { return self.pollFn === refresh && page.isConnected; }

		function refresh() {
			if (!ownsPage() || document.visibilityState === 'hidden') return;
			var now = performance.now();
			// Do not give LuCI poll any of these promises: it would block this
			// whole callback until settlement. Each source owns its single flight.
			if (!flowPending && now - lastFlowRequest >= 6000) {
				lastFlowRequest = now; flowPending = true;
				getFlow().catch(function() { return null; }).then(function(f) {
					if (!ownsPage()) return;
					updateFlow(f);
				}).finally(function() { flowPending = false; });
			}
			if (!ppePending && now - lastPpeRequest >= 6000) {
				lastPpeRequest = now; ppePending = true;
				getPpe().catch(function() { return null; }).then(function(p) {
					if (!ownsPage()) return;
					updatePpe(p);
				}).finally(function() { ppePending = false; });
			}
			if (statusPending || now - lastRequest < 3000) return;
			lastRequest = now; statusPending = true;
			getStatus().catch(function() { return null; }).then(function(s) {
				if (!ownsPage()) return;
				updateStatus(s); sample(s);
			}).finally(function() { statusPending = false; });
		}
		self.pollFn = refresh;
		// Age the window even if a transport stalls; no synthetic samples.
		self.chartTimer = window.setInterval(function() { if (ownsPage()) drawChart(); }, 1000);
		self.onHide = function(event) {
			// A cached document resumes its existing timers; do not tear down the
			// view on a back/forward cache transition. Hidden ticks already do no work.
			if (!event.persisted && self.pollFn === refresh) self.cleanup();
		};
		window.addEventListener('pagehide', self.onHide);

		var mounted = false;
		self.observer = new MutationObserver(function(records) {
			if (self.pollFn !== refresh) return;
			if (page.isConnected && !mounted) {
				mounted = true;
				drawChart();
				refresh();
			}
			// Insertion and removal may be delivered together, before first paint.
			else if (!page.isConnected && (mounted || records.some(r => Array.prototype.includes.call(r.removedNodes, page))))
				self.cleanup();
		});
		// Only the view container is watched: a body-wide subtree observer fired
		// on every chart text update, i.e. on this page's own telemetry writes.
		self.observer.observe(document.getElementById('view') || document.body, { childList: true });
		// Container changes (including sidebar changes) need no telemetry tick.
		self.onResize = function() {
			if (ownsPage()) drawChart();
		};
		if (typeof ResizeObserver !== 'undefined') {
			self.resizeObserver = new ResizeObserver(self.onResize);
			self.resizeObserver.observe(chart);
		}
		else window.addEventListener('resize', self.onResize);

		// Check the 3s CPU deadline each second; refresh firewall state at 6s.
		// A slightly early tick must not skip a whole sampling slot.
		poll.add(self.pollFn, 1);
		return page;
	},

	cleanup: function() {
		if (this.chartTimer != null) window.clearInterval(this.chartTimer);
		this.chartTimer = null;
		if (this.pollFn) poll.remove(this.pollFn);
		this.pollFn = null;
		if (this.observer) this.observer.disconnect();
		this.observer = null;
		if (this.resizeObserver) this.resizeObserver.disconnect();
		this.resizeObserver = null;
		if (this.onResize) window.removeEventListener('resize', this.onResize);
		this.onResize = null;
		if (this.onHide) window.removeEventListener('pagehide', this.onHide);
		this.onHide = null;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
