"""Real ucode/full-generator regression; platform boundaries are fixtures."""
import unittest

from client_generator_fixture import ClientGenerator


class ClientRouting(unittest.TestCase):
    def test_fixed_main_does_not_scan_nodes(self):
        with ClientGenerator() as fixture:
            fixture.sections['unused'] = dict(fixture.sections['node1'], address='192.0.2.11')
            config = fixture.generate(forbid_node_scan=True)
            main = next(o for o in config['outbounds'] if o['tag'] == 'main-out')
            self.assertEqual(main['server'], '192.0.2.10')

    def test_common_ports_follow_package_and_keep_explicit_list(self):
        for custom in (None, '80,17443'):
            with self.subTest(custom=custom), ClientGenerator() as fixture:
                fixture.sections['config']['routing_port'] = 'common'
                if custom:
                    fixture.sections['infra']['common_port'] = custom
                rules = fixture.generate()['route']['rules']
                ports = next(r['port'] for r in rules if r.get('invert') and 'port' in r)
                if custom:
                    self.assertEqual(ports, [80, 17443])
                else:
                    self.assertEqual(len(ports), 39)
                    self.assertIn(8883, ports)

    def test_tailscale_exit_uses_configured_routing_and_keeps_private_routes(self):
        for mode in ('global', 'bypass_mainland_china'):
            for advertise, subnets in [('0', ['192.0.2.0/24']), ('1', []),
                                       ('1', ['192.0.2.0/24', '2001:db8:1::/48'])]:
                with self.subTest(mode=mode, advertise=advertise, subnets=subnets), ClientGenerator() as fixture:
                    fixture.sections['config'].update(routing_mode=mode, ipv6_support='1')
                    fixture.sections['tailscale'] = {
                        '.type': 'tailscale', 'enabled': '1', 'advertise_exit_node': advertise,
                        'advertise_routes': subnets
                    }
                    config = fixture.generate()
                    rules = config['route']['rules']
                    inbound = [r for r in rules if r.get('inbound') == 'tailscale-out']
                    direct = {'inbound': 'tailscale-out', 'action': 'route', 'outbound': 'direct-out'}
                    if advertise == '1':
                        direct['ip_is_private'] = True
                        if subnets:
                            direct['ip_cidr'] = subnets
                        hijack = {'inbound': 'tailscale-out', 'action': 'hijack-dns',
                                  'network': ['tcp', 'udp'], 'port': 53}
                        self.assertEqual(inbound, [direct, hijack])
                        self.assertLess(rules.index(direct), rules.index(hijack))
                        self.assertLess(next(i for i, r in enumerate(rules) if r.get('preferred_by') == 'tailscale-out'),
                                        rules.index(hijack))
                    else:
                        self.assertEqual(inbound, [direct])
                    self.assertEqual(config['route']['final'], 'main-out')
                    self.assertTrue(any(r.get('preferred_by') == 'tailscale-dns' for r in config['dns']['rules']))
                    self.assertEqual(any(r.get('rule_set') == 'geoip-cn' for r in rules),
                                     mode == 'bypass_mainland_china')

    def test_list_mode_has_normal_path_direct_fallback(self):
        with ClientGenerator() as fixture:
            fixture.sections['control'].update({
                'lan_whitelist_mode': '1',
                'lan_auto_proxy_ipv4_ips': ['192.168.1.10'],
                'lan_proxy_mac_addrs': ['02:00:00:00:00:11'],
            })
            config = fixture.generate()
            rules = config['route']['rules']
            bypass = next(r for r in rules if r.get('action') == 'bypass')
            expected = {**bypass['rules'][0], 'action': 'route', 'outbound': 'direct-out'}
            sniff_index = rules.index({'action': 'sniff'})
            self.assertEqual(rules[sniff_index + 1], expected)
            self.assertEqual(expected['rules'][0], {'inbound': 'tun-in'})
            self.assertTrue(expected['rules'][1]['invert'])
            self.assertEqual(config['route']['final'], 'main-out')

    def test_rule_proxy_list_uses_guarded_mainland_bypass(self):
        with ClientGenerator() as fixture:
            fixture.sections['control'].update({
                'lan_whitelist_mode': '1',
                'lan_auto_proxy_ipv4_ips': ['192.168.1.10'],
                'lan_auto_proxy_mac_addrs': ['02:00:00:00:00:10'],
            })
            config = fixture.generate()
            tun = next(i for i in config['inbounds'] if i['type'] == 'tun')
            self.assertNotIn('route_exclude_address_set', tun)
            self.assertTrue(any(r.get('action') == 'bypass' and
                r['rules'][0].get('rules', []) == [{'inbound': 'tun-in'}, {'rule_set': 'geoip-cn'}]
                for r in config['route']['rules']))

    def test_list_fallback_matches_ip_mac_and_empty_lists(self):
        cases = [({}, {'inbound': 'tun-in'}),
                 ({'lan_auto_proxy_ipv4_ips': ['192.168.1.10']}, {
                     'type': 'logical', 'mode': 'and', 'rules': [
                         {'inbound': 'tun-in'},
                         {'source_ip_cidr': ['192.168.1.10/32'], 'invert': True}]}),
                 ({'lan_proxy_mac_addrs': ['02:00:00:00:00:11']}, {
                     'type': 'logical', 'mode': 'and', 'rules': [
                         {'inbound': 'tun-in'},
                         {'source_mac_address': ['02:00:00:00:00:11'], 'invert': True}]})]
        for options, match in cases:
            with self.subTest(options=options), ClientGenerator() as fixture:
                fixture.sections['control'].update({'lan_whitelist_mode': '1', **options})
                rules = fixture.generate()['route']['rules']
                self.assertIn({'type': 'logical', 'mode': 'and', 'rules': [match,
                    {'source_ip_cidr': ['172.19.0.1/30'], 'invert': True}], 'action': 'bypass'}, rules)
                self.assertEqual(rules[rules.index({'action': 'sniff'}) + 1], {
                    **match, 'action': 'route', 'outbound': 'direct-out'})

    def test_non_list_modes_do_not_gain_unlisted_fallback(self):
        for mode, flag in [('global', '1'), ('bypass_mainland_china', '0')]:
            with self.subTest(mode=mode), ClientGenerator() as fixture:
                fixture.sections['config']['routing_mode'] = mode
                fixture.sections['control']['lan_whitelist_mode'] = flag
                rules = fixture.generate()['route']['rules']
                self.assertEqual(rules[rules.index({'action': 'sniff'}) + 1], {
                    'ip_is_private': True, 'action': 'route', 'outbound': 'direct-out'})

    def test_forced_proxy_targets_never_use_route_exclusion(self):
        for option, value in [('lan_proxy_ipv4_ips', '192.168.1.20'),
                              ('lan_proxy_mac_addrs', '02:00:00:00:00:20'),
                              ('wan_proxy_ipv4_ips', '1.2.3.0/24'),
                              ('wan_proxy_ipv6_ips', '2001:db8::/32')]:
            with self.subTest(option=option), ClientGenerator() as fixture:
                fixture.sections['config']['ipv6_support'] = '1'
                fixture.sections['control'].update({'lan_whitelist_mode': '1', option: [value]})
                config = fixture.generate()
                tun = next(i for i in config['inbounds'] if i['type'] == 'tun')
                self.assertNotIn('route_exclude_address_set', tun)
        with ClientGenerator() as fixture:
            config = fixture.generate(domains={'proxy': 'example.com\n'})
            tun = next(i for i in config['inbounds'] if i['type'] == 'tun')
            self.assertNotIn('route_exclude_address_set', tun)

    def test_wan_ipv6_controls_are_only_active_with_ipv6_enabled(self):
        def cidrs(rule):
            return rule.get('ip_cidr', []) + [cidr for child in rule.get('rules', []) for cidr in cidrs(child)]

        with ClientGenerator() as fixture:
            control = fixture.sections['control']
            targets = {
                'direct': ('192.0.2.25', '2001:db8:25::/48', 'bypass', 'direct-out'),
                'proxy': ('198.51.100.35', '2001:db8:35::/48', 'route', 'main-out'),
            }
            for name, (ip4, ip6, _, _) in targets.items():
                control[f'wan_{name}_ipv4_ips'] = [ip4]
                control[f'wan_{name}_ipv6_ips'] = [ip6]

            for switch in ('1', '0', '1'):
                fixture.sections['config']['ipv6_support'] = switch
                rules = fixture.generate()['route']['rules']
                before, after = rules[:rules.index({'action': 'sniff'})], rules[rules.index({'action': 'sniff'}) + 1:]
                for name, (ip4, ip6, action, outbound) in targets.items():
                    with self.subTest(switch=switch, target=name):
                        expected = [ip4 + '/32'] + ([ip6] if switch == '1' else [])
                        pre_rule, = (r for r in before if ip4 + '/32' in cidrs(r))
                        normal_rule, = (r for r in after if ip4 + '/32' in cidrs(r))
                        self.assertEqual(pre_rule['action'], action)
                        self.assertEqual(cidrs(pre_rule), expected)
                        self.assertEqual(normal_rule, {'ip_cidr': expected, 'action': 'route', 'outbound': outbound})
                        self.assertEqual(control[f'wan_{name}_ipv6_ips'], [ip6])

    def test_existing_ipv6_and_cache_policy_preserved(self):
        for mode in ('global', 'bypass_mainland_china'):
            for ipv6 in ('0', '1'):
                for main in ('node1', 'urltest'):
                    with self.subTest(mode=mode, ipv6=ipv6, main=main), ClientGenerator() as fixture:
                        fixture.sections['config'].update({
                            'routing_mode': mode, 'ipv6_support': ipv6, 'main_node': main,
                            'main_urltest_nodes': ['node1']})
                        config = fixture.generate()
                        tun = next(i for i in config['inbounds'] if i['type'] == 'tun')
                        self.assertEqual(tun['address'], ['172.19.0.1/30'] + (
                            ['fdfe:dcba:9876::1/126'] if ipv6 == '1' else []))
                        self.assertEqual(config['dns'].get('strategy'), 'ipv4_only' if ipv6 == '0' else None)
                        experimental = config.get('experimental', {})
                        self.assertEqual('cache_file' in experimental, mode == 'bypass_mainland_china')
                        self.assertEqual('clash_api' in experimental, main == 'urltest')


if __name__ == '__main__':
    unittest.main()
