"""Negative checks for the optional one-way video peer. No external connections."""
from unittest import TestCase
from unittest.mock import patch
from rtc_bridge import clean_offer,Sender

OFFER='\r\n'.join(['v=0','o=- 0 0 IN IP4 127.0.0.1','s=-','t=0 0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96','c=IN IP4 0.0.0.0','a=recvonly',
    'a=fingerprint:sha-256 '+':'.join(['AB']*32),'a=rtpmap:96 VP8/90000',''])


class Signaling(TestCase):
    def test_video_receive_only_without_remote_address(self):
        self.assertEqual(clean_offer(OFFER),OFFER)
        for extra in ['a=candidate:1 1 udp 1 192.0.2.1 9 typ host','a=sendrecv',
                      'm=audio 9 UDP/TLS/RTP/SAVPF 111','a=ice-lite','a=sctp-port:5000',
                      'a=remote-candidates:1 127.0.0.1 9999','c=IN IP4 192.0.2.1']:
            with self.assertRaises(ValueError):
                clean_offer(OFFER+extra+'\r\n')
        for bad in [OFFER.replace('recvonly','sendonly'),OFFER.replace('VP8','X'),None,'x'*40000]:
            with self.assertRaises(ValueError):
                clean_offer(bad)

    def test_no_start_without_grant(self):
        s=Sender('http://127.0.0.1:8876')
        with patch('rtc_bridge.subprocess.Popen') as start:
            for data in [{'peer':'bad','offer':OFFER},{'peer':'a'*32,'offer':'bad'},
                         {'peer':'b'*32,'offer':OFFER,'url':'no'}]:
                self.assertEqual(s.request(data)[0],400)
            s.release(final=True)
            self.assertEqual(s.request({'peer':'d'*32,'offer':OFFER})[0],409)
            start.assert_not_called()
