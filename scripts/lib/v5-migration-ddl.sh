#!/usr/bin/env bash
# Breaking-DDL detector shared by the selfhost release train's migration gate
# (scripts/v5-selfhost-master-release-lib.sh classify_pending_migration_file),
# the rollback schema gate (scripts/lib/v5-selfhost-rollback.sh), and the PR
# precheck (scripts/v5-selfhost-migration-precheck.sh), OCV5-450 / OCV5-610 / OCV5-1185.
# One implementation, so CI warns about exactly what the train will refuse.
# Sourced, never executed.

sql_file_has_breaking_ddl() { # <sql-file> → rc 0 = breaking
  local f="$1"
  python3 - "$f" <<'PY'
import re
import sys

IDENT_RE = r'(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)'
QIDENT_RE = IDENT_RE + r"(?:\s*\.\s*" + IDENT_RE + r")?"
COL_PRIV_RE = r"(?:SELECT|INSERT|UPDATE|REFERENCES)(?:\s*\([^)]*\))?"
TBL_PRIV_RE = r"(?:DELETE|TRUNCATE|TRIGGER|MAINTAIN|ALL(?:\s+PRIVILEGES)?|" + COL_PRIV_RE + r")"
PRIV_LIST_RE = TBL_PRIV_RE + r"(?:\s*,\s*" + TBL_PRIV_RE + r")*"
ROLE_SPEC_RE = r"(?:(?:GROUP\s+)?" + IDENT_RE + r"|PUBLIC|CURRENT_USER|CURRENT_ROLE|SESSION_USER)"
ROLE_LIST_RE = ROLE_SPEC_RE + r"(?:\s*,\s*" + ROLE_SPEC_RE + r")*"
ON_TARGET_RE = (
    r"(?:(?:TABLE\s+)?"
    + QIDENT_RE
    + r"(?:\s*,\s*"
    + QIDENT_RE
    + r")*|ALL\s+TABLES\s+IN\s+SCHEMA\s+"
    + IDENT_RE
    + r"(?:\s*,\s*"
    + IDENT_RE
    + r")*)"
)
VALID_TABLE_ACL_RE = re.compile(
    r"^(?:GRANT\s+(?P<grant_privs>"
    + PRIV_LIST_RE
    + r")\s+ON\s+"
    + ON_TARGET_RE
    + r"\s+TO\s+"
    + ROLE_LIST_RE
    + r"(?:\s+WITH\s+GRANT\s+OPTION)?(?:\s+GRANTED\s+BY\s+"
    + ROLE_SPEC_RE
    + r")?|REVOKE\s+(?:(?:GRANT|ADMIN)\s+OPTION\s+FOR\s+)?(?P<revoke_privs>"
    + PRIV_LIST_RE
    + r")\s+ON\s+"
    + ON_TARGET_RE
    + r"\s+FROM\s+"
    + ROLE_LIST_RE
    + r"(?:\s+GRANTED\s+BY\s+"
    + ROLE_SPEC_RE
    + r")?(?:\s+(?:CASCADE|RESTRICT))?)$",
    re.I,
)
TRIGGER_TRUNCATE_RE = re.compile(
    r"^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b[\s\S]*?\b(?:BEFORE|AFTER|INSTEAD\s+OF)\b[\s\S]*?\bON\b",
    re.I,
)
CREATE_TEMP_TABLE_RE = re.compile(
    r"^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("
    + QIDENT_RE
    + r")\b",
    re.I,
)
DROP_TABLE_STMT_RE = re.compile(
    r"^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$",
    re.I,
)
TRUNCATE_STMT_RE = re.compile(
    r"^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([\s\S]+?)(?:\s+(?:RESTART\s+IDENTITY|CONTINUE\s+IDENTITY|CASCADE|RESTRICT))*$",
    re.I,
)
ALTER_TABLE_STMT_RE = re.compile(
    r"^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(" + QIDENT_RE + r")\s+([\s\S]+)$",
    re.I,
)
ALTER_DROP_COL_ACTION_RE = re.compile(
    r"^DROP\s+(?:COLUMN\b|(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|DEFAULT|NOT\s+NULL|IDENTITY|EXPRESSION|RULE|TRIGGER)\b)"
    + IDENT_RE
    + r")\b",
    re.I,
)
PROCEDURAL_BODY_STMT_RE = re.compile(
    r"^(?:DO\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b)",
    re.I,
)
DYNAMIC_EXEC_STMT_RE = re.compile(
    r"^(?:EXECUTE\b(?!\s+(?:FUNCTION|PROCEDURE)\b)|(?:PERFORM|SELECT)\s+[A-Za-z0-9_$.\"]*exec[A-Za-z0-9_$\"]*\s*\()",
    re.I,
)
DYNAMIC_LITERAL_CHECKS = (
    ("DROP TABLE", re.compile(r"(?:^|;)\s*DROP\s+TABLE\b", re.I)),
    (
        "DROP COLUMN",
        re.compile(
            r"(?:^|;)\s*(?:DROP\s+COLUMN\b|ALTER\s+TABLE\b[\s\S]{0,200}\bDROP\s+(?:COLUMN\b|(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|DEFAULT|NOT\s+NULL|IDENTITY|EXPRESSION|RULE|TRIGGER)\b)(?:\"[^\"]+\"|[A-Za-z_][A-Za-z0-9_$]*|%[0-9]*\$?[-0-9]*[Is])\b))",
            re.I,
        ),
    ),
    (
        "RENAME",
        re.compile(
            r"(?:^|;)\s*(?:ALTER\s+TABLE\b[\s\S]{0,200}\bRENAME\s+(?!CONSTRAINT\b)|RENAME\s+(?:TO|COLUMN|TABLE)\b)",
            re.I,
        ),
    ),
    (
        "TRUNCATE",
        re.compile(
            r"(?:^|;)\s*TRUNCATE\s+(?:TABLE\s+|ONLY\s+)?(?:\"[^\"]+\"|[A-Za-z_][A-Za-z0-9_$.]*|%[0-9]*\$?[-0-9]*[Is])\b",
            re.I,
        ),
    ),
)


def tokenize(text: str):
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("--", i):
            j = text.find("\n", i + 2)
            i = n if j < 0 else j
            yield ("comment", " ")
            continue
        if text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth > 0:
                if text.startswith("/*", j):
                    depth += 1
                    j += 2
                elif text.startswith("*/", j):
                    depth -= 1
                    j += 2
                else:
                    j += 1
            if depth != 0:
                raise ValueError("unterminated block comment")
            yield ("comment", " ")
            i = j
            continue
        is_esc = (
            c in ("e", "E")
            and i + 1 < n
            and text[i + 1] == "'"
            and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] in ("_", "$")))
        )
        if c == "'" or is_esc:
            j = i + (2 if is_esc else 1)
            buf = []
            closed = False
            while j < n:
                if is_esc and text[j] == "\\":
                    if j + 1 >= n:
                        raise ValueError("unterminated escape string")
                    buf.append(text[j + 1])
                    j += 2
                    continue
                if text[j] == "'":
                    if j + 1 < n and text[j + 1] == "'":
                        buf.append("'")
                        j += 2
                        continue
                    closed = True
                    j += 1
                    break
                buf.append(text[j])
                j += 1
            if not closed:
                raise ValueError("unterminated string literal")
            yield ("string", "".join(buf))
            i = j
            continue
        if c == '"':
            j = i + 1
            closed = False
            while j < n:
                if text[j] == '"':
                    if j + 1 < n and text[j + 1] == '"':
                        j += 2
                        continue
                    closed = True
                    j += 1
                    break
                j += 1
            if not closed:
                raise ValueError("unterminated quoted identifier")
            yield ("ident", text[i:j])
            i = j
            continue
        if c == "$" and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] in ("_", "$"))):
            m = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", text[i:])
            if m:
                tag = m.group(0)
                end = text.find(tag, i + len(tag))
                if end < 0:
                    raise ValueError(f"unterminated {tag} body")
                yield ("dollar", text[i + len(tag) : end])
                i = end + len(tag)
                continue
        if c == ";":
            yield ("semi", ";")
            i += 1
            continue
        j = i + 1
        while j < n:
            d = text[j]
            if d in "';\"$" or text.startswith(("--", "/*"), j):
                break
            if d in ("e", "E") and j + 1 < n and text[j + 1] == "'" and not (
                text[j - 1].isalnum() or text[j - 1] in ("_", "$")
            ):
                break
            j += 1
        yield ("code", text[i:j])
        i = j


def split_statements(text: str):
    stmts = []
    parts, strings, dollars = [], [], []
    for kind, val in tokenize(text):
        if kind == "semi":
            code = re.sub(r"\s+", " ", "".join(parts)).strip()
            if code or strings or dollars:
                stmts.append((code, strings, dollars))
            parts, strings, dollars = [], [], []
            continue
        if kind == "comment":
            parts.append(" ")
        elif kind == "string":
            strings.append(val)
            parts.append(" '' ")
        elif kind == "dollar":
            dollars.append(val)
            parts.append(" $BODY$ ")
        else:
            parts.append(val)
    code = re.sub(r"\s+", " ", "".join(parts)).strip()
    if code or strings or dollars:
        stmts.append((code, strings, dollars))
    return stmts


def find_top_level_kw_end(code: str, kw: str, start: int = 0) -> int:
    up = code.upper()
    target = kw.upper()
    depth = 0
    for i in range(start, len(code)):
        ch = code[i]
        if ch == "(":
            depth += 1
            continue
        if ch == ")":
            depth = max(0, depth - 1)
            continue
        if depth != 0:
            continue
        if up.startswith(target, i):
            before = "" if i == 0 else code[i - 1]
            after = "" if i + len(target) >= len(code) else code[i + len(target)]
            if not (before.isalnum() or before in ("_", "$")) and not (
                after.isalnum() or after in ("_", "$")
            ):
                return i + len(target)
    return -1


def strip_plpgsql_headers(raw_code: str) -> str:
    code = raw_code.strip()
    for _ in range(32):
        prev = code
        code = re.sub(r"^<<[A-Za-z_][A-Za-z0-9_$]*>>\s*", "", code, flags=re.I)
        if re.match(r"^DECLARE\b", code, re.I):
            end = find_top_level_kw_end(code, "BEGIN", 7)
            code = code[end:].strip() if end > 0 else code[7:].strip()
            continue
        if re.match(r"^(?:BEGIN|ELSE|LOOP|EXCEPTION)\b", code, re.I):
            code = re.sub(r"^(?:BEGIN|ELSE|LOOP|EXCEPTION)\b\s*", "", code, flags=re.I)
            continue
        if re.match(r"^END(?:\s+(?:IF|LOOP|CASE))?\b", code, re.I):
            code = re.sub(r"^END(?:\s+(?:IF|LOOP|CASE))?\b\s*", "", code, flags=re.I)
            continue
        m_cond = re.match(r"^(?:IF|ELSIF|ELSEIF|WHEN)\b", code, re.I)
        if m_cond:
            end = find_top_level_kw_end(code, "THEN", m_cond.end())
            if end > 0:
                code = code[end:].strip()
                continue
        m_loop = re.match(r"^(?:FOR|FOREACH|WHILE)\b", code, re.I)
        if m_loop:
            end = find_top_level_kw_end(code, "LOOP", m_loop.end())
            if end > 0:
                code = code[end:].strip()
                continue
        if code == prev:
            break
    return code


def split_top_level_commas(s: str):
    out, cur, depth = [], [], 0
    for ch in s:
        if ch == "(":
            depth += 1
        elif ch == ")" and depth > 0:
            depth -= 1
        elif ch == "," and depth == 0:
            item = "".join(cur).strip()
            if item:
                out.append(item)
            cur = []
            continue
        cur.append(ch)
    tail = "".join(cur).strip()
    if tail:
        out.append(tail)
    return out


def norm_table_ident(raw: str) -> str:
    cleaned = re.sub(r"\s+", "", raw.strip())
    parts = []
    for p in cleaned.split("."):
        if len(p) >= 2 and p[0] == '"' and p[-1] == '"':
            parts.append(p[1:-1].replace('""', '"').lower())
        else:
            parts.append(p.lower())
    if len(parts) == 2 and parts[0] in ("public", "pg_temp"):
        return parts[1]
    return ".".join(parts)


def normalize_format_sql(template: str) -> str:
    s = template.replace("%%", " ")
    s = re.sub(r"%[0-9]*\$?[-0-9]*L", "'_fmt_lit_'", s)
    s = re.sub(r"%[0-9]*\$?[-0-9]*[Is]", "_fmt_id_", s)
    return s


def check_dynamic_literal_fallback(lit: str):
    cleaned = re.sub(r"/\*.*?\*/", " ", lit, flags=re.S)
    cleaned = re.sub(r"--.*?$", " ", cleaned, flags=re.M)
    for label, rx in DYNAMIC_LITERAL_CHECKS:
        if rx.search(cleaned):
            return label
    return None


def mask_valid_truncate_non_commands(code: str) -> str:
    m = VALID_TABLE_ACL_RE.match(code)
    if m:
        grp = "grant_privs" if m.group("grant_privs") is not None else "revoke_privs"
        start, end = m.span(grp)
        return (
            code[:start]
            + re.sub(r"\bTRUNCATE\b", "        ", code[start:end], flags=re.I)
            + code[end:]
        )
    if TRIGGER_TRUNCATE_RE.match(code):
        return re.sub(r"\bTRUNCATE\b", "        ", code, flags=re.I)
    return code


def inspect_sql(text: str, temp_tables: set, in_procedural: bool = False):
    try:
        stmts = split_statements(text)
    except ValueError:
        return "UNPARSEABLE SQL"

    for raw_code, strings, dollars in stmts:
        code = strip_plpgsql_headers(raw_code) if in_procedural else raw_code

        for lit in strings:
            hit = check_dynamic_literal_fallback(lit)
            if hit:
                return hit

        if not code:
            continue

        m_tmp = CREATE_TEMP_TABLE_RE.match(code)
        if m_tmp:
            temp_tables.add(norm_table_ident(m_tmp.group(1)))
            continue

        if re.search(r"\bDROP\s+TABLE\b", code, re.I):
            m_dt = DROP_TABLE_STMT_RE.match(code)
            if m_dt:
                targets = [norm_table_ident(t) for t in split_top_level_commas(m_dt.group(1))]
                if targets and all(t in temp_tables for t in targets):
                    continue
            return "DROP TABLE"

        m_alt = ALTER_TABLE_STMT_RE.match(code)
        if m_alt:
            tbl = norm_table_ident(m_alt.group(1))
            if tbl not in temp_tables:
                for action in split_top_level_commas(m_alt.group(2)):
                    if ALTER_DROP_COL_ACTION_RE.match(action):
                        return "DROP COLUMN"
                    if re.match(r"^RENAME\s+(?!CONSTRAINT\b)", action, re.I):
                        return "RENAME"
        else:
            if re.search(r"\bDROP\s+COLUMN\b", code, re.I):
                return "DROP COLUMN"
            if re.search(r"\bRENAME\s+(?:TO|COLUMN|TABLE)\b", code, re.I):
                return "RENAME"

        m_tr = TRUNCATE_STMT_RE.match(code)
        if m_tr:
            targets = [
                norm_table_ident(re.sub(r"^ONLY\s+", "", t, flags=re.I))
                for t in split_top_level_commas(m_tr.group(1))
            ]
            if not targets or any(t not in temp_tables for t in targets):
                return "TRUNCATE"
        else:
            masked = mask_valid_truncate_non_commands(code)
            if re.search(r"\bTRUNCATE\b", masked, re.I):
                return "TRUNCATE"

        if PROCEDURAL_BODY_STMT_RE.match(code):
            for dbody in dollars:
                hit = inspect_sql(dbody, set(temp_tables), in_procedural=True)
                if hit:
                    return hit
        elif DYNAMIC_EXEC_STMT_RE.match(code):
            templates = []
            if re.search(r"\bformat\s*\(", code, re.I):
                if strings:
                    templates.append(strings[0])
                elif dollars:
                    templates.append(dollars[0])
            else:
                templates.extend(strings)
                templates.extend(dollars)
            for tpl in templates:
                norm_tpl = normalize_format_sql(tpl)
                hit = inspect_sql(norm_tpl, set(temp_tables), in_procedural=False)
                if hit:
                    return hit

    return None


path = sys.argv[1]
raw = open(path, encoding="utf-8", errors="replace").read()
verdict = inspect_sql(raw, set(), in_procedural=False)
if verdict:
    print(verdict)
    sys.exit(0)
sys.exit(1)
PY
}
