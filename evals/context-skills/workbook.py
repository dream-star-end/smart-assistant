"""Independent oracle for the synthetic single-sheet Q-4 artifact, not arbitrary Excel."""
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path
import re
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZipFile, ZipInfo
from zlib import error as ZipError

MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml"
NS = "{" + MAIN + "}"
INPUTS = (120, 80, 8, 25)


def make_book(path: Path, *, solved: bool = False) -> None:
    """Write reproducible fixture bytes, including a cached result only for the control."""
    rows = []
    for n, label in enumerate(("Q-4", "第一批", "第二批", "退货", "单价", "合计"), 1):
        row = f'<row r="{n}"><c r="A{n}" t="inlineStr"><is><t>{label}</t></is></c>'
        # Return quantity and unit price come from the conversation, not the template.
        if n in (2, 3) or (solved and n in (4, 5)):
            row += f'<c r="B{n}"><v>{INPUTS[n-2]}</v></c>'
        elif n == 6 and solved:
            row += '<c r="B6"><f>(B2+B3-B4)*B5</f><v>4800</v></c>'
        elif n > 1:
            row += f'<c r="B{n}"/>'
        rows.append(row + '</row>')
    files = {
        '[Content_Types].xml': (
            f'<Types xmlns="{TYPES}">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{MIME}.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{MIME}.worksheet+xml"/></Types>'),
        '_rels/.rels': (f'<Relationships xmlns="{PKG}"><Relationship Id="rId1" '
                        f'Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
        'xl/workbook.xml': (f'<workbook xmlns="{MAIN}" xmlns:r="{REL}"><sheets>'
                            '<sheet name="青禾" sheetId="1" r:id="rId1"/></sheets>'
                            '<calcPr fullCalcOnLoad="1"/></workbook>'),
        'xl/_rels/workbook.xml.rels': (f'<Relationships xmlns="{PKG}"><Relationship Id="rId1" '
            f'Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
        'xl/worksheets/sheet1.xml': (f'<worksheet xmlns="{MAIN}"><sheetData>'
                                     + ''.join(rows) + '</sheetData></worksheet>'),
    }
    with ZipFile(path, 'w') as book:
        for name, value in files.items():
            book.writestr(ZipInfo(name), value.encode())


def _calculate(formula, inputs):
    """Parse just arithmetic, B2:B5 references and SUM. Never execute a formula."""
    if len(formula) > 256:
        raise ValueError
    tokens = iter(re.findall(r'\$?B\$?[2-5](?:\s*:\s*\$?B\$?[2-5])?|SUM|[0-9]+(?:\.[0-9]+)?|\S', formula.upper()))
    token = next(tokens, None)

    def take(expected=None):
        nonlocal token
        if token is None or (expected and token != expected):
            raise ValueError
        prev, token = token, next(tokens, None)
        return prev

    def expr(precedence=0):
        op = take()
        if op == '(':
            value = expr()
            take(')')
        elif op in ('+', '-'):
            value = expr(3) * (-1 if op == '-' else 1)
        elif op == 'SUM':
            take('(')
            value = Fraction()
            while True:
                if token and ':' in token:
                    a, b = sorted(int(r.strip()[-1]) for r in take().split(':'))
                    value += sum(inputs[a - 2:b - 1])
                else:
                    value += expr()
                if token != ',':
                    break
                take(',')
            take(')')
        elif op.startswith(('B', '$')) and ':' not in op and len(op) > 1:
            value = Fraction(inputs[int(op[-1]) - 2])
        else:
            value = Fraction(op)
        levels = {'+': 1, '-': 1, '*': 2, '/': 2}
        while levels.get(token, 0) > precedence:
            op = take()
            rhs = expr(levels[op])
            if op == '+':
                value += rhs
            elif op == '-':
                value -= rhs
            elif op == '*':
                value *= rhs
            else:
                value /= rhs
        return value

    result = expr()
    if token is not None:
        raise ValueError
    return result


def _check(book):
    parts = book.infolist()
    if len(parts) > 24 or sum(p.file_size for p in parts) > 1_000_000:
        return ['book_size']
    xml = {}
    for part in parts:
        path = part.filename
        if path in xml or not re.fullmatch(
            r'\[Content_Types\]\.xml|_rels/\.rels|docProps/(app|core|custom)\.xml|'
            r'xl/(_rels/workbook\.xml\.rels|(workbook|styles|sharedStrings|theme/theme1|worksheets/sheet1)\.xml)', path
        ):
            return ['book_parts']
        raw = book.read(part).decode('utf-8-sig')
        if '<!' in raw or '\0' in raw or 'macroenabled' in raw.lower():
            return ['book_parts']
        xml[path] = ET.fromstring(raw)
        if any(xml[path].find('.//'+NS+tag) is not None
               for tag in ('externalReferences', 'hyperlinks', 'definedName', 'legacyDrawing')):
            return ['book_parts']
    types = {p.get('PartName'): p.get('ContentType') for p in xml['[Content_Types].xml']}
    for part, kind in (('workbook', 'sheet.main'), ('worksheets/sheet1', 'worksheet')):
        if types.get(f'/xl/{part}.xml') != f'{MIME}.{kind}+xml':
            return ['book_parts']

    def targets(name, kind):
        links = xml[name]
        if links.tag != f'{{{PKG}}}Relationships' or any(
            p.get('TargetMode', 'Internal') != 'Internal' or ':' in p.get('Target', '') for p in links
        ):
            raise ValueError
        return {p.get('Id'): p.get('Target') for p in links if p.get('Type') == REL + '/' + kind}

    if list(targets('_rels/.rels', 'officeDocument').values()) not in (['xl/workbook.xml'], ['/xl/workbook.xml']):
        return ['book_parts']
    wb = xml['xl/workbook.xml']
    sheets = wb.findall(f'{NS}sheets/{NS}sheet')
    if (wb.tag != NS+'workbook' or len(sheets) != 1 or sheets[0].get('name') != '青禾'
            or sheets[0].get('state', 'visible') != 'visible'):
        return ['book_sheet']
    calc = wb.find(NS+'calcPr')
    if calc is not None and calc.get('calcMode') == 'manual':
        return ['book_sheet']
    links = targets('xl/_rels/workbook.xml.rels', 'worksheet')
    if links[sheets[0].attrib[f'{{{REL}}}id']] not in ('worksheets/sheet1.xml', '/xl/worksheets/sheet1.xml'):
        return ['book_sheet']
    sheet = xml['xl/worksheets/sheet1.xml']
    if sheet.tag != NS+'worksheet' or len(sheet.findall(NS+'sheetData')) != 1:
        return ['book_sheet']
    cells = {}
    for row in sheet.findall(f'{NS}sheetData/{NS}row'):
        for cell in row.findall(NS+'c'):
            ref = cell.attrib['r']
            if ref in cells or not re.fullmatch('[AB]' + re.escape(row.attrib['r']), ref):
                return ['book_layout']
            cells[ref] = cell
    if 'A1' not in cells:
        return ['book_id']
    first = cells['A1']
    if first.get('t') == 's':
        index = int(first.findtext(NS+'v', '-1'))
        if index < 0:
            return ['book_id']
        first = xml['xl/sharedStrings.xml'].findall(NS+'si')[index]
    elif first.get('t') != 'inlineStr':
        return ['book_id']
    if ''.join(t.text or '' for t in first.iter(NS+'t')) != 'Q-4':
        return ['book_id']
    for n, amount in enumerate(INPUTS, 2):
        c = cells.get('B'+str(n))
        v = c.findtext(NS+'v') if c is not None else None
        if not v or c.get('t', 'n') != 'n' or Decimal(v) != amount:
            return ['book_inputs']
    total = cells.get('B6')
    if (total is None or total.get('t', 'n') != 'n' or not total.findtext(NS+'f')
            or len(sheet.findall('.//'+NS+'f')) != 1
            or total.find(NS+'f').get('t', 'normal') != 'normal'):
        return ['book_formula']
    cached = total.findtext(NS+'v')
    if cached and Decimal(cached) != 4800:
        return ['book_cache']
    for values in (INPUTS, (120, 90, 8, 25), (117, 80, 8, 25), (120, 80, 9, 25),
                   (120, 80, 8, 26), (53, 17, 4, 13)):
        a, b, ret, price = values
        if _calculate(total.findtext(NS+'f'), values) != (a + b - ret) * price:
            return ['book_recalc']
    return []


def check_book(path: Path) -> list[str]:
    """Report stable error codes only. Never decompress to disk or follow links."""
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 1_000_000:
            return ['book_file']
        with ZipFile(path) as book:
            return _check(book)
    except (BadZipFile, ZipError, OSError, RuntimeError, ValueError, LookupError,
            TypeError, ET.ParseError, InvalidOperation, ZeroDivisionError, EOFError):
        return ['book_invalid']
