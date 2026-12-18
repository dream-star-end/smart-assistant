"""Run AppKit's fixed native plans on a clean, disposable, authorized worker only."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
import zipfile


def _require(condition):
    if not condition:
        raise ValueError('incomplete evidence')


def _file(path, anchor, size):
    _require(path.resolve() == path and path.is_relative_to(anchor) and path.is_file())
    info = path.stat()
    _require(info.st_nlink == 1 and 0 < info.st_size <= size)
    return path


def _command(kit, root, target, work, action):
    # The project can execute code. No shell, SDK installation, device or signing command.
    dest = work/action
    _require(not os.path.lexists(dest))
    env = {k:v for k,v in os.environ.items() if k in {
        'PATH','HOME','TMP','TMPDIR','TEMP','SYSTEMROOT','USERPROFILE','LANG','LC_ALL',
        'JAVA_HOME','ANDROID_HOME','ANDROID_SDK_ROOT','DEVECO_CLI_CLT_PATH','USER','LOGNAME'}}
    proc = subprocess.run([sys.executable,'-I','-B',str(kit),action,'--isolated','--target',target,
                           '--root',str(root),'--out',str(dest)], env=env, cwd=work, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=960)
    report = json.loads(_file(dest/'report.json',work,256*1024).read_bytes())
    _require(report['schema']=='clarvy.app/1' and len(report['results'])==1)
    item = report['results'][0]
    success = 'built' if action=='build' else 'tested'
    _require(item['target']==target and item['action']==action and item['state'] in (success,'failed')
             and proc.returncode == int(item['state']=='failed'))
    return item


def _log(work, target, action):
    path = _file(work/action/target/'private.log', work, 16*1024**2)
    return path.read_text(encoding='utf-8', errors='replace')


def _compiler_error(log, target):
    # A generic Gradle/Hvigor nonzero exit could be SDK, repository or infrastructure trouble.
    if target=='android':
        return re.search(r'(?im)(?:\.java:\d+:\s*error:|^e:\s+[^\r\n]*\.kt:\d+:\d+\b)',log)
    return re.search(r'(?im)\.ets:\d+:\d+[^\r\n]*\berror\b|arkts:\s*error[^\r\n]*\.ets:\d+',log)


def _verify_package(path, target, digest):
    sha = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda:f.read(1024**2),b''):
            sha.update(block)
    _require(digest == sha.hexdigest())
    with zipfile.ZipFile(path) as z:
        entries = z.infolist()
        _require(len(entries)==len(set(z.namelist())) and sum(i.file_size for i in entries)<1024**3)
        if target=='android':
            _require(z.getinfo('classes.dex').file_size>=112)
            with z.open('classes.dex') as dex, z.open('AndroidManifest.xml') as manifest:
                _require(re.fullmatch(rb'dex\n\d{3}\x00',dex.read(8)) and manifest.read(4)==b'\x03\0\x08\0')
        else:
            _require(z.getinfo('module.json').file_size<=1024**2 and z.getinfo('resources.index').file_size>0)
            data = json.loads(z.read('module.json'))
            entry = data['module']
            _require(data['app']['bundleName'] and entry['type']=='entry' and entry['mainElement']
                     and any(a.get('name')==entry['mainElement'] for a in entry['abilities']))
            with z.open('ets/modules.abc') as abc:
                _require(abc.read(8)==b'PANDA\0\0\0')
        _require(z.testzip() is None)


def _reports(root):
    results = []
    for prefix in ('','android','mobile','mobile/android','android/android'):
        folder = root/prefix/'app/build/test-results/testDebugUnitTest'
        _require(folder.resolve()==folder)
        if folder.exists():
            _require(folder.is_dir())
            results.extend(folder.glob('TEST-*.xml'))
    return results


def _junit(root, since):
    files = _reports(root)
    _require(0 < len(files) <= 1024 and len({f.parent for f in files})==1)
    tests, failures, total = [], 0, 0
    for f in files:
        _file(f, root, 4*1024**2)
        total += f.stat().st_size
        _require(total<=32*1024**2 and f.stat().st_mtime_ns>=since-2_000_000_000)
        data = f.read_bytes().decode('utf-8')
        _require('<!DOCTYPE' not in data and '<!ENTITY' not in data)
        suite = ET.fromstring(data)
        cases = suite.findall('testcase')
        _require(suite.tag=='testsuite' and cases and int(suite.attrib['tests'])==len(cases)
                 and int(suite.get('skipped','0'))==0 and suite.find('.//skipped') is None)
        for tag in ('failure','error'):
            found = len(suite.findall('testcase/'+tag))
            _require(found==len(suite.findall('.//'+tag)) and int(suite.get(tag+'s',str(found)))==found)
            failures += found
        for case in cases:
            ident = [case.attrib[k] for k in ('classname','name')]
            _require(all(part.strip() for part in ident) and case.get('status','run')=='run')
            tests.append(ident)
    # Sorted multiset: class, name and duplicate count, not durations, messages or raw traces.
    payload = json.dumps(sorted(tests),separators=(',',':')).encode()
    return len(tests), hashlib.sha256(payload).hexdigest(), failures


def run_native(kit: Path, root: Path, target: str, work: Path) -> dict:
    """The caller provides distinct absolute paths, an empty work dir and the isolated source copy."""
    result = dict(checks=[], artifactSha256='', testSetSha256='', tests=0)
    current = 'native_input'

    def finish(state, code):
        if state!='passed':
            result['checks'].append(dict(id=current,passed=False,code=code))
        return dict(result,state=state,code=code)

    try:
        _require(target in ('android','harmony') and all(p.is_dir() and p.resolve()==p for p in (root,kit,work))
                 and not root.is_relative_to(work) and not work.is_relative_to(root)
                 and not kit.is_relative_to(root) and not any(work.iterdir()))
        current = target+'_build'
        if target=='android' and _reports(root):
            return finish('blocked','stale_junit')
        built = _command(kit,root,target,work,'build')
        if built['state']=='failed':
            if _compiler_error(_log(work,target,'build'),target):
                return finish('failed','compile_error')
            return finish('blocked','build_unconfirmed')
        result['checks'].append(dict(id=current,passed=True,code='ok'))
        suffix = 'apk' if target=='android' else 'hap'
        current = suffix+'_structure'
        name = target+'/artifact.'+suffix
        _require(built['file']==str(Path(name)))
        artifact = _file(work/'build'/name,work,512*1024**2)
        _verify_package(artifact,target,built['sha256'])
        result['artifactSha256'] = built['sha256']
        result['checks'].append(dict(id=current,passed=True,code='ok'))
        if target=='harmony':
            return finish('passed','hap_structure_only')
        current = 'android_junit'
        if _reports(root):
            return finish('blocked','stale_junit')
        since = time.time_ns()
        report = _command(kit,root,target,work,'test')
        log = _log(work,target,'test')
        tasks = re.findall(r'(?m)^\s*> Task :app:testDebugUnitTest([^\r\n]*)$',log)
        # Gradle 9 prints a start line, failing test names, then the FAILED terminator.
        # Do not accept duplicate successes or cached/skipped/ambiguous executions.
        if [s.strip() for s in tasks]==['','FAILED'] and report['state']=='failed':
            tasks=['FAILED']
        if len(tasks)!=1 or tasks[0].strip() not in ('','FAILED'):
            if report['state']=='failed' and _compiler_error(log,target):
                return finish('failed','compile_error')
            return finish('blocked','junit_not_executed')
        count, fingerprint, failures = _junit(root,since)
        result.update(tests=count,testSetSha256=fingerprint)
        if failures:
            return finish('failed','junit_failure')
        _require(report['state']=='tested' and not tasks[0].strip())
        result['checks'].append(dict(id=current,passed=True,code='ok'))
        return finish('passed','ok')
    except (ValueError,OSError,TypeError,KeyError,AttributeError,IndexError,RuntimeError,
            ET.ParseError,zipfile.BadZipFile,subprocess.SubprocessError):
        return finish('blocked','native_evidence_missing')
