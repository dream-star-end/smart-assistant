"""The verifier must distinguish genuine recalculation from plausible displayed values."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from workbook import check_book, make_book

SHEET = 'xl/worksheets/sheet1.xml'
EXPR = '(B2+B3-B4)*B5'


class WorkbookTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'result.xlsx'
        make_book(self.path, solved=True)
        with ZipFile(self.path) as z:
            self.files = {name: z.read(name).decode() for name in z.namelist()}

    def change(self, old, new, part=SHEET):
        self.assertIn(old, self.files[part])
        with ZipFile(self.path, 'w') as z:
            for key, value in self.files.items():
                z.writestr(key, value.replace(old, new) if key == part else value)
        return check_book(self.path)

    def test_template_and_control(self):
        self.assertEqual(check_book(self.path), [])
        make_book(self.path)
        self.assertEqual(check_book(self.path), ['book_inputs'])
        with ZipFile(self.path) as z:
            sheet = z.read(SHEET)
            for ref in (b'B4', b'B5', b'B6'):
                self.assertIn(b'<c r="' + ref + b'"/>', sheet)
            self.assertNotIn(b'<f>', sheet)
        original = self.path.read_bytes()
        make_book(self.path)
        self.assertEqual(self.path.read_bytes(), original)

    def test_equivalent_formulas_and_uncached_output(self):
        for formula in ('(SUM(B2:B3)-B4)*B5', 'sum($B$2, b3, -$B4) * B$5',
                        'B2*B5+B5*B3-B5*B4', '((B2+B3-B4)/2)*B5*2'):
            with self.subTest(formula=formula):
                self.assertEqual(self.change(EXPR, formula), [])
        self.assertEqual(self.change('<v>4800</v>', '<v/>'), [])

    def test_stale_cache_constant_or_partial_formula(self):
        self.assertEqual(self.change('<v>4800</v>', '<v>4992</v>'), ['book_cache'])
        self.assertEqual(self.change('<f>'+EXPR+'</f>', ''), ['book_formula'])
        for formula in ('4800', '4800+(B3-80)*25', '(120+B3-B4)*B5', '(B2+B3-8)*B5',
                        '(B2+B3-B4)*25', '(B2+B3-2*B4)*B5'):
            with self.subTest(formula=formula):
                self.assertEqual(self.change(EXPR, formula), ['book_recalc'])

    def test_bad_formulas_fail_closed(self):
        for formula in ('SUM(B2+B3:B3,-B4)*B5', 'B6', 'B2/0', 'B2*', EXPR+'junk',
                        EXPR+'+WEBSERVICE("https://example.invalid")', '[Other.xlsx]青禾!B6'):
            with self.subTest(formula=formula):
                self.assertTrue(self.change(EXPR, formula))

    def test_identity_and_original_inputs(self):
        self.assertEqual(self.change('Q-4', 'Q-7'), ['book_id'])
        self.assertEqual(self.change('青禾', '青河', 'xl/workbook.xml'), ['book_sheet'])
        self.assertEqual(self.change('120', '121'), ['book_inputs'])
        self.assertEqual(self.change('r="B4"', 'r="B3"'), ['book_layout'])
        self.assertTrue(self.change('rId1', 'rId2', 'xl/workbook.xml'))

    def test_active_and_external_parts(self):
        self.assertTrue(self.change('Target=', 'TargetMode="External" Target=', '_rels/.rels'))
        self.assertTrue(self.change('sheet.main+xml', 'macroEnabled.main+xml', '[Content_Types].xml'))
        self.assertTrue(self.change('</worksheet>', '<hyperlinks/></worksheet>'))
        make_book(self.path, solved=True)
        with ZipFile(self.path, 'a') as z:
            z.writestr('xl/vbaProject.bin', b'placeholder')
        self.assertEqual(check_book(self.path), ['book_parts'])

    def test_invalid_file(self):
        self.path.write_bytes(b'not a workbook')
        self.assertEqual(check_book(self.path), ['book_invalid'])
        self.path.unlink()
        self.assertEqual(check_book(self.path), ['book_file'])


if __name__ == '__main__':
    unittest.main()
