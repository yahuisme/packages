'use strict';
'require baseclass';

// LuCI uci.apply() rejects numeric ubus status; rpc.js wraps ubus failures
// in RPCError.message (including a stack), without a structured code field.
// Never use transport text as a reason or interpret JSON-RPC/HTTP codes as ubus.
function ubusCode(error) {
	var code = typeof error === 'number' ? error : null;
	if (error && error.name === 'RPCError' && typeof error.message === 'string') {
		var match = error.message.match(/^RPC call to uci\/(?:apply|confirm|get|set|add|delete|order|changes|revert) failed with ubus code (\d+): [^\n]*(?:\n|$)/);
		if (match) code = Number(match[1]);
	}
	return code;
}

function errorText(error) {
	const code = ubusCode(error);
	// Status contract: LuCI rpc.getStatusText(), ubus status 1..10.
	switch (code) {
	case 1: return _('Invalid command');
	case 2: return _('Invalid argument');
	case 3: return _('Method not found');
	case 4: return _('Resource not found');
	case 5: return _('No data received');
	case 6: return _('Permission denied');
	case 7: return _('Request timeout');
	case 8: return _('Not supported');
	case 9: return _('Unspecified error');
	case 10: return _('Connection lost');
	default: return _('Operation failed. Please retry.');
	}
}

// A stalled iw/hostapd child would otherwise keep the poll's in-flight promise
// alive forever, freezing every later refresh without an error.
function guard(promise) {
	var timer;
	return new Promise(function(resolve, reject) {
		timer = window.setTimeout(function() { reject(new Error('Probe timeout')); }, 12000);
		promise.then(function(value) {
			window.clearTimeout(timer); resolve(value);
		}, function(error) {
			window.clearTimeout(timer); reject(error);
		});
	});
}

function band(frequency) {
	var f = Number(frequency);
	if (f === 5935) return '6g'; // 6 GHz channel 2 is outside the usual grid.
	return f >= 2400 && f < 2500 ? '2g' : f >= 4900 && f < 5955 ? '5g' : f >= 5955 && f <= 7125 ? '6g' : null;
}

function utilization(value) {
	if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
	return Number.isInteger(value) && value >= 0 && value <= 255 ? Math.round(value * 100 / 255) : null;
}

function delta(current, previous) {
	if (!previous || !current || current.active == null || previous.active == null || current.busy == null || previous.busy == null) return null;
	var active = current.active - previous.active, busy = current.busy - previous.busy;
	return active > 0 && busy >= 0 && busy <= active ? Math.round(100 * busy / active) : null;
}

function dfs(states) {
	var relevant = states.filter(function(s) { return band(s.freq) === '5g'; });
	if (relevant.some(function(s) { return s.state === 'DFS'; })) return 'cac';
	if (relevant.length && relevant.every(function(s) { return s.state === 'ENABLED'; })) return 'active';
	return 'unknown';
}

function parse(raw) {
	var out = { devicesAvailable: false, devices: Object.create(null), stations: Object.create(null), surveys: Object.create(null), temperatures: {}, hostapd: [] };
	var section = '', name = '', ok = false, device = null, link = null, station = null, record = null, status = null;
	function flush() {
		if (record && record.inUse && (record.noise != null || (record.active != null && record.busy != null)))
			(out.surveys[name] || (out.surveys[name] = [])).push(record);
		record = null;
	}
	String(raw || '').split('\n').forEach(function(line) {
		var sensor = line.match(/^@@ temperature (ath12k|mt76) (-?\d{1,6})$/);
		if (sensor) {
			flush(); section = ''; status = null;
			var raw = Number(sensor[2]), key = sensor[1];
			if (raw >= -40000 && raw <= 150000 && (out.temperatures[key] == null || raw > out.temperatures[key]))
				out.temperatures[key] = raw;
			return;
		}
		var marker = line.match(/^@@ (\w+)(?: ([\w.:-]+))? (\d+)$/);
		if (marker) {
			flush(); section = marker[1]; name = marker[2] || ''; ok = marker[3] === '0';
			device = link = station = status = null;
			if (section === 'devices') out.devicesAvailable = ok;
			if (section === 'stations' && ok) out.stations[name] = [];
			if (section === 'survey' && ok) out.surveys[name] = [];
			if (section === 'hostapd' && ok) { status = { socket: name }; out.hostapd.push(status); }
			return;
		}
		if (!ok) return;
		var text = line.trim(), m;
		if (section === 'devices') {
			if ((m = text.match(/^Interface (\S+)$/))) {
				device = { links: {} }; out.devices[m[1]] = device; link = device;
			} else if (device && (m = text.match(/^- link ID\s+(\d+)/))) {
				link = {}; device.links[m[1]] = link;
			} else if (link && (m = text.match(/^channel (\d+) \((\d+) MHz\)(?:, width: ([^,]+))?/))) {
				link.channel = Number(m[1]); link.frequency = Number(m[2]); link.width = m[3] || '';
			} else if (link && (m = text.match(/^txpower (-?\d+(?:\.\d+)?) dBm/))) link.txpower = Number(m[1]);
		} else if (section === 'stations') {
			if (!out.stations[name]) return;
			if ((m = text.match(/^Station ([0-9a-f:]{17})\b/i))) {
				station = { mac: m[1].toLowerCase(), links: {}, signal: null }; link = station;
				out.stations[name].push(station);
			} else if (station && (m = text.match(/^Link (\d+):/))) {
				link = { signal: null }; station.links[m[1]] = link;
			} else if (station && (m = text.match(/^connected time:\s+(\d+)/))) station.connected = Number(m[1]);
			else if (link && (m = text.match(/^signal:\s*(-?\d+)(?:\s+\[[^\]]*\])?\s+dBm/))) link.signal = Number(m[1]);
			else if (link && (m = text.match(/^(tx|rx) bitrate:\s*(.*)$/))) link[m[1]] = m[2];
		} else if (section === 'survey') {
			if ((m = text.match(/^frequency:\s+(\d+) MHz(.*)/))) {
				flush(); record = { frequency: Number(m[1]), inUse: m[2].indexOf('[in use]') !== -1 };
			} else if (record && (m = text.match(/^channel (active|busy) time:\s+(\d+)/))) record[m[1]] = Number(m[2]);
			else if (record && (m = text.match(/^noise:\s*(-\d{1,3}) dBm$/)) && Number(m[1]) >= -128 && Number(m[1]) < 0)
				record.noise = Number(m[1]);
		} else if (status) {
			var eq = text.indexOf('=');
			if (eq > 0) status[text.slice(0, eq)] = text.slice(eq + 1);
		}
	});
	flush();
	return out;
}

return baseclass.extend({ ubusCode: ubusCode, errorText: errorText, guard: guard, parse: parse, band: band, utilization: utilization, delta: delta, dfs: dfs });
