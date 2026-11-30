"""Interface collection contract; the rolling window is exercised in test_daemon.py."""
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
RPC = (ROOT / 'root/usr/libexec/rpcd/luci.airoha_flowsense').read_text()


class OptimizationContracts(unittest.TestCase):
    def test_interface_index_is_read_once_per_interface(self):
        getter = RPC[RPC.index('get_interfaces()'):RPC.index('get_jitter()')]
        self.assertEqual(getter.count('interface_read "$dev/ifindex" uint'), 1)
        self.assertNotIn('$(fs_read', getter)
        self.assertNotIn('$(fs_counter_read', getter)


if __name__ == '__main__':
    unittest.main()
