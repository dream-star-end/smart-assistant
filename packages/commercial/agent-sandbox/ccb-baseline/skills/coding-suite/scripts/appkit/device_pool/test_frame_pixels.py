"""Same content must produce the same verdict for all PNG row predictors."""
import struct
import sys
import unittest
import zlib
from pathlib import Path
import avd
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))


def fixture(filters=(0,),channels=4,shape='block',alpha=255):
    def chunk(key,buf):
        return struct.pack('>I',len(buf))+key+buf+struct.pack('>I',zlib.crc32(key+buf))
    w=h=100
    rows=bytearray()
    prev=bytes(w*channels)
    for y in range(h):
        kind=filters[y%len(filters)]
        varied=shape=='block' and 28<=y<68 or shape=='thin' and 40<=y<43
        # System bars deliberately contain detail; a few noisy rows must not pass.
        ink=bytes([28,52,149,alpha][:channels])
        color=bytes([235,241,199,alpha][:channels])
        row=color*25+(ink if varied or y<10 or y>=90 else color)*50+color*25
        rows.append(kind)
        for i,value in enumerate(row):
            left=row[i-channels] if i>=channels else 0
            above=prev[i]
            diag=prev[i-channels] if i>=channels else 0
            p=left+above-diag
            pick=min((left,above,diag),key=lambda x:abs(x-p))
            predicted=(0,left,above,(left+above)//2,pick)[kind]
            rows.append((value-predicted)%256)
        prev=row
    data=zlib.compress(rows)
    return (b'\x89PNG\r\n\x1a\n'
            +chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,6 if channels==4 else 2,0,0,0))
            +chunk(b'IDAT',data[:30])+chunk(b'IDAT',data[30:])+chunk(b'IEND',b''))


class FirstFrameContent(unittest.TestCase):
    def test_same_rendered_pixels_all_filters(self):
        for channels in (3,4):
            for filters in ((0,),(1,),(2,),(3,),(4,),(0,2,4,1,3)):
                with self.subTest(channels=channels,filters=filters):
                    self.assertTrue(avd._has_content(fixture(filters,channels)))

    def test_no_hidden_detail_and_no_filter_artifacts(self):
        self.assertFalse(avd._has_content(fixture(alpha=0)))
        for shape in ('blank','thin'):
            for filters in ((0,), (2,), (4,), (2,0,1,3,4)):
                with self.subTest(shape=shape,filters=filters):
                    self.assertFalse(avd._has_content(fixture(filters,shape=shape)))

    def test_corrupt_chunk_never_accepted(self):
        bad=bytearray(fixture())
        bad[44]^=1
        with self.assertRaises(avd._Stop) as ctx:
            avd._has_content(bytes(bad))
        self.assertEqual(ctx.exception.code,'avd_capture_format')
