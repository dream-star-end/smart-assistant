"""Check only replay's own synthetic fixtures. Run on the QA host with Pillow,
numpy, python-pptx, Poppler and LibreOffice; not required by the app at runtime.
"""
import csv
import json
import math
import subprocess
import sys
import zipfile
from pathlib import Path
import numpy as np
from PIL import Image
from pptx import Presentation

directory = Path(sys.argv[1]).resolve()
output = directory / 'office'
output.mkdir(exist_ok=True)


def run(*argv):
    return subprocess.run(argv, check=True, timeout=70, text=True, capture_output=True).stdout


def table(path):
    with path.open(encoding='utf-8-sig', newline='') as src:
        reader = csv.reader(src)
        next(reader)
        return np.array([list(map(float, row)) for row in reader])


def verify_plot(width):
    prefix = directory / f'{width}-linear'
    pdf = prefix.with_suffix('.pdf')
    assert b'/Subtype /Image' not in pdf.read_bytes()
    assert '驱动信号标定' in ''.join(run('pdftotext', str(pdf), '-').split())
    assert 'Pages:           1' in run('pdfinfo', str(pdf))
    pixels = Image.open(prefix.with_suffix('.tiff'))
    pixels.load()
    assert pixels.mode == 'RGB' and abs(pixels.info['dpi'][0] - 600) < 0.01
    assert pixels.size == (4323, 2594) and max(lo-hi for hi,lo in pixels.getextrema()) > 50
    deck = Presentation(prefix.with_suffix('.pptx'))
    assert len(deck.slides) == 1
    shapes = deck.slides[0].shapes
    assert len(shapes) > 8 and any(s.has_text_frame and '驱动信号标定' in s.text for s in shapes)
    with zipfile.ZipFile(prefix.with_suffix('.zip')) as tex:
        assert tex.testzip() is None
        assert tex.read('figure.pdf') == pdf.read_bytes()
        assert b'includegraphics' in tex.read('figure.tex')
    print(f'{width}: vector PDF, TIFF {pixels.size} at 600dpi, {len(shapes)} PPT shapes, LaTeX OK')
    if width == 960:
        run('libreoffice', '-env:UserInstallation=' + (output / 'profile').as_uri(),
            '--headless', '--convert-to', 'pdf', '--outdir', str(output), str(prefix.with_suffix('.pptx')))
        office_text = run('pdftotext', str(output / pdf.name), '-')
        assert '驱动信号标定' in ''.join(office_text.split())
        run('pdftoppm', '-scale-to', '950', '-singlefile', '-png', str(pdf), str(output / 'direct'))


def verify_numbers(width):
    fft = table(directory / f'{width}-fft.csv')
    n = np.arange(256)
    w = .5 - .5*np.cos(2*math.pi*n/256)
    signal = np.sin(2*math.pi*n*16/256)+.42*np.cos(2*math.pi*n*40/256)
    amplitudes = 2*np.abs(np.fft.rfft(signal*w))/w.sum()
    amplitudes[[0, -1]] /= 2
    assert fft.shape == (129, 2)
    np.testing.assert_allclose(fft[:, 0], np.arange(129), atol=1e-10)
    np.testing.assert_allclose(fft[:, 1], amplitudes, atol=1e-10)
    psd = table(directory / f'{width}-psd.csv')
    density = 2 * abs(np.fft.rfft(signal*w))**2 / (256 * (w @ w))
    density[[0, -1]] /= 2
    np.testing.assert_allclose(psd[:, 1], density, atol=1e-10)
    corr = table(directory / f'{width}-correlation.csv')
    np.testing.assert_allclose(corr[:, 0], np.arange(-255, 256)/256, atol=1e-10)
    np.testing.assert_allclose(corr[:, 1], np.correlate(signal, signal, 'full')/(signal @ signal), atol=1e-10)
    filtered = table(directory / f'{width}-filter.csv')
    taps = .25 * np.sinc(.25 * np.arange(-64, 65)) * np.hamming(129)
    expected = np.convolve(np.pad(signal, 64, mode='reflect'), taps/taps.sum(), 'valid')
    np.testing.assert_allclose(filtered[:, 2], expected, atol=1e-10)
    stft = table(directory / f'{width}-stft.csv')
    frames = np.lib.stride_tricks.sliding_window_view(signal, 64)[::32]
    window = np.hanning(65)[:-1]
    power = 2 * np.abs(np.fft.rfft(frames * window))/window.sum()
    power[:, [0, -1]] /= 2
    np.testing.assert_allclose(stft[:, 2].reshape(7, 33), power, atol=1e-10)
    fit = table(directory / f'{width}-linear.csv')
    x, y = fit[:, 0], fit[:, 1]
    np.testing.assert_allclose(fit[:, 2], np.polyval(np.polyfit(x, y, 1),x), atol=1e-10)
    print(f'{width}: FFT max error {max(abs(fft[:, 1]-amplitudes)):.3g}, PSD, FIR, correlation, STFT, linear fit OK')


if __name__ == '__main__':
    captures = json.loads((directory / 'results.json').read_text())
    assert len(captures) == 2 and all(not row['errors'] for row in captures)
    for result in captures:
        verify_plot(result['width'])
        verify_numbers(result['width'])
    trace = table(directory / 'million.csv')
    assert trace.shape == (4096,2)
    assert np.all(np.diff(trace[:,0]) == 1)
    assert np.all(trace[:,1] == np.where(trace[:,0] == 901234, 177, trace[:,0] % 37 - 18))
    assert np.max(trace[:,1]) == 177
    print('PASS · file: 1,000,000 rows -> 4,096 exact rows incl. peak at 901234')
