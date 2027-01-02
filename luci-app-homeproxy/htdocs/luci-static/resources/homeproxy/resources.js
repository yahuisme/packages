'use strict';
'require baseclass';
'require homeproxy.lifecycle as lifecycle';
'require rpc';
'require uci';
'require ui';

// One session/lock survives native Map resets and route changes.
const resourceSession = { busy: false, revision: 0, results: {}, views: new Set() };
const callResStatus = rpc.declare({ object: 'luci.homeproxy', method: 'resources_get', expect: { '': {} }, reject: true });
const callResUpdate = rpc.declare({ object: 'luci.homeproxy', method: 'resources_update', params: ['scope'], expect: { '': {} }, reject: true });
const callDashboard = rpc.declare({ object: 'luci.homeproxy', method: 'dashboard_manage', params: ['action'], expect: { '': {} }, reject: true });
const callResJobStatus = rpc.declare({ object: 'luci.homeproxy', method: 'resources_job_status', params: ['job'], expect: { '': {} }, reject: true });
function resourceTaskVisible() {
	return document.visibilityState !== 'hidden' &&
		Array.from(resourceSession.views).some((view) => view.connected());
}
async function waitResourceTask(result, report) {
	if (result?.state !== 'running') return result;
	const job = result.job;
	if (typeof job !== 'string' || !job) return { status: 1 };
	for (;;) {
		// Pause reads, not the backend worker or the shared mutation lock.
		// Reentry/visibility resumes this same promise and job, without a start RPC.
		await new Promise((resolve) => {
			let timer;
			const wake = () => {
				if (timer != null) window.clearTimeout(timer);
				timer = null;
				if (resourceTaskVisible()) timer = window.setTimeout(() => {
					timer = null;
					if (!resourceTaskVisible()) return;
					document.removeEventListener('visibilitychange', wake);
					resourceSession.wake = null;
					resolve();
				}, 1000);
			};
			resourceSession.wake = wake;
			document.addEventListener('visibilitychange', wake);
			wake();
		});
		if (!resourceTaskVisible()) continue;
		try {
			const status = await callResJobStatus(job);
			if (status?.state === 'running') {
				report(_('Updating…'), 'pending');
				continue;
			}
			return status?.state === 'done' || status?.state === 'unknown' ? status : { state: 'unknown' };
		} catch (e) {
			// Status transport loss is uncertainty, not updater failure or success.
			// Retain busy and retry only this job when a visible view is attached.
			report(_('Status unavailable'), 'neutral');
		}
	}
}
function openDashboard() {
	return L.resolveDefault(callResStatus(), {}).then((res) => {
		const dashboard = Array.isArray(res.resources) ? res.resources.find((r) => r?.type === 'dashboard') : null;
		if (dashboard?.installed !== true) {
			ui.addNotification(null, E('p', {}, [ dashboard?.installed === false ? _('Not installed') : _('Status unavailable') ]), 'warning');
			return;
		}
		let host = window.location.hostname;
		if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
		window.open('http://' + host + ':' + (uci.get('homeproxy', 'config', 'dashboard_port') || '9095') + '/dashboard/', '_blank', 'noopener,noreferrer');
	});
}

const resources = [
	{
		type: 'geoip_cn',
		name: _('China IP rule set')
	},
	{
		type: 'geosite_cn',
		name: _('China domain rule set')
	},
	{
		type: 'dashboard',
		name: _('Dashboard')
	}
];

function getResources(o, types, previous) {
	const state = resourceSession;
	const writable = () => !o.map.readonly && L.hasViewPermission();
	const buttons = [];
	const resourceResults = {};
	let root;
	const sync = () => buttons.forEach((b) => {
		b.disabled = revision !== state.revision || state.busy || (!writable() && b.dataset.readOnly !== 'true');
	});
	const refresh = () => root.isConnected && getResources(o, types, root);
	const setResourceResult = (type, text, status) => {
		const previous = state.results[type];
		if (previous?.text === text && previous.status === status) return;
		state.results[type] = { text, status };
		state.views.forEach((view) => {
			if (view.connected()) view.paintResult(type, text, status);
		});
	};
	const paintResult = (type, text, status) => {
		const element = resourceResults[type];
		if (!element) return;
		if (element.textContent !== text) element.textContent = text;
		if (element.dataset.status !== status) element.dataset.status = status;
	};
	const showResult = (type, res, action) => {
		let text, status = 'error';
		if (res.state === 'unknown') {
			text = _('Status unavailable');
			status = 'neutral';
		} else if (res.rollback_failed)
			text = _('Recovery failed. Check the log and retained backup before retrying.');
		else if (res.cleanup_failed === true)
			text = _('Resource changes were kept, but cleanup failed. Check the log before retrying.');
		else if (res.apply_failed) {
			const failed = String(res.failed || '').split(',');
			if (failed.includes('service-lock'))
				text = _('HomeProxy is busy. Existing resources were not changed.');
			else if (failed.includes('service-state'))
				text = _('Could not verify the service state. Existing resources were not changed.');
			else
				text = _('HomeProxy failed to reload. The previous resources were restored.');
		} else if (res.status === 0) {
			text = action === 'remove' ? _('Deleted') : action === 'download' ? _('Downloaded') : _('Updated');
			status = 'success';
		} else if (res.status === 3) {
			text = action === 'remove' ? _('Not installed') : _('Already at the latest version.');
			status = action === 'remove' ? 'neutral' : 'success';
		} else if (res.status === 2) {
			text = _('Update already in progress.');
			status = 'neutral';
		} else
			text = _('Update failed.');
		setResourceResult(type, text, status);
	};
	const run = (scope, action) => {
		if (state.busy || !root.isConnected || revision !== state.revision || (scope !== 'status' && !writable())) return;
		state.busy = true;
		state.views.forEach((view) => view.sync());
		const targets = scope === 'status' ? [] : scope === 'manual' ? ['geoip_cn', 'geosite_cn'] :
			[scope === 'geoip' ? 'geoip_cn' : scope === 'geosite' ? 'geosite_cn' : 'dashboard'];
		// Manual participation comes from the locked backend transaction, not the DOM.
		if (scope === 'manual') {
			resources.forEach((r) => setResourceResult(r.type, '', 'neutral'));
		}
		const report = (text, status) => targets.forEach((type) => setResourceResult(type, text, status));
		report(_('Updating…'), 'pending');
		return L.resolveDefault(scope === 'status' ? Promise.resolve({}) :
			scope === 'dashboard' ? callDashboard(action === 'remove' ? 'remove' : 'update') : callResUpdate(scope), {}).then((res) => waitResourceTask(res, report)).then((res) => {
			if (scope === 'manual') {
				const missing = new Set(targets);
				for (const item of Array.isArray(res.resources) ? res.resources : []) {
					if (!item || !resources.some((r) => r.type === item.type)) continue;
					missing.delete(item.type);
					showResult(item.type, { ...item, failed: res.failed,
						apply_failed: item.status !== 3 && res.apply_failed, rollback_failed: res.rollback_failed,
						cleanup_failed: item.status !== 3 && res.cleanup_failed });
				}
				// A terminal job can stop before visiting every rule. No evidence for a
				// required rule means failure (or busy), not a lingering progress message.
				missing.forEach((type) => showResult(type, { ...res, cleanup_failed: false, status: res.status === 2 ? 2 : 1 }));
			} else {
				targets.forEach((type) => showResult(type, res, action));
			}
			// Invalidate reads begun before this transaction settled, including detached
			// widgets still being rendered by a concurrent native Map.reset().
			state.revision++;
			// Refresh only resource widgets, including a replacement created during the RPC.
			// Never reset unrelated, unsaved client settings.
			return Promise.all(Array.from(state.views, (view) => view.refresh()));
		}).finally(() => {
			state.busy = false;
			// Reset recreates all buttons while the shared lock is still held.
			state.views.forEach((view) => view.sync());
		});
	};
	const rulesButton = (label, scope) => {
		const button = E('button', { 'type': 'button',
			'class': 'btn cbi-button cbi-button-action',
			'disabled': state.busy || (!writable() && scope !== 'status') ? '' : null,
			'data-read-only': scope === 'status' ? 'true' : 'false',
			'click': ui.createHandlerFn(this, () => run(scope))
		}, [ label ]);
		buttons.push(button);
		return button;
	};
	const openButton = () => {
		const button = E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-apply',
			'data-read-only': 'true', disabled: state.busy ? '' : null,
			click: ui.createHandlerFn(this, openDashboard) }, _('Open dashboard'));
		buttons.push(button);
		return button;
	};
	const dashboardButton = (label, action) => {
		const button = E('button', { 'type': 'button',
			'class': 'btn cbi-button ' + (action === 'remove' ? 'cbi-button-negative' : 'cbi-button-action'),
			'disabled': state.busy || !writable() ? '' : null,
			'click': ui.createHandlerFn(this, () => {
				if (action !== 'remove') return run('dashboard', action);
				if (!root.isConnected || !writable()) return;
				ui.showModal(_('Remove dashboard?'), [
					E('style', {}, [ '#modal_overlay > .hp-resource-modal { max-width: 100%; }' ]),
					E('p', {}, [ _('Dashboard files will be removed and the running service reloaded. Settings are retained. Rule sets are not affected.') ]),
					E('div', { 'class': 'right' }, [
						E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]),
						E('button', { 'type': 'button', 'class': 'btn cbi-button-negative', 'click': ui.createHandlerFn(this, () => {
							ui.hideModal(); return run('dashboard', 'remove');
						}) }, [ _('Remove') ])
					])
				], 'hp-resource-modal');
			})
		}, [ label ]);
		buttons.push(button);
		return button;
	};
	const revision = state.revision;
	return L.resolveDefault(callResStatus(), {}).then((result) => {
		if (previous && !previous.isConnected) return;
		if (revision !== state.revision) return getResources(o, types, previous);
		const status = {};
		(Array.isArray(result.resources) ? result.resources : []).forEach((resource) => {
			if (resource && typeof resource.type === 'string')
				status[resource.type] = resource;
		});
		const table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, _('Name')),
				E('th', { 'class': 'th' }, _('Version')),
				E('th', { 'class': 'th' }, _('Actions'))
			])
		]);
		const rows = resources.filter((r) => types.includes(r.type)).map((resource) => {
			const resourceStatus = status[resource.type] || {};
			const available = resourceStatus.version;
			const source = resourceStatus.source;
			const dashboard = resource.type === 'dashboard';
			const manageDashboard = types.length === 1;
			const known = typeof resourceStatus.installed === 'boolean';
			const installed = resourceStatus.installed === true;
			const result = E('span', { 'class': 'hp-resource-result', 'aria-live': 'polite' }, []);
			resourceResults[resource.type] = result;
			const saved = state.results[resource.type];
			if (saved) paintResult(resource.type, saved.text, saved.status);

			return [
				source ? E('a', { 'href': source, 'target': '_blank', 'rel': 'noreferrer noopener' }, [ resource.name ]) : resource.name,
				E('span', { 'class': 'hp-resource-version', 'style': 'display:block;min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere' }, [ dashboard && !known ? _('Status unavailable') : known && !installed ? _('Not installed') : available || _('Unknown version') ]),
				dashboard && !manageDashboard ? E('div', { 'class': 'hp-resource-actions' }, [
					E('a', { href: L.url('admin/services/homeproxy/client') }, _('Dashboard')), result
				]) : dashboard ? E('div', { 'class': 'hp-resource-actions' }, !known ? [ rulesButton(_('Retry'), 'status'), result ] : installed ? [ dashboardButton(_('Update'), 'update'), dashboardButton(_('Remove'), 'remove'), ...(uci.get('homeproxy', 'config', 'dashboard_enabled') === '1' ? [ openButton() ] : []), result ] : [ dashboardButton(_('Download'), 'download'), result ]) :
				E('div', { 'class': 'hp-resource-actions' }, [ rulesButton(_('Update'), resource.type === 'geoip_cn' ? 'geoip' : 'geosite', result), result ])

			];
		});
		cbi_update_table(table, rows);

		root = E('div', { 'class': 'cbi-map hp-resources' }, [
			E('style', {}, [ '.hp-resources .hp-resource-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.hp-resources .hp-resource-result{color:inherit}.hp-resources .hp-resource-result[data-status="success"]{color:var(--success,var(--success-color-high,light-dark(#15803d,#16a34a)))}.hp-resources .hp-resource-result[data-status="error"]{color:var(--danger,var(--error-color-high,light-dark(#b91c1c,#dc2626)))}.hp-resources button{min-height:32px;font-weight:500}.hp-resources h3{flex-wrap:wrap;gap:8px}.hp-resources td{overflow-wrap:anywhere}.hp-resources .table>.tr>.td{min-width:0;overflow-wrap:anywhere}.hp-resources .table{width:100%;table-layout:fixed}' ]),
	E('h3', { 'name': 'content', 'style': 'align-items:center;display:flex;flex-wrap:wrap;gap:8px' }, [
				types.includes('geoip_cn') ? _('Resource Management') : _('Dashboard'),
				...(types.includes('geoip_cn') ? [ rulesButton(_('Update resources'), 'manual') ] : [])
			]),
			E('div', { 'class': 'cbi-section' }, [ table ])
		]);
		const view = { sync, refresh, paintResult, connected: () => root.isConnected };
		lifecycle.watch(root, () => {
			state.views.add(view);
			Object.entries(state.results).forEach(([type, result]) => paintResult(type, result.text, result.status));
			sync();
			state.wake?.();
			// Other Map children may have delayed attachment past a completed update.
			if (revision !== state.revision) refresh();
		}, () => { state.views.delete(view); state.wake?.(); });
		if (previous) previous.replaceWith(root);
		return root;
	});
}

return baseclass.extend({ render: getResources });
