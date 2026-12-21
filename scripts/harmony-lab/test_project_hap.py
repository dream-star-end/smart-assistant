import io
import json
from pathlib import Path
import stat
import sys
import unittest
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
from project_hap import inspect_hap


def fixture():
    app = dict(bundleName='org.example.ledger', bundleType='app', compileSdkType='HarmonyOS',
               minAPIVersion=50000012, targetAPIVersion=60000020)
    skills = [dict(entities=['entity.system.home'], actions=['ohos.want.action.home'])]
    ability = dict(name='LedgerAbility', exported=True, skills=skills)
    module = dict(type='entry', name='entry', deliveryWithInstall=True, installationFree=False,
                  deviceTypes=['phone'], compileMode='esmodule', mainElement=ability['name'], abilities=[ability])
    descriptor = dict(mainAbility=ability['name'], distro=dict(moduleName='entry', moduleType='entry'),
                      apiVersion=dict(compatible=12, target=20))
    pack = dict(summary=dict(app=dict(bundleName=app['bundleName']), modules=[descriptor]),
                packages=[dict(moduleType='entry')])
    abc = bytes(4) + (64).to_bytes(4, 'little') + bytes(44)
    return {
        'module.json': dict(app=app, module=module),
        'pack.info': pack,
        'ets/modules.abc': b'PANDA\0\0\0' + zlib.adler32(abc).to_bytes(4, 'little') + abc,
        'resources.index': b'Restool 6.1'.ljust(128, b'\0') + (140).to_bytes(4, 'little') + bytes(8),
    }


def encode(parts, compression=zipfile.ZIP_STORED):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', compression=compression) as archive:
        for key, part in parts.items():
            archive.writestr(key, json.dumps(part) if isinstance(part, dict) else part)
    return stream.getvalue()


class ProjectHap(unittest.TestCase):
    def test_valid_offline_phone_entry(self):
        self.assertEqual(inspect_hap(encode(fixture())), ('org.example.ledger', 'LedgerAbility'))

    def test_only_supported_entry_and_privileges(self):
        for section, updates in [
            ('app', {'bundleName': 'org.example;exit'}), ('app', {'bundleName': 'com.huawei.fake'}),
            ('app', {'targetAPIVersion': 60000021}), ('app', {'minAPIVersion': True}),
            ('app', {'isSystemApp': True}), ('app', {'bundleType': 'shared'}),
            ('module', {'type': 'feature'}), ('module', {'deviceTypes': ['wearable']}),
            ('module', {'mainElement': 'Missing'}), ('module', {'dependencies': [{'name': 'lib'}]}),
            ('module', {'requestPermissions': [{'name': 'ohos.permission.INSTALL_BUNDLE'}]}),
            ('module', {'extensionAbilities': [{'type': 'accessibility'}]}),
        ]:
            with self.subTest(updates=updates), self.assertRaises(ValueError):
                parts = fixture()
                parts['module.json'][section].update(updates)
                inspect_hap(encode(parts))

    def test_ambiguous_or_unlaunchable(self):
        for change in ['duplicate', 'summary', 'packages', 'exported', 'skill', 'duplicate key']:
            parts = fixture()
            abilities = parts['module.json']['module']['abilities']
            if change == 'duplicate':
                abilities *= 2
            elif change == 'summary':
                parts['pack.info']['summary']['app']['bundleName'] = 'org.other.app'
            elif change == 'packages':
                parts['pack.info']['packages'] *= 2
            elif change == 'exported':
                abilities[0]['exported'] = False
            elif change == 'skill':
                abilities[0]['skills'] = []
            else:
                parts['module.json'] = '{"app": {}, ' + json.dumps(parts['module.json'])[1:]
            with self.subTest(change=change), self.assertRaises(ValueError):
                inspect_hap(encode(parts))

    def test_unsafe_archive_members(self):
        link = zipfile.ZipInfo('resources/link')
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for name in [link, 'resources/../module.json', 'resources//x', '/etc/passwd', 'resources/secret.P12',
                     'resources/keys.jks', 'resources/shim.so.3', 'libs/arm64/lib.so', 'ets/MODULES.ABC']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                inspect_hap(encode({**fixture(), name: b'item'}))
        for payload in (b'\x7fELFpayload', b'-----BEGIN PRIVATE KEY-----'):
            with self.assertRaises(ValueError):
                inspect_hap(encode({**fixture(), 'resources/media.dat': payload}))

    def test_incomplete_or_corrupt_build(self):
        parts = fixture()
        archive = encode(parts)
        for malformed in (b'', archive[:-1], archive+b'suffix', b'prefix'+archive,
                          archive.replace(b'PANDA', b'BROKE'), archive.replace(b'Restool', b'Invalid'),
                          encode(parts, zipfile.ZIP_DEFLATED)):
            with self.assertRaises(ValueError):
                inspect_hap(malformed)
        for key in parts:
            for data in (b'', b'{}', None):
                changed = parts.copy()
                if data is None:
                    del changed[key]
                else:
                    changed[key] = data
                with self.subTest(key=key, data=data), self.assertRaises(ValueError):
                    inspect_hap(encode(changed))


if __name__ == '__main__':
    unittest.main()
