'use strict';
'require baseclass';
'require poll';

// Keep transport locks outside widgets recreated by form.Map.reset().
const pending = Object.create(null);

function watch(node, attach, detach) {
	let mounted = false, active = true;
	/* Watch the view container, never the whole document: `watch()` receives
	 * nodes nested inside a rendered map, so the container needs subtree, but
	 * the sidebar, header and notifications must not trigger this callback. */
	const host = document.getElementById('view') || document.body;
	const observer = new MutationObserver(() => {
		if (node.isConnected) {
			if (!mounted) {
				mounted = true;
				attach();
			}
		} else if (mounted) {
			active = false;
			observer.disconnect();
			detach();
		}
	});
	observer.observe(host, { childList: true, subtree: !!host.id });
	return () => active && node.isConnected;
}

return baseclass.extend({
	watch: watch,

	poll(node, key, read, update, interval, immediate, enabled = () => true) {
		let pane, observer;
		const visible = () => alive() && document.visibilityState !== 'hidden' &&
			(!pane || pane.dataset.tabActive === 'true') && enabled();
		const alive = watch(node, () => {
			pane = node.closest('[data-tab]');
			if (pane) {
				// Unlike the deferred initial tab event, only watch actual switches.
				observer = new MutationObserver(refresh);
				observer.observe(pane, { attributes: true, attributeFilter: ['data-tab-active'] });
			}
			poll.add(refresh, interval);
			if (immediate)
				refresh();
		}, () => {
			observer?.disconnect();
			poll.remove(refresh);
		});
		const refresh = () => {
			if (pending[key] || !visible())
				return Promise.resolve();
			pending[key] = true;
			return Promise.resolve().then(async () => {
				if (!visible()) return;
				const value = await read();
				if (visible()) update(value);
			}).finally(() => { delete pending[key]; });
		};
	}
});
