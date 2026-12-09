"""URLTest uint16 contract through the complete production ucode generator."""
import unittest

from client_generator_fixture import ClientGenerator


class URLTestOptions(unittest.TestCase):
    def configure(self, fixture):
        fixture.sections['config'].update(main_node='urltest', main_urltest_nodes=['node1'])

    def test_urltest_routing_does_not_require_clash_api(self):
        with ClientGenerator() as fixture:
            self.configure(fixture)
            fixture.sections['route_test'] = {'.type': 'domain_route', 'node': 'urltest',
                'urltest_nodes': ['node1'], 'domain_list': 'group.test'}
            with_api = fixture.generate()
            without_api = fixture.generate(with_clash_api=False)
            self.assertEqual(sum(o['type'] == 'urltest' for o in with_api['outbounds']), 2)
            self.assertIn('clash_api', with_api['experimental'])
            self.assertNotIn('clash_api', without_api['experimental'])
            self.assertEqual(without_api['outbounds'], with_api['outbounds'])
            self.assertEqual(without_api['route'], with_api['route'])
            self.assertEqual(without_api['dns'], with_api['dns'])
            self.assertEqual(without_api['experimental']['cache_file'],
                             with_api['experimental']['cache_file'])

    def test_tolerance_rejects_non_uint16_values(self):
        with ClientGenerator() as fixture:
            self.configure(fixture)
            for value in ['-1', '65536', '99999', '999999999999999999999999999999999999',
                          '1.5', '1e3', 'NaN', 'Infinity', ' 60', '60ms', '000060']:
                with self.subTest(value=value):
                    fixture.sections['config']['main_urltest_tolerance'] = value
                    with self.assertRaisesRegex(AssertionError, 'tolerance must be an integer from 0 to 65535'):
                        fixture.generate()

    def test_tolerance_boundaries_and_preserved_interval(self):
        with ClientGenerator() as fixture:
            self.configure(fixture)
            for value, expected in [(None, 60), ('', 60), ('0', 0), ('1', 1),
                                    ('00060', 60), ('65535', 65535)]:
                with self.subTest(value=value):
                    fixture.sections['config']['main_urltest_tolerance'] = value
                    config = fixture.generate()
                    outbound = next(o for o in config['outbounds'] if o['type'] == 'urltest')
                    self.assertEqual(outbound['interval'], '120s')
                    self.assertEqual(outbound['tolerance'], expected, 'zero is an explicit valid tolerance')
            fixture.sections['config'].update(main_urltest_interval='3600', main_urltest_tolerance='12')
            outbound = next(o for o in fixture.generate()['outbounds'] if o['type'] == 'urltest')
            self.assertEqual(outbound['interval'], '3600s')
            self.assertEqual(outbound['idle_timeout'], '7200s')
            self.assertEqual(outbound['tolerance'], 12)

    def test_interval_rejects_nonpositive_and_noninteger_values(self):
        with ClientGenerator() as fixture:
            self.configure(fixture)
            for value in ['0', '-1', '1.5', 'NaN', '60s']:
                with self.subTest(value=value):
                    fixture.sections['config']['main_urltest_interval'] = value
                    with self.assertRaisesRegex(AssertionError, 'interval must be a positive integer'):
                        fixture.generate()


if __name__ == '__main__':
    unittest.main()
