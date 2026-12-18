"""Opt-in connections to one specified LAN device; no discovery or port activation.

Call connection() inside the local per-device lease. The user must also exclude
other programs that might replace the SDK transport for the same address.
"""
from contextlib import contextmanager
from ipaddress import IPv4Address, IPv4Network
import re

_NETWORKS = tuple(map(IPv4Network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))


class WirelessError(RuntimeError):
    """Only user-safe messages, never a device address, pairing code or raw SDK output."""


def endpoint(value: str) -> str:
    message = '请填写局域网设备的私有 IPv4 和明确端口，例如 192.168.1.20:37185'
    if not isinstance(value, str) or not re.fullmatch(r'[0-9.]{7,15}:[1-9][0-9]{0,4}', value):
        raise WirelessError(message)
    host, port = value.split(':')
    try:
        ip = IPv4Address(host)
    except ValueError:
        raise WirelessError(message) from None
    # Without the LAN netmask, conservatively exclude common network/broadcast
    # endings. The user must still supply a single device's own displayed IP.
    if (str(ip) != host or not any(ip in network for network in _NETWORKS)
            or ip.packed[-1] in (0, 255) or int(port) > 65535):
        raise WirelessError(message)
    return value


def pair(run, address: str, code: str):
    """One Android wireless debugging pairing attempt. Never put the code in argv."""
    address = endpoint(address)
    if not isinstance(code, str) or not re.fullmatch('[0-9]{6}', code):
        raise WirelessError('请在本机输入手机显示的六位数字配对码')
    message = '无法确认 Android 配对。请在手机上核对配对状态、配对端口和配对码有效期'
    try:
        reply = run(['pair', address], timeout=30, input_bytes=code.encode('ascii') + b'\n')
    except Exception:
        raise WirelessError(message) from None
    pattern = (rb'(?:Enter pairing code:\s*)?Successfully paired to ' + re.escape(address.encode('ascii'))
               + rb'(?: \[guid=[^\]\r\n]{1,256}\])?')
    if not isinstance(reply, bytes) or not re.fullmatch(pattern, reply.strip()):
        raise WirelessError(message)


def _state(devices, run, address):
    try:
        return devices(run).get(address)
    except Exception:
        raise WirelessError('无法核实指定设备的连接状态，请在本机检查调试工具') from None


def _connect(target, run, address):
    addr = address.encode('ascii')
    if target == 'android':
        args = ['connect', address]
        fresh = (b'connected to ' + addr,)
        existing = (b'already connected to ' + addr,)
    else:
        args = ['tconn', address]
        fresh = (b'Connect OK', b'Connect OK.')
        existing = (b'[Info]Target is connected, repeat operation.',)
    message = '无法确认无线连接，请核对设备、调试授权和连接端口；若工具已连接，请在本机核查'
    try:
        reply = run(args, timeout=20).strip()
    except Exception:
        raise WirelessError(message) from None
    if reply in fresh:
        return True
    if reply in existing:
        return False
    # Both SDKs may report failure with an exit status of zero. Never claim
    # ownership or issue a disconnect after an ambiguous/failed response.
    raise WirelessError(message)


def _disconnect(target, run, devices, address):
    args = ['disconnect', address] if target == 'android' else ['tconn', address, '-remove']
    try:
        run(args, timeout=10)
        if _state(devices, run, address) is None:
            return
    except Exception:
        pass
    raise WirelessError('无法确认本次无线连接已断开。请在本机核实，只断开指定目标')


@contextmanager
def connection(target: str, run, devices, address: str):
    """Borrow an existing ready connection or own a positively acknowledged new one."""
    address = endpoint(address)
    if target not in ('android', 'harmony'):
        raise WirelessError('仅支持 Android 和鸿蒙无线调试')
    state = _state(devices, run, address)
    if state is not None:
        if state != 'ready':
            raise WirelessError('已有连接未就绪或未授权，请先核对设备上的确认提示')
        yield address
        return

    owned = _connect(target, run, address)
    try:
        if _state(devices, run, address) != 'ready':
            raise WirelessError('指定地址未显示为已授权设备，请核对连接端口和设备状态')
        yield address
    finally:
        if owned:
            _disconnect(target, run, devices, address)
