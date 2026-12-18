"""Test decoded Android screenshot pixels, not PNG compression residuals."""
import zlib


class BadFrame(ValueError):
    pass


def _unfilter(kind,row,prev,bpp):
    if kind==0:
        return row
    if kind in (2,4) and row.count(0)==len(row):
        # Up and Paeth predict the previous row exactly when it is repeated.
        return prev
    if kind==2:  # Up
        return bytes((a+b)&255 for a,b in zip(row,prev))
    if kind not in (1,3,4):
        raise BadFrame()
    out=bytearray(row)
    for i,value in enumerate(row):
        left=out[i-bpp] if i>=bpp else 0
        if kind==1:  # Sub
            predictor=left
        elif kind==3:  # Average
            predictor=(left+prev[i])//2
        else:  # Paeth; break ties left, above, diagonal in that order.
            above=prev[i]
            diagonal=prev[i-bpp] if i>=bpp else 0
            a=abs(above-diagonal)
            b=abs(left-diagonal)
            c=abs(left+above-2*diagonal)
            predictor=left if a<=b and a<=c else above if b<=c else diagonal
        out[i]=(value+predictor)&255
    return out


def _visible_rows(rows,w,h,bpp):
    # Decode from row 0: even excluded system bars can be predictors.
    # A fully blank app surface must not pass on invisible alpha or one line.
    stride=w*bpp+1
    prev=bytes(stride-1)
    left=(w//10+1)*bpp
    right=(w-w//10)*bpp
    varied=0
    for y in range(h):
        off=y*stride
        row=_unfilter(rows[off],rows[off+1:off+stride],prev,bpp)
        if bpp==4 and row[3::4].count(255)!=w:
            return False
        if h//8<y<h-h//8 and row[left:right-bpp]!=row[left+bpp:right]:
            varied+=1
        prev=row
    return varied>=4


def has_content(png):
    from session import png_size, Rejected
    try:
        w,h=png_size(png)  # validates lengths, CRCs and chunk boundaries
        if (png[24:29] not in (b'\x08\x02\0\0\0',b'\x08\x06\0\0\0')
                or w<80 or h<80 or w*h>2160*3840):
            raise BadFrame()
        channels=3 if png[25]==2 else 4
        size=h*(1+w*channels)
        data=bytearray()
        pos=8
        while pos<len(png):
            length=int.from_bytes(png[pos:pos+4],'big')
            tag=png[pos+4:pos+8]
            if tag==b'tRNS':
                raise BadFrame()
            if tag==b'IDAT':
                data.extend(png[pos+8:pos+8+length])
            pos+=length+12
        decoder=zlib.decompressobj()
        raw=decoder.decompress(data,size+1)
        if len(raw)!=size or not decoder.eof or decoder.unused_data or max(raw[::w*channels+1])>4:
            raise BadFrame()
        return _visible_rows(raw,w,h,channels)
    except (Rejected,zlib.error):
        raise BadFrame() from None
