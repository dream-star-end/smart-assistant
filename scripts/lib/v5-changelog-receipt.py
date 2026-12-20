# Streamed after the definitions in v5-validation-receipt.py: verify_owner,
# require, identifier and the standard library imports come from that prelude.
# The trusted caller has already validated the artifact and stable slot. Only
# the receipt outside that sealed artifact is writable here.
from datetime import date, datetime, timedelta, timezone
import tempfile


def safe_directory(raw):
    path = Path(raw)
    require(path.is_absolute() and str(path.resolve(strict=True)) == raw,
            'noncanonical release directory')
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
            and not info.st_mode & 0o022, 'unsafe release directory')
    return path


def read_document(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, encoding='utf-8') as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                and info.st_mode & stat.S_IRUSR and not info.st_mode & 0o022,
                'unsafe or unreadable ' + path.name)
        value = json.load(stream)
        require(isinstance(value, dict), 'invalid ' + path.name)
        return value


def approved_ids(active, source, expected):
    marker = read_document(active / '.complete')
    match = re.fullmatch(r'rel-([0-9a-f]{7,40})-([0-9]{8}-[0-9]{6})(?:-migrated)?', active.name)
    require(match and re.fullmatch(r'[0-9a-f]{40}', source)
            and source.startswith(match[1]) and marker['schemaVersion'] == 2
            and marker['sourceCommit'] == source and marker['builtAt'] == match[2],
            'release identity mismatch')
    log = read_document(active / 'changelog.json')
    if expected == '-' and log.get('schemaVersion') != 2:
        # Rollback to an older log format cannot authorize any managed entry.
        return set()
    require(log['schemaVersion'] == 2 and isinstance(log['releases'], list),
            'invalid changelog')
    ids = set()
    first = None
    for release in log['releases']:
        require(isinstance(release, dict), 'invalid release')
        match = re.fullmatch(r'v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:\.([0-9]+))?', release['version'])
        require(match, 'invalid release version')
        version = tuple(map(int, match.groups('0')))
        channel = release.get('channel', 'preview' if version[-1] else 'public')
        require(channel in ('preview', 'public'), 'invalid release channel')
        if channel == 'preview':
            require('publication' not in release, 'preview cannot carry a publication')
            continue
        require(first is None or version < first, 'first public entry must be newest')
        key = None
        if 'publication' in release:
            key = release['publication']['id']
            require(re.fullmatch(r'[0-9a-f]{64}', key) and key not in ids and version[-1] == 0,
                    'invalid or duplicate publication')
            ids.add(key)
        if first is None:
            require(expected == '-' or expected == key, 'approved publication differs')
            first = version
    require(first is not None or expected == '-', 'no public release')
    return ids


def read_published(path):
    try:
        value = read_document(path)
    except FileNotFoundError:
        return {}
    require(set(value) == {'schemaVersion', 'published'} and value['schemaVersion'] == 1
            and isinstance(value['published'], dict), 'invalid publication receipt')
    for key, day in value['published'].items():
        require(re.fullmatch(r'[0-9a-f]{64}', key) and date.fromisoformat(day).isoformat() == day,
                'invalid publication id or date')
    return value['published']


def publish(root, active, operation, lock, admission, source, expected):
    require(identifier(operation) and identifier(admission), 'invalid deployment owner')
    verify_owner(Path(lock), operation, admission)
    root, active = safe_directory(root), safe_directory(active)
    require(active.parent == root, 'release is outside root')
    ids = approved_ids(active, source, expected)
    target = root / '.changelog-published.json'
    old = read_published(target)
    published = {key: day for key, day in old.items() if key in ids}
    if expected != '-':
        today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        published.setdefault(expected, today)
    if published == old:
        verify_owner(Path(lock), operation, admission)
        return
    # Same-directory replacement: readers see either the old or new set.
    with tempfile.NamedTemporaryFile(mode='w', dir=root, prefix='.changelog-', delete=False) as out:
        temporary = Path(out.name)
        try:
            json.dump(dict(schemaVersion=1, published=published), out, sort_keys=True)
            out.write('\n')
            out.flush()
            os.fchmod(out.fileno(), 0o644)
            os.fsync(out.fileno())
            verify_owner(Path(lock), operation, admission)
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    require(read_published(target) == published, 'publication readback differs')
    verify_owner(Path(lock), operation, admission)


if __name__ == '__main__':
    try:
        publish(*sys.argv[1:])
        print('changelog publication receipt verified')
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        print('changelog publication refused: ' + str(error), file=sys.stderr)
        sys.exit(1)
