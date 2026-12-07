'use strict';
'require baseclass';
'require dom';
'require fs';
'require poll';
'require rpc';

/*
 * luci-theme-modern-wiz: dashboard shown above the stock sections on
 * Status > Overview. Every data source is optional; a card that cannot
 * get its data is left out instead of breaking the page.
 */

const callInterfaces = rpc.declare({ object: 'network.interface', method: 'dump', expect: { interface: [] } });
const callNetDevices = rpc.declare({ object: 'luci-rpc', method: 'getNetworkDevices', expect: { '': {} } });
const callLeases = rpc.declare({ object: 'luci-rpc', method: 'getDHCPLeases', expect: { '': {} } });
const callBoard = rpc.declare({ object: 'system', method: 'board' });
const callInfo = rpc.declare({ object: 'system', method: 'info' });
const callPorts = rpc.declare({ object: 'luci', method: 'getBuiltinEthernetPorts', expect: { result: [] } });
const callMounts = rpc.declare({ object: 'luci', method: 'getMountPoints', expect: { result: [] } });
const callWireless = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} } });
const callAssoc = rpc.declare({ object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { results: [] } });
const callMwan = rpc.declare({ object: 'mwan3', method: 'status', params: [ 'section' ], expect: { '': {} } });
const callRealtime = rpc.declare({
	object: 'luci',
	method: 'getRealtimeStats',
	params: [ 'mode', 'device' ],
	expect: { result: [] }
});

const WINDOW = 180;          /* seconds of history drawn in a graph */
const COLORS = [ 'var(--mwz-g1)', 'var(--mwz-g2)', 'var(--mwz-g3)' ];
const PROTO = { pppoe: 'PPPoE', dhcp: 'DHCP', static: _('Static'), dhcpv6: 'DHCPv6', qmi: 'QMI', mbim: 'MBIM', ncm: 'NCM', wireguard: 'WireGuard', modemmanager: _('Modem') };
const PSEUDO_FS = { tmpfs: 1, udev: 1, devtmpfs: 1, proc: 1, sysfs: 1, cgroup: 1, cgroup2: 1 };

const ownHistory = {};       /* device -> samples, used when luci-bwc data is unavailable */
const apCache = { names: [], at: 0 };   /* access point interfaces, looked up once a minute */

function duration(sec) {
	sec = Math.max(0, Math.floor(Number(sec) || 0));

	const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);

	if (d > 0) return _('%dd %dh').format(d, h);
	if (h > 0) return _('%dh %dm').format(h, m);
	return _('%dm').format(m);
}

function size(bytes) {
	bytes = Number(bytes) || 0;

	const units = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
	let i = 0;

	while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }

	return (bytes >= 100 || i == 0 ? bytes.toFixed(0) : bytes.toFixed(1)) + ' ' + units[i];
}

function bitrate(bps) {
	bps = Math.max(0, Number(bps) || 0);

	if (bps >= 1e9) return [ (bps / 1e9).toFixed(2), 'Gbit/s' ];
	if (bps >= 1e7) return [ (bps / 1e6).toFixed(0), 'Mbit/s' ];
	if (bps >= 1e6) return [ (bps / 1e6).toFixed(1), 'Mbit/s' ];
	return [ (bps / 1e3).toFixed(0), 'kbit/s' ];
}

function escapeAttr(s) {
	return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function linkSpeed(dev) {
	const link = dev && dev.link || {};
	const speed = Number(link.speed);

	if (dev && link.carrier === false) return null;
	if (!(speed > 0)) return dev && dev.up ? _('Up') : null;
	if (speed >= 1000) return (speed / 1000) + ' GbE';
	return speed + ' Mbit';
}

/* samples: [ time, rx_bytes, rx_packets, tx_bytes, tx_packets ] */
function rates(samples) {
	const down = [], up = [];

	for (let i = 1; i < samples.length; i++) {
		const dt = samples[i][0] - samples[i - 1][0];

		if (!(dt > 0))
			continue;

		down.push(Math.max(0, (samples[i][1] - samples[i - 1][1]) * 8 / dt));
		up.push(Math.max(0, (samples[i][3] - samples[i - 1][3]) * 8 / dt));
	}

	const span = samples.length > 1 ? samples[samples.length - 1][0] - samples[0][0] : 0;

	return { down: down, up: up, seconds: span };
}

function recent(values) {
	const tail = values.slice(-3);
	return tail.length ? tail.reduce(function(a, b) { return a + b }, 0) / tail.length : 0;
}

function pathFor(values, top) {
	const W = 300, H = 72, n = values.length;

	if (n < 2)
		return null;

	return 'M' + values.map(function(v, i) {
		return (i * W / (n - 1)).toFixed(1) + ' ' + (H - 2 - (v / top) * (H - 8)).toFixed(1);
	}).join('L');
}

function graph(series, color) {
	const box = E('div', { 'class': 'mwz-graph', 'style': '--g-color:' + color });
	const top = Math.max(1, Math.max.apply(null, series.down.concat(series.up, [ 0 ])));
	const down = pathFor(series.down, top), up = pathFor(series.up, top);
	const seconds = Math.max(0, Math.round(series.seconds || 0));
	const span = Math.round(seconds / 60);
	const peak = bitrate(top);
	const captionArgs = { minutes: span, seconds: seconds, peak_value: peak[0], peak_unit: peak[1] };
	const caption = span > 0
		? N_(span,
			'Download (solid) and upload (dashed), last %{minutes} minute · peak %{peak_value} %{peak_unit}',
			'Download (solid) and upload (dashed), last %{minutes} minutes · peak %{peak_value} %{peak_unit}').format(captionArgs)
		: N_(seconds,
			'Download (solid) and upload (dashed), last %{seconds} second · peak %{peak_value} %{peak_unit}',
			'Download (solid) and upload (dashed), last %{seconds} seconds · peak %{peak_value} %{peak_unit}').format(captionArgs);

	let svg = '<svg role="img" aria-label="' + escapeAttr(_('Traffic graph')) + '" viewBox="0 0 300 72" preserveAspectRatio="none">' +
		'<path class="g-grid" d="M0 24.5h300M0 47.5h300M0 71.5h300"/>';

	if (down)
		svg += '<path class="g-area" d="' + down + 'L300 72L0 72Z"/><path class="g-down" d="' + down + '"/>';

	if (up)
		svg += '<path class="g-up" d="' + up + '"/>';

	box.innerHTML = svg + '</svg>';
	box.appendChild(E('small', {}, [ down ? caption : _('Collecting data...') ]));

	return box;
}

function rateBox(label, bps) {
	const v = bitrate(bps);

	return E('div', { 'class': 'mwz-rate' }, [
		E('span', {}, [ label ]),
		E('b', {}, [ v[0], ' ', E('small', {}, [ v[1] ]) ])
	]);
}

function card(title, children, extra) {
	return E('section', { 'class': 'mwz-card', 'aria-label': title }, [
		E('div', { 'class': 'mwz-card-head' }, [ E('h3', {}, [ title ]) ].concat(extra || []))
	].concat(children));
}

function kv(rows) {
	const dl = E('dl', { 'class': 'mwz-kv' });

	rows.forEach(function(row) {
		if (row[1] == null || row[1] === '')
			return;

		dl.appendChild(E('dt', {}, [ row[0] ]));
		dl.appendChild(E('dd', {}, [ row[1] ]));
	});

	return dl;
}

function hasDefaultRoute(iface) {
	return (iface.route || []).some(function(r) { return r.target === '0.0.0.0' && r.mask === 0 });
}

function looksWan(name) {
	return /^(wan|wwan|modem|pppoe)/i.test(name) && !/6$/.test(name);
}

function findWans(data) {
	const seen = {};
	let wans = [];

	data.interfaces.forEach(function(iface) {
		const name = iface.interface;
		const dev = iface.device || iface.l3_device;

		if (name === 'loopback' || iface.proto === 'none' || iface.proto === 'dhcpv6')
			return;

		if (!(iface.up && hasDefaultRoute(iface)) && !looksWan(name))
			return;

		if (dev && seen[dev])
			return;

		if (dev)
			seen[dev] = true;

		wans.push(iface);
	});

	/* An access point or switch reaches the internet through its LAN and
	   leaves the WAN port unused. Without mwan3, a WAN that is down and has
	   no cable is left out when another interface already is the uplink. */
	const online = wans.some(function(w) { return w.up && hasDefaultRoute(w) });
	const mwan = data.mwan && Object.keys(data.mwan).length > 0;

	if (online && !mwan)
		wans = wans.filter(function(w) {
			const dev = data.netdevs[w.device || w.l3_device];
			return w.up || !(dev && dev.link && dev.link.carrier === false);
		});

	return wans;
}

/* Wi-Fi clients of this device's access points: MAC addresses in upper case */
function loadStations() {
	const now = Date.now();
	let names;

	if (apCache.at && now - apCache.at < 60000)
		names = Promise.resolve(apCache.names);
	else
		names = L.resolveDefault(callWireless(), {}).then(function(radios) {
			const list = [];

			Object.keys(radios || {}).forEach(function(r) {
				(radios[r].interfaces || []).forEach(function(i) {
					if (i.ifname && i.config && i.config.mode === 'ap')
						list.push(i.ifname);
				});
			});

			apCache.names = list;
			apCache.at = now;

			return list;
		});

	return names.then(function(list) {
		return Promise.all(list.map(function(ifname) {
			return L.resolveDefault(callAssoc(ifname), []);
		}));
	}).then(function(lists) {
		const macs = [];

		lists.forEach(function(stations) {
			(Array.isArray(stations) ? stations : []).forEach(function(s) {
				if (s && s.mac)
					macs.push(String(s.mac).toUpperCase());
			});
		});

		return macs;
	});
}

/* DHCP clients and Wi-Fi clients, each device counted once */
function countDevices(data) {
	const seen = {};
	let n = 0;

	(data.leases.dhcp_leases || []).forEach(function(l) {
		const mac = l.macaddr ? String(l.macaddr).toUpperCase() : null;

		if (mac && seen[mac])
			return;

		if (mac)
			seen[mac] = true;

		n++;
	});

	(data.stations || []).forEach(function(mac) {
		if (!seen[mac]) {
			seen[mac] = true;
			n++;
		}
	});

	return n;
}

function loadHistory(dev, netdevs) {
	return L.resolveDefault(callRealtime('interface', dev), []).then(function(samples) {
		const own = ownHistory[dev] || (ownHistory[dev] = []);
		const last = own.length ? own[own.length - 1][0] : 0;

		if (Array.isArray(samples) && samples.length > 2) {
			/* luci-bwc only keeps about a minute, so newer samples are
			   appended to what this page has already seen */
			samples.forEach(function(s) { if (s[0] > last) own.push(s) });
		}
		else {
			/* no luci-bwc data: build the history from the device counters */
			const stats = netdevs[dev] && netdevs[dev].stats;
			const now = Date.now() / 1000;

			if (stats && now > last)
				own.push([ now, stats.rx_bytes, 0, stats.tx_bytes, 0 ]);
		}

		while (own.length > 1 && own[own.length - 1][0] - own[0][0] > WINDOW)
			own.shift();

		return own;
	});
}

function loadAll() {
	return Promise.all([
		L.resolveDefault(callInterfaces(), []),
		L.resolveDefault(callNetDevices(), {}),
		L.resolveDefault(callLeases(), {}),
		L.resolveDefault(callBoard(), {}),
		L.resolveDefault(callInfo(), {}),
		L.resolveDefault(callPorts(), []),
		L.resolveDefault(callMounts(), []),
		L.resolveDefault(callMwan('policies'), {}),
		L.resolveDefault(fs.read('/sys/class/thermal/thermal_zone0/temp'), null),
		loadStations().catch(function() { return [] })
	]).then(function(d) {
		const data = {
			interfaces: d[0], netdevs: d[1], leases: d[2], board: d[3], info: d[4],
			ports: d[5], mounts: d[6], mwan: d[7], temp: d[8], stations: d[9]
		};

		data.wans = findWans(data);

		return Promise.all(data.wans.map(function(wan) {
			const dev = wan.device || wan.l3_device;
			return dev ? loadHistory(dev, data.netdevs) : Promise.resolve([]);
		})).then(function(histories) {
			data.histories = histories;
			return data;
		});
	});
}

function gradedHeadline(text) {
	const h = E('h1', { 'class': 'mwz-headline' });
	let target = h;

	String(text).split(/(<em>|<\/em>)/).forEach(function(part) {
		if (part == '<em>') {
			target = E('span', { 'class': 'grad' });
			h.appendChild(target);
		}
		else if (part == '</em>') {
			target = h;
		}
		else if (part != '') {
			target.appendChild(document.createTextNode(part));
		}
	});

	return h;
}

function renderHeadline(data) {
	const total = data.wans.length;
	const online = data.wans.filter(function(w) { return w.up }).length;
	const devices = countDevices(data);
	const args = { total: total, online: online, devices: devices };
	let text;

	if (total == 0)
		text = N_(devices,
			'No uplink <em>configured,</em> %{devices} device <em>connected.</em>',
			'No uplink <em>configured,</em> %{devices} devices <em>connected.</em>').format(args);
	else if (online == total && total == 1)
		text = N_(devices,
			'Uplink <em>online,</em> %{devices} device <em>connected.</em>',
			'Uplink <em>online,</em> %{devices} devices <em>connected.</em>').format(args);
	else if (online == total && total == 2)
		text = N_(devices,
			'Both uplinks <em>online,</em> %{devices} device <em>connected.</em>',
			'Both uplinks <em>online,</em> %{devices} devices <em>connected.</em>').format(args);
	else if (online == total)
		text = N_(devices,
			'All %{total} uplinks <em>online,</em> %{devices} device <em>connected.</em>',
			'All %{total} uplinks <em>online,</em> %{devices} devices <em>connected.</em>').format(args);
	else if (total == 1)
		text = N_(devices,
			'Uplink <em>offline,</em> %{devices} device <em>connected.</em>',
			'Uplink <em>offline,</em> %{devices} devices <em>connected.</em>').format(args);
	else
		text = N_(devices,
			'%{online} of %{total} uplinks <em>online,</em> %{devices} device <em>connected.</em>',
			'%{online} of %{total} uplinks <em>online,</em> %{devices} devices <em>connected.</em>').format(args);

	return gradedHeadline(text);
}

function renderWans(data) {
	if (!data.wans.length)
		return null;

	const chips = [];
	const policies = data.mwan && data.mwan.policies && data.mwan.policies.ipv4 || {};

	Object.keys(policies).slice(0, 3).forEach(function(name) {
		const members = (policies[name] || []).filter(function(m) { return m.percent > 0 });

		if (members.length)
			chips.push(E('span', { 'class': 'mwz-chip' }, [
				name + ' · ' + members.map(function(m) { return '%s %d%%'.format(m.interface, m.percent) }).join(' / ')
			]));
	});

	const rows = data.wans.map(function(wan, i) {
		const series = rates(data.histories[i] || []);
		const dev = wan.device || wan.l3_device || '?';
		const meta = [ PROTO[wan.proto] || String(wan.proto || '').toUpperCase(), dev ];

		if (wan.up)
			meta.push(_('up %s').format(duration(wan.uptime)));

		return E('div', { 'class': 'mwz-wan' }, [
			E('div', { 'class': 'mwz-wan-id' }, [
				E('div', { 'class': 'mwz-wan-name' }, [
					wan.interface,
					E('span', { 'class': 'mwz-badge' + (wan.up ? '' : ' off') }, [ wan.up ? _('Online') : _('Offline') ])
				]),
				E('span', { 'class': 'mwz-meta' }, [ meta.join(' · ') ])
			]),
			graph(series, COLORS[i % COLORS.length]),
			E('div', { 'class': 'mwz-rates' }, [
				rateBox(_('Download'), recent(series.down)),
				rateBox(_('Upload'), recent(series.up))
			])
		]);
	});

	return card(data.wans.length > 1 ? _('MultiWAN') : _('Internet'), rows,
		chips.length ? [ E('div', { 'class': 'mwz-chips' }, chips) ] : []);
}

function renderSystem(data) {
	const rel = data.board.release || {};
	const load = (data.info.load || []).map(function(v) { return (v / 65536).toFixed(2) }).join(' · ');
	const temp = data.temp != null && Number(data.temp) > 0 ? (Number(data.temp) / 1000).toFixed(1) + ' °C' : null;

	return card(_('System'), [
		E('div', { 'class': 'mwz-big' }, [ E('span', {}, [ _('Uptime') ]), E('b', {}, [ duration(data.info.uptime) ]) ]),
		kv([
			[ _('Model'), data.board.model ],
			[ _('Firmware'), [ rel.distribution, rel.version ].filter(Boolean).join(' ') ],
			[ _('Kernel'), data.board.kernel ],
			[ _('Load'), load ],
			[ _('Temperature'), temp ]
		])
	]);
}

function renderMemory(data) {
	const mem = data.info.memory || {};
	const total = Number(mem.total) || 0;
	const avail = mem.available != null ? Number(mem.available) : (Number(mem.free) || 0) + (Number(mem.buffered) || 0);
	const pct = total > 0 ? Math.round(100 * (total - avail) / total) : 0;
	const seen = {};

	const mounts = (data.mounts || []).filter(function(m) {
		if (PSEUDO_FS[m.device] || !(m.size > 0) || /^\/(dev|run|tmp|sys|proc)(\/|$)/.test(m.mount) || seen[m.device])
			return false;

		seen[m.device] = true;
		return true;
	}).sort(function(a, b) {
		return (b.mount === '/') - (a.mount === '/') || b.size - a.size;
	}).slice(0, 3);

	const rows = mounts.map(function(m) {
		return [ m.mount === '/' ? _('Root (/)') : m.mount, _('%s of %s').format(size(m.size - m.free), size(m.size)) ];
	});

	if (data.info.swap && data.info.swap.total > 0)
		rows.push([ _('Swap'), _('%s of %s').format(size(data.info.swap.total - data.info.swap.free), size(data.info.swap.total)) ]);

	return card(_('Memory and storage'), [
		E('div', { 'class': 'mwz-big' }, [
			E('span', {}, [ _('Memory in use') ]),
			E('b', {}, [ pct + '% ', E('small', {}, [ _('of %s').format(size(total)) ]) ])
		]),
		E('div', { 'class': 'mwz-bar', 'aria-hidden': 'true' }, [ E('div', { 'style': 'width:' + pct + '%' }) ]),
		kv(rows)
	]);
}

const PORT_ICON = '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
	'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16v9h-3v3H7v-3H4zM8 6v3M12 6v3M16 6v3"/></svg>';

function renderPorts(data) {
	let ports = (data.ports || []).slice();

	if (!ports.length)
		ports = Object.keys(data.netdevs).filter(function(n) {
			return /^(eth|lan|wan|sfp)\d*$/.test(n);
		}).sort().map(function(n) { return { device: n, role: '' } });

	if (!ports.length)
		return null;

	const wanByDev = {};

	data.wans.forEach(function(w) { if (w.device) wanByDev[w.device] = w.interface });

	ports.sort(function(a, b) { return a.device < b.device ? -1 : (a.device > b.device ? 1 : 0) });

	return card(_('Ports'), ports.slice(0, 8).map(function(p) {
		const speed = linkSpeed(data.netdevs[p.device]);
		const ico = E('span', { 'class': 'mwz-port-ico' });
		const role = wanByDev[p.device] ? 'WAN · ' + wanByDev[p.device] : (p.role == 'unknown' ? _('Unknown') : String(p.role || '').toUpperCase());

		ico.innerHTML = PORT_ICON;

		return E('div', { 'class': 'mwz-port' + (speed ? '' : ' down') }, [
			ico,
			E('div', { 'class': 'mwz-port-id' }, [ E('b', {}, [ p.device ]), E('span', { 'class': 'mwz-meta' }, [ role ]) ]),
			E('b', {}, [ speed || _('No link') ])
		]);
	}));
}

function renderNetworks(data) {
	const wanNames = {};

	/* a LAN that is also the uplink (access point, switch) stays listed */
	data.wans.forEach(function(w) {
		if (looksWan(w.interface) || w.proto !== 'static')
			wanNames[w.interface] = true;
	});

	const nets = data.interfaces.filter(function(i) {
		return i.interface !== 'loopback' && !wanNames[i.interface] && (i['ipv4-address'] || []).length;
	});

	if (!nets.length)
		return null;

	const tbody = E('tbody');

	nets.slice(0, 8).forEach(function(i) {
		const a = i['ipv4-address'][0];

		tbody.appendChild(E('tr', {}, [
			E('td', {}, [ i.interface ]),
			E('td', {}, [ i.device || i.l3_device || '-' ]),
			E('td', {}, [ '%s/%d'.format(a.address, a.mask) ]),
			E('td', {}, [ i.up ? duration(i.uptime) : _('Down') ])
		]));
	});

	return card(_('Networks'), [
		E('div', { 'class': 'mwz-scroll' }, [
			E('table', { 'class': 'mwz-table' }, [
				E('thead', {}, [ E('tr', {}, [
					E('th', {}, [ _('Network') ]), E('th', {}, [ _('Device') ]),
					E('th', {}, [ _('Address') ]), E('th', {}, [ _('Uptime') ])
				]) ]),
				tbody
			])
		])
	], [ E('a', { 'class': 'mwz-pillbtn', 'href': L.url('admin/network/network') }, [ _('Manage interfaces') ]) ]);
}

function render(data) {
	const grid = E('div', { 'class': 'mwz-grid' }, [
		renderSystem(data), renderMemory(data), renderPorts(data)
	].filter(Boolean));

	return [ renderHeadline(data), renderWans(data), grid, renderNetworks(data) ].filter(Boolean);
}

return baseclass.extend({
	__init__() {
		const view = document.querySelector('#view');

		if (!view || document.querySelector('.mwz-dash'))
			return;

		const dash = E('div', { 'class': 'mwz-dash' });

		view.parentNode.insertBefore(dash, view);

		/* the stock page title ("Status") is replaced by the headline */
		const title = dash.previousElementSibling;

		if (title && title.tagName == 'H2')
			title.style.display = 'none';

		const refresh = function() {
			return loadAll().then(function(data) {
				dom.content(dash, render(data));
			}).catch(function() {});
		};

		refresh();
		poll.add(refresh, 3);
	}
});
