/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require homeproxy.lifecycle as lifecycle';
'require homeproxy.resources as resources';
'require rpc';
'require uci';
'require ui';
'require view';

/* Declared once: these views re-render on Map reset/save, and declaring inside
 * a render function rebuilds the RPC wrappers on every redraw. */
const callConnStat = rpc.declare({
	object: 'luci.homeproxy',
	method: 'connection_check',
	params: ['site'],
	reject: true,
	expect: { '': {} }
});
// Unlike uci.changes(), reject RPC errors instead of assuming no pending changes.
const callChanges = rpc.declare({ object: 'uci', method: 'changes', reject: true });
const callLogRead = rpc.declare({
	object: 'luci.homeproxy',
	method: 'log_read',
	params: ['type', 'offset', 'cursor'],
	reject: true,
	expect: { '': {} }
});
const callLogClean = rpc.declare({
	object: 'luci.homeproxy',
	method: 'log_clean',
	params: ['type'],
	reject: true,
	expect: { '': {} }
});

/* The viewer keeps the newest bytes only: a textarea is a window, not storage. */
const logWindow = 131072;
/* Read only the bytes the viewer is missing; a poll then costs a few lines. */
const appendLog = (session, result) => {
	let dropped = 0;
	if (result.reset || !session.decoder) {
		session.text = '';
		session.decoder = new TextDecoder('utf-8', { ignoreBOM: true });
	}
	if (result.data_b64) {
		const bytes = Uint8Array.from(atob(result.data_b64), (byte) => byte.charCodeAt(0));
		session.text += session.decoder.decode(bytes, { stream: true });
		if (session.text.length > logWindow) {
			dropped = session.text.length - logWindow;
			const cut = session.text.indexOf('\n', dropped - 1);
			// A final newline may terminate the only line in the retained window.
			if (cut >= 0 && cut < session.text.length - 1) dropped = cut + 1;
			else if ((session.text.charCodeAt(dropped) & 0xfc00) === 0xdc00) dropped++;
			session.text = session.text.slice(dropped);
		}
	}
	session.offset = result.offset;
	session.cursor = result.cursor;
	return dropped;
};

function resetLog(session) {
	session.text = '';
	session.offset = 0;
	session.cursor = '';
	session.decoder = null;
}

const connectionSites = [
	{ type: 'baidu', name: _('Baidu'), url: 'https://www.baidu.com/' },
	{ type: 'bilibili', name: _('Bilibili'), url: 'https://www.bilibili.com/' },
	{ type: 'google', name: _('Google'), url: 'https://www.google.com/' },
	{ type: 'youtube', name: _('YouTube'), url: 'https://www.youtube.com/' }
];

const connectionTestTimeout = 10000;
const visuallyHiddenStyle = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';

function getConnectionStatus() {
	const table = E('table', { 'class': 'table', 'style': 'width:100%;table-layout:fixed' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Website')),
			E('th', { 'class': 'th' }, _('Connectivity')),
			E('th', { 'class': 'th' }, _('Latency'))
		])
	]);
	const statusElements = {};
	const rows = connectionSites.map((site) => {
		const state = E('strong', {
			'role': 'status',
			'aria-live': 'polite',
			'aria-atomic': 'true',
			'style': 'color:var(--cbi-muted-color, var(--text-muted, gray))'
		}, '-');
		const latency = E('span', {
			'role': 'status',
			'aria-live': 'polite',
			'aria-atomic': 'true'
		}, '-');
		statusElements[site.type] = { state, latency };

		return [
			E('a', {
				'href': site.url,
				'target': '_blank',
				'rel': 'noreferrer noopener'
			}, site.name),
			state,
			latency
		];
	});
	cbi_update_table(table, rows);

	const session = this.connectionSession || (this.connectionSession = {
		running: false, results: null, testing: false, generation: 0
	});
	let testButton;
	let alive;
	const paint = () => {
		testButton.disabled = session.running;
		connectionSites.forEach((site) => {
			if (session.testing) {
				const elements = statusElements[site.type];
				elements.state.style.setProperty('color', 'var(--cbi-primary-color, var(--primary, #0a84ff))');
				dom.content(elements.state, _('Testing...'));
				dom.content(elements.latency, '-');
			} else if (session.results) {
				updateResult(site.type, session.results[site.type]);
			}
		});
	};

	const updateResult = (site, result) => {
		const elements = statusElements[site];
		if (!elements)
			return;

		if (result?.result === true && Number.isFinite(result.latency_ms) && result.latency_ms >= 0) {
			elements.state.style.setProperty('color', 'var(--success, light-dark(#15803d, #16a34a))');
			dom.content(elements.state, _('Success'));
			dom.content(elements.latency, _('%s ms').format(result.latency_ms));
		} else {
			elements.state.style.setProperty('color', 'var(--danger, light-dark(#b91c1c, #dc2626))');
			dom.content(elements.state, result?.timed_out ? _('Timed out') : _('Failed'));
			dom.content(elements.latency, '-');
		}
	};

	const notify = () => {
		if (session.paint)
			session.paint();
	};
	const runAllTests = () => {
		if (!alive() || session.running)
			return;
		session.running = true;
		session.testing = true;
		const generation = session.generation;
		let timedOut = false;
		notify();
		const finish = (result) => {
			if (generation !== session.generation)
				return;
			const results = {};
			if (Array.isArray(result?.results))
				result.results.forEach((entry) => {
					if (entry && typeof entry.site === 'string')
						results[entry.site] = entry;
				});
			session.results = {};
			connectionSites.forEach((site) => {
				session.results[site.type] = results[site.type] || { timed_out: timedOut };
			});
			session.testing = false;
			notify();
		};
		const timer = window.setTimeout(() => {
			timedOut = true;
			finish({});
		}, connectionTestTimeout);
		// A display timeout does not cancel the RPC or release its lock.
		return Promise.resolve().then(() => callConnStat('all')).catch(() => ({})).then((result) => {
			if (!timedOut)
				finish(result);
		}).finally(() => {
			window.clearTimeout(timer);
			session.running = false;
			notify();
			if (session.autoRun)
				session.autoRun();
		});
	};

	testButton = E('button', { 'type': 'button',
		'class': 'btn cbi-button cbi-button-action',
		'style': 'margin-left:4px',
		'click': ui.createHandlerFn(this, runAllTests)
	}, [ _('Test all') ]);

	const view = E('div', { 'class': 'cbi-map' }, [
		E('h3', { 'name': 'content', 'style': 'align-items:center;display:flex;flex-wrap:wrap;gap:8px' }, [
			_('Connection Status'),
			testButton
		]),
		E('div', { 'class': 'cbi-section' }, [ table ])
	]);

	alive = lifecycle.watch(view, () => {
		session.paint = () => { if (alive()) paint(); };
		// Retry once on transport completion, never with a polling timer.
		session.autoRun = () => {
			if (alive() && !session.autoStarted && !session.running) {
				session.autoStarted = true;
				runAllTests();
			}
		};
		paint();
		session.autoRun();
	}, () => {});
	paint();
	return view;
}

function getRuntimeLog(o) {
	const session = this.logSession || (this.logSession = { source: 'homeproxy', busy: false, revision: 0, text: '', offset: 0 });
	const sources = {
		homeproxy: { name: _('HomeProxy') },
		'sing-box-c': { name: _('sing-box Client'), section: 'config' },
		'sing-box-s': { name: _('sing-box Server'), section: 'server' }
	};
	let alive;
	const log_status = E('span', { role: 'status', 'aria-live': 'polite',
		'aria-atomic': 'true', style: visuallyHiddenStyle }, '');
	const textarea = E('textarea', {
		'class': 'cbi-input-textarea', readonly: true, wrap: 'off', spellcheck: 'false', rows: 20,
		style: 'width:100%;font-family:monospace;white-space:pre;overflow:auto'
	}, _('Collecting data...'));
	const writable = () => !o.map.readonly && L.hasViewPermission();
	const level = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Log level'),
		change: async () => {
			const section = sources[session.source].section, value = level.value;
			if (!alive() || !section || !writable() || session.savingLevel || session.uncertainLevel) return;
			session.savingLevel = true;
			level.disabled = true;
			try {
				// Map.save() also stages unrelated drafts and redraws the whole page.
				await uci.callSet('homeproxy', section, { log_level: value });
				if (!o.map.root.isConnected) return;
				const [snapshot, { changes }] = await Promise.all([uci.callLoad('homeproxy'), callChanges()]);
				if (!o.map.root.isConnected) return;
				// Native Apply uses this session-wide snapshot for connectivity warnings.
				if (!L.isObject(changes)) throw new Error();
				ui.changes.renderChangeIndicator(changes);
				if (snapshot[section]?.log_level !== value) throw new Error();
				uci.state.values.homeproxy[section].log_level = value;
				if (alive() && writable()) ui.changes.apply(true);
			} catch (e) {
				if (!o.map.root.isConnected) return;
				// A lost reply does not prove the change wasn't staged.
				session.uncertainLevel = section;
				ui.addNotification(null, E('p', {}, _('Unable to verify the saved entry. Reload the page before retrying.')), 'error');
			} finally {
				session.savingLevel = false;
				session.syncLevel?.();
			}
		}
	});
	const choices = { trace: _('Trace'), debug: _('Debug'), info: _('Info'), warn: _('Warn'),
		error: _('Error'), fatal: _('Fatal'), panic: _('Panic') };
	Object.keys(choices).forEach((value) => level.appendChild(E('option', { value }, choices[value])));
	const source = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Log source'),
		change: (ev) => {
			if (!sources[ev.target.value]) return;
			session.source = ev.target.value;
			session.revision++;
			resetLog(session);
			configure();
			refresh();
		}
	}, Object.keys(sources).map((value) => E('option', { value,
		selected: value === session.source ? '' : null }, sources[value].name)));
	const syncLevel = () => {
		const section = sources[session.source].section;
		level.disabled = !writable() || !!session.savingLevel || !!session.uncertainLevel;
		if (section && session.uncertainLevel === section) {
			if (!level.querySelector('option[value=""]'))
				level.appendChild(E('option', { value: '', disabled: '' }, _('Status unavailable')));
			level.value = '';
		} else {
			level.value = section ? uci.get('homeproxy', section, 'log_level') || 'warn' : 'warn';
		}
	};
	const configure = () => {
		const selected = sources[session.source];
		textarea.id = session.source + '-log';
		textarea.setAttribute('aria-label', _('%s Log').format(selected.name));
		// An empty buffer with a decoder is a successful read, not a pending poll.
		textarea.value = session.decoder ? session.text || _('Log is empty.') : _('Collecting data...');
		const section = selected.section;
		level.hidden = !section;
		level.style.display = section ? '' : 'none';
		syncLevel();
	};
	const show = (text, dropped) => {
		if (textarea.value === text) return;
		const focused = document.activeElement === textarea;
		const start = textarea.selectionStart, end = textarea.selectionEnd, direction = textarea.selectionDirection;
		const top = textarea.scrollTop, left = textarea.scrollLeft;
		textarea.value = text;
		// An appended tail shifts nothing, but a trimmed head moves every offset.
		if (focused) textarea.setSelectionRange(Math.max(0, start - dropped), Math.max(0, end - dropped), direction);
		textarea.scrollTop = top;
		textarea.scrollLeft = left;
	};
	let logAvailability;
	const announce = (message, changed) => {
		if (changed || logAvailability !== message) {
			logAvailability = message;
			dom.content(log_status, message);
		}
	};
	const fail = (message) => {
		resetLog(session);
		show(message, 0);
		announce(_('Log unavailable.'));
	};
	const apply = (result) => {
		const before = session.text;
		const dropped = appendLog(session, result);
		if (result.reset || session.text !== before || !logAvailability)
			show(session.text || _('Log is empty.'), dropped);
		announce(session.text ? _('Log updated.') : _('Log is empty.'), session.text !== before);
	};
	const refresh = () => {
		if (!alive() || document.visibilityState === 'hidden' || session.busy) return Promise.resolve();
		const requestRevision = session.revision, offset = session.offset;
		session.busy = true;
		return callLogRead(session.source, offset, session.cursor || '').then((result) => {
			if (!alive() || requestRevision !== session.revision) return;
			if (result?.status === 'ok' && typeof result.data_b64 === 'string' &&
			    typeof result.cursor === 'string' && Number.isSafeInteger(result.offset))
				return apply(result);
			if (result?.status === 'missing')
				return fail(_('Log file does not exist.'));
			return fail(_('Unknown error: %s.').format(result?.error || '?'));
		}).catch((err) => {
			if (alive() && requestRevision === session.revision) fail(_('Unknown error: %s.').format(err));
		}).finally(() => {
			session.busy = false;
			// Only the newest attached viewer can resume a source switch/reset.
			if (session.refresh && (session.refresh !== refresh || requestRevision !== session.revision)) session.refresh();
		});
	};
	const clean = E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-action',
		disabled: !writable() || session.cleaning ? '' : null,
		click: ui.createHandlerFn(this, () => {
			if (!alive() || !writable() || session.cleaning) return;
			session.cleaning = true;
			const selected = session.source;
			return L.resolveDefault(callLogClean(selected), {}).then((result) => {
				if (result.result !== true)
					ui.addNotification(null, E('p', [ _('Unable to clear log.') ]), 'error');
				else if (session.source === selected) {
					// Reject pre-clear bytes, including reads begun by a replacement viewer.
					session.revision++;
					resetLog(session);
					if (session.refresh) session.refresh();
				}
			}).finally(() => {
				session.cleaning = false;
				if (session.paintClean) session.paintClean();
			});
		})
	}, _('Clean log'));
	const root = E('div', { 'class': 'cbi-map hp-runtime-log' }, [
		E('h3', { style: 'display:flex;align-items:center;flex-wrap:wrap;gap:8px' }, [
			_('Runtime log'), source, level, clean
		]),
		E('div', { 'class': 'cbi-section' }, [ textarea, log_status,
			E('div', { style: 'text-align:right' }, E('small', {}, _('Refresh every %s seconds.').format(L.env.pollinterval)))
		])
	]);
	configure();
	alive = lifecycle.watch(root, () => {
		session.refresh = refresh;
		session.syncLevel = syncLevel;
		syncLevel();
		session.paintClean = () => { if (alive()) clean.disabled = !writable() || !!session.cleaning; };
		session.paintClean();
	}, () => {
		if (session.refresh === refresh) { session.refresh = null; session.paintClean = null; session.syncLevel = null; }
	});
	lifecycle.poll(root, 'runtime-log', refresh, () => {});
	return root;
}

return view.extend({
	render() {
		let m, s, o;

		m = new form.Map('homeproxy', _('Service Status'),
			_('Test connections, update resources and view logs.'));

		s = m.section(form.NamedSection, 'config', 'homeproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_connection_status');
		o.render = L.bind(getConnectionStatus, this);

		o = s.option(form.DummyValue, '_resources');
		o.render = function() { return resources.render(this, ['geoip_cn', 'geosite_cn', 'dashboard']); };

		s = m.section(form.NamedSection, 'config', 'homeproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_runtime_logview');
		o.render = L.bind(getRuntimeLog, this, o);

		return m.render().then((root) => {
			const session = this.connectionSession;
			lifecycle.watch(root, () => {}, () => {
				session.generation++;
				session.autoStarted = false;
				session.autoRun = null;
				session.testing = false;
				session.results = null;
				session.paint = null;
			});
			return root;
		});
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
