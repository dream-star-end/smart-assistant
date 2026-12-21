"""Inspect the isolated CLT's unsigned, standalone phone HAP, not a signature or provenance check."""
import io
import json
import re
import stat
import struct
import zipfile
import zlib

MAX = 32 * 1024**2
_LOCAL = struct.Struct('<4s5H3IHH')
_END = struct.Struct('<4s4H2IH')
_PERMISSIONS = {'ohos.permission.' + p for p in ('INTERNET', 'GET_NETWORK_INFO', 'VIBRATE')}
_SENSITIVE = re.compile(r'\.(?:so(?:\.\d+)*|a|dylib|dll|hap|hsp|har|apk|pem|jks|keystore|key|p7b|p8|p12|pfx|crt|der)$', re.I)


def _require(ok):
    if not ok:
        raise ValueError('invalid HarmonyOS preview')


def _unique(pairs):
    obj = dict(pairs)
    _require(len(obj) == len(pairs))
    return obj


def _read(data):
    # The pinned packer uses contiguous, uncompressed files without comments,
    # data descriptors or ZIP64. Bound central-directory parsing up front.
    _require(isinstance(data, bytes) and _END.size < len(data) <= MAX)
    magic, disk, start, count, total, size, directory, comment = _END.unpack_from(data, len(data)-_END.size)
    _require(magic == b'PK\x05\x06' and disk == start == comment == 0 and 0 < count == total <= 4096
             and size <= 2 * 1024**2 and directory + size + _END.size == len(data))
    seen, required, metadata, offset = set(), {'ets/modules.abc', 'resources.index'}, {}, 0
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        _require(len(archive.infolist()) == total and archive.start_dir == directory)
        for item in archive.infolist():
            name = item.filename
            _require(name == item.orig_filename and name.casefold() not in seen and
                     0 < len(name.encode()) <= 300 and not re.search(r'[\x00-\x1f\\:]', name) and
                     all(part and not part.startswith('.') for part in name.split('/')))
            _require(name in ('module.json', 'pack.info', 'pkgContextInfo.json', 'resources.index')
                     or name.startswith(('resources/', 'ets/')))
            _require(not _SENSITIVE.search(name) and stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG))
            seen.add(name.casefold())
            required.discard(name)
            _require(item.header_offset == offset and item.flag_bits in (0, 0x800) and
                     item.compress_type == zipfile.ZIP_STORED and not item.extra and not item.comment)
            sig, _, flags, method, _, _, crc, packed, length, n, extra = _LOCAL.unpack_from(data, offset)
            _require(sig == b'PK\x03\x04' and flags == item.flag_bits and method == extra == 0 and
                     crc == item.CRC and packed == length == item.file_size == item.compress_size and
                     n == len(name.encode()) and item.volume == 0)
            offset += _LOCAL.size + n + length
            _require(offset <= directory)
            raw = archive.read(item)  # validates local filename and CRC, never extracts
            _require(not raw.startswith(b'\x7fELF') and not re.search(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----', raw))
            if name in ('module.json', 'pack.info'):
                _require(length <= 256 * 1024)
                metadata[name] = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique)
            if name.endswith('.abc'):
                _require(length > 60 and raw.startswith(b'PANDA\0\0\0') and
                         int.from_bytes(raw[16:20], 'little') == length and
                         int.from_bytes(raw[8:12], 'little') == zlib.adler32(memoryview(raw)[12:]))
            if name == 'resources.index':
                _require(length > 136 and raw.startswith(b'Restool ') and int.from_bytes(raw[128:132], 'little') == length)
    _require(offset == directory and not required)
    return metadata['module.json'], metadata['pack.info']


def _api(value):
    # E.g. HarmonyOS 5.0.0(12) -> 50000012; pack.info records the plain API level.
    _require(type(value) is int)
    if value // 10_000_000 in (5, 6):
        value %= 10_000
    _require(12 <= value <= 20)
    return value


def _target(manifest, pack):
    app, module = manifest['app'], manifest['module']
    bundle, ability = app['bundleName'], module['mainElement']
    _require(app['compileSdkType'] == 'HarmonyOS' and app['bundleType'] == 'app' and
             len(bundle) <= 128 and re.fullmatch(r'[A-Za-z]\w*(?:\.[A-Za-z]\w*)+', bundle, re.ASCII) and
             not bundle.lower().startswith(('ohos.', 'com.ohos.', 'com.huawei.', 'com.harmonyos.')))
    _require(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,127}', ability))
    minimum, target = _api(app['minAPIVersion']), _api(app['targetAPIVersion'])
    _require(minimum <= target and module['type'] == module['name'] == 'entry' and
             isinstance(module['deviceTypes'], list) and 'phone' in module['deviceTypes'] and
             module['deliveryWithInstall'] is True and module['installationFree'] is False and
             module['compileMode'] == 'esmodule' and not module.get('dependencies'))
    _require(not any(app.get(k) for k in ('isSystemApp', 'isLauncherApp', 'keepAlive', 'singleton',
                                          'sharedUserId', 'appPrivilegeLevel', 'process')) and
             not module.get('definePermissions') and not module.get('process') and
             all(p['name'] in _PERMISSIONS for p in module.get('requestPermissions', [])) and
             all(ext['type'] == 'form' for ext in module.get('extensionAbilities', [])))
    launch, = [a for a in module['abilities'] if a['name'] == ability]
    _require(launch['exported'] is True and not launch.get('process') and not launch.get('permissions') and
             any(isinstance(skill.get('entities'), list) and 'entity.system.home' in skill['entities'] and
                 isinstance(skill.get('actions'), list) and 'ohos.want.action.home' in skill['actions']
                 for skill in launch['skills']))
    summary = pack['summary']
    descriptor, = summary['modules']
    package, = pack['packages']
    _require(summary['app']['bundleName'] == bundle and descriptor['mainAbility'] == ability and
             descriptor['distro']['moduleName'] == descriptor['distro']['moduleType'] == package['moduleType'] == 'entry'
             and descriptor['apiVersion']['compatible'] == minimum and descriptor['apiVersion']['target'] == target)
    return bundle, ability


def inspect_hap(data: bytes) -> tuple[str, str]:
    """Return the validated launch tuple; callers separately pin the exact bytes by digest."""
    try:
        return _target(*_read(data))
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, RecursionError, NotImplementedError,
            OSError, struct.error, zipfile.BadZipFile) as exc:
        raise ValueError('invalid HarmonyOS preview') from exc
