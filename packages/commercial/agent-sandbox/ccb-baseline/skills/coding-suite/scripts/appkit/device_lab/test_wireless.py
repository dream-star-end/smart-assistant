"""Synthetic transport only. No SDK, LAN traffic or secrets."""
from unittest import TestCase
from unittest.mock import Mock, call
from wireless import endpoint, pair, connection, WirelessError

ADDR = '192.168.1.50:37451'
CONNECTED = ('connected to ' + ADDR + '\n').encode()
READY = {ADDR: 'ready', 'unrelated': 'ready'}


class WirelessTests(TestCase):
    def test_local_device_only(self):
        for value in ['10.0.0.1:1', '172.16.99.20:65535', '172.31.0.1:443', ADDR]:
            self.assertEqual(endpoint(value), value)
        for value in [None, 5555, '', 'localhost:22', 'example.org:443', '127.0.0.1:80',
                      '172.15.3.3:80', '172.32.3.3:80', '192.167.3.3:5555', '169.254.1.2:1',
                      '100.64.1.1:1', '8.8.8.8:80', '1.1.1.1:53', '224.0.0.1:22',
                      '192.168.0.255:5555', '10.0.0.0:5555', '255.255.255.255:42',
                      '0.0.0.0:80', '10.0.0.1', '10.0.0.1:0', '10.0.0.1:65536', '10.0.0.1:012',
                      '010.0.0.1:22', '10.0.256.1:22', '10.0.1:22', '10.0.0.1:２２', '[::1]:22',
                      ' 10.0.0.1:22', ADDR+';id', ADDR+'\n', ADDR+'/path','-s',ADDR+':3']:
            with self.subTest(value=value), self.assertRaises(WirelessError):
                endpoint(value)

    def test_pair_stdin_and_success_exactly_once(self):
        run = Mock(return_value=f'Enter pairing code: Successfully paired to {ADDR} [guid=adb-device]\r\n'.encode())
        pair(run, ADDR, '045912')
        run.assert_called_once_with(['pair', ADDR], timeout=30, input_bytes=b'045912\n')

    def test_bad_pair_cannot_leak_or_retry(self):
        for reply in [b'failure', b'Successfully paired to 10.1.2.3:5555',
                      b'Failed: Successfully paired but server returned unknown response=', b'echo 045912']:
            run = Mock(return_value=reply)
            with self.assertRaises(WirelessError) as err:
                pair(run, ADDR, '045912')
            self.assertNotIn('045912', str(err.exception))
            run.assert_called_once()
        run = Mock(side_effect=RuntimeError('045912'))
        with self.assertRaises(WirelessError) as err:
            pair(run, ADDR, '045912')
        run.assert_called_once()
        self.assertNotIn('045912', str(err.exception))

    def test_invalid_code_or_target_never_runs(self):
        run = Mock()
        for value in [None, 123456, '１２３４５６', '00000', '000000\n', '1234567', 'test!!']:
            with self.assertRaises(WirelessError):
                pair(run, ADDR, value)
        for os, addr in [('ios', ADDR), ('android','10.1.2.3'), ('harmony','host:2')]:
            with self.assertRaises(WirelessError), connection(os,run,run,addr):
                self.fail('must not yield')
        run.assert_not_called()

    def test_preexisting_transports_never_modified(self):
        run = Mock()
        with connection('android',run,Mock(return_value=READY),ADDR) as serial:
            self.assertEqual(serial,ADDR)
        for state in ['offline','unauthorized']:
            with self.assertRaises(WirelessError), connection('harmony',run,Mock(return_value={ADDR:state}),ADDR):
                self.fail('must not yield')
        run.assert_not_called()

    def test_concurrent_connect_response_never_disconnected(self):
        for target, reply in [('android', ('already connected to '+ADDR).encode()),
                              ('harmony', b'[Info]Target is connected, repeat operation.\r\n')]:
            run = Mock(return_value=reply)
            with connection(target,run,Mock(side_effect=[{}, READY]),ADDR) as serial:
                self.assertEqual(serial,ADDR)
            run.assert_called_once()

    def test_only_own_transport_disconnected(self):
        for target, reply, start, stop in [
                ('android',CONNECTED,['connect',ADDR],['disconnect',ADDR]),
                ('harmony',b'Connect OK.\n',['tconn',ADDR],['tconn',ADDR,'-remove'])]:
            run = Mock(return_value=reply)
            other = {'other':'ready'}
            devices = Mock(side_effect=[other, READY, other])
            with self.assertRaises(KeyboardInterrupt), connection(target,run,devices,ADDR) as serial:
                self.assertEqual(serial, ADDR)
                raise KeyboardInterrupt
            self.assertEqual(run.call_args_list, [call(start,timeout=20),call(stop,timeout=10)])

    def test_ambiguous_response_never_disconnects(self):
        for response in [b'', b'connected to 192.168.1.50:1234', b'connected to '+ADDR.encode()+b'\nERROR',
                         b'unable to connect', RuntimeError('device details')]:
            run = Mock(side_effect=[response])
            with self.assertRaises(WirelessError), connection('android',run,Mock(return_value={}),ADDR):
                self.fail('must not yield')
            run.assert_called_once_with(['connect', ADDR], timeout=20)

    def test_new_transport_not_ready_is_released(self):
        for state in [{'other':'ready'}, {ADDR:'unauthorized'}, {ADDR:'offline'}]:
            run = Mock(return_value=CONNECTED)
            devices = Mock(side_effect=[{}, state, {}])
            with self.assertRaises(WirelessError), connection('android',run,devices,ADDR):
                self.fail('must not yield')
            self.assertEqual(run.call_args_list[1],call(['disconnect',ADDR],timeout=10))

    def test_disconnect_failure_visible_without_leak(self):
        run = Mock(side_effect=[b'Connect OK',RuntimeError('private details')])
        with self.assertRaises(WirelessError) as err, connection('harmony',run,Mock(side_effect=[{},READY]),ADDR):
            pass
        self.assertNotIn('private details',str(err.exception))
        run.assert_called_with(['tconn',ADDR,'-remove'], timeout=10)
        run = Mock(return_value=CONNECTED)
        with self.assertRaises(WirelessError), connection('android',run,Mock(side_effect=[{},READY,READY]),ADDR):
            pass
