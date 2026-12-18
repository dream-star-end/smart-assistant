"""Developer-local setup wizard; no SDK calls on page load."""
from contextlib import ExitStack
import time

import link
import wireless
from session import Rejected, check


class Desktop:
    def __init__(self):
        self.deadline = time.monotonic()+300
        self.stack = ExitStack()
        self.session = None
        self.stopped = False
        self.pair_attempts = 0

    def active(self):
        return not self.stopped and (self.session.active() if self.session else time.monotonic() < self.deadline)

    def __enter__(self):
        return self

    def __exit__(self,*args):
        self.stopped = True
        self.stack.close()

    def call(self, op, body):
        # The server serializes requests. No re-targeting after successful connection.
        check(self.active(), '会话已结束，请重新打开工具')
        if self.session:
            check(op not in ('devices','open','pair'), '已绑定目标，请先结束会话')
            return self.session.call(op,body)
        check(type(body) is dict)
        try:
            if op == 'stop' and not body:
                self.stopped = True
            elif op == 'devices' and set(body) == {'target'}:
                rows = link.devices(body['target'])
                return {'devices':[{'id':serial,'state':state} for serial,state in rows.items()
                                   if ':' not in serial and '_adb-tls-' not in serial]}
            elif op == 'pair' and set(body) == {'address','code'}:
                check(self.pair_attempts < 3, '配对尝试已达上限，请核实设备后重新启动')
                self.pair_attempts += 1
                link.pair(body['address'],body.pop('code'))
            elif op == 'open' and set(body) == {'target','mode','device','app','ability','isolated'}:
                opt = link.options(**body)
                self.session = self.stack.enter_context(link.open_device(opt))
            else:
                raise Rejected('仅允许列出、配对或连接指定设备')
            return {'ok':True}
        except wireless.WirelessError as exc:
            raise Rejected(str(exc)) from None
        except (RuntimeError,OSError):
            raise Rejected('工具未就绪，请检查本机 SDK 和设备授权') from None
