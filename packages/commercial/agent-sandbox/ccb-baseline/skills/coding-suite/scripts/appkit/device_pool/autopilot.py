"""Reviewable steps proposed in chat. No execution of model code, shell, selectors or URLs.

The caller must bind approval to these exact bytes and the verified APK, recheck
the foreground and input lease on every operation, and bound device calls.
"""
from dataclasses import dataclass
import json
import re
import unicodedata
from xml.etree import ElementTree


class PlanError(Exception):
    def __init__(self,code):
        super().__init__(code)
        self.code=code


def _require(ok,code='plan_invalid'):
    if not ok:
        raise PlanError(code)


@dataclass(frozen=True)
class _Step:
    op: str
    target: str
    value: str


def _unique(pairs):
    data=dict(pairs)
    _require(len(data)==len(pairs))
    return data


def _safe(label):
    # Additional guardrails, not a replacement for human review of the test app.
    key=''.join(c for c in unicodedata.normalize('NFKC',label).casefold() if c.isalnum())
    return not re.search(
        '支付|付款|转账|购买|订阅|提现|汇款|密码|口令|验证码|登录|授权|删除|清空|卸载|权限|相机|拍摄|分享|发送'
        '|password|passcode|otp|signin|login|checkout|payment|purchase|transfer|subscribe|'
        'delete|uninstall|permission|camera|share|send|unlock|^pin$|^pay$|https?',key)


def load_plan(raw:bytes,apk_sha:str):
    _require(type(raw) is bytes and 0<len(raw)<=8192)
    try:
        data=json.loads(raw.decode('utf-8'),object_pairs_hook=_unique)
    except (ValueError,RecursionError):
        raise PlanError('plan_invalid') from None
    _require(type(data) is dict and set(data)=={'schema','apkSha256','steps'}
             and data['schema']=='clarvy.plan/1')
    _require(type(apk_sha) is str and re.fullmatch('[a-f0-9]{64}',apk_sha)
             and data['apkSha256']==apk_sha,'plan_digest')
    steps=data['steps']
    _require(type(steps) is list and 2<=len(steps)<=10)
    plan=[]
    for step in steps:
        _require(type(step) is dict and step.get('op') in ('tap','text','swipe','assert'))
        op,target=step['op'],step.get('target')
        _require(type(target) is str and 1<=len(target)<=96 and target.strip()==target
                 and target.isprintable() and _safe(target))
        keys={'op','target'}
        value=''
        if op=='text':
            keys.add('value')
            value=step.get('value')
            _require(plan and plan[-1].op=='tap' and plan[-1].target==target
                     and type(value) is str and re.fullmatch('[A-Za-z][A-Za-z0-9_-]{0,31}',value))
        if op=='swipe':
            keys.add('direction')
            value=step.get('direction')
            _require(value in ('up','down'))
        _require(set(step)==keys)
        plan.append(_Step(op,target,value))
    _require(plan[-1].op=='assert' and any(s.op!='assert' for s in plan))
    return tuple(plan)


def describe(plan):
    """For the authenticated review UI only. Never put these labels in receipts."""
    result=[]
    for s in plan:
        label='「'+s.target+'」'
        if s.op=='tap':
            result.append('点按'+label)
        elif s.op=='text':
            result.append('在'+label+'输入「'+s.value+'」')
        elif s.op=='swipe':
            result.append('在'+label+'所在区域向'+('上' if s.value=='up' else '下')+'滑动')
        else:
            result.append('确认可见'+label)
    return result


def _bounds(node):
    m=re.fullmatch(r'\[([0-9]{1,4}),([0-9]{1,4})\]\[([0-9]{1,4}),([0-9]{1,4})\]',
                   node.get('bounds',''))
    _require(m,'plan_bounds')
    x,y,x2,y2=map(int,m.groups())
    _require(x<x2<=8192 and y<y2<=8192,'plan_bounds')
    return x,y,x2,y2


def _locate(raw,app,step):
    _require(type(raw) is bytes and 0<len(raw)<=1024**2 and b'<!' not in raw and b'\0' not in raw,
             'plan_tree')
    try:
        xml=raw.decode('utf-8').strip()
        xml=re.sub(r'UI (?:hierchary|hierarchy) dumped to: /dev/tty\Z','',xml)
        doc=ElementTree.fromstring(xml)
    except (ValueError,LookupError,ElementTree.ParseError):
        raise PlanError('plan_tree') from None
    _require(doc.tag=='hierarchy' and len(doc)==1 and doc.get('rotation')=='0','plan_tree')
    pending=[(doc[0],())]
    match=None
    count=0
    while pending:
        node,parents=pending.pop()
        count+=1
        _require(node.tag=='node' and count<=2048 and len(parents)<64,'plan_tree')
        _require(node.get('package')==app and node.get('password','false')=='false','plan_unsafe')
        if step.target in (node.get('text'),node.get('content-desc')):
            _require(match is None,'plan_ambiguous')
            match=parents+(node,)
        pending.extend((child,parents+(node,)) for child in node)
    _require(match,'plan_assertion' if step.op=='assert' else 'plan_missing')
    rect=(0,0,8192,8192)
    scroll=None
    for node in match:
        _require(all(node.get(key,'true')=='true' for key in
                     ('visible','visible-to-user','displayed','enabled')),'plan_hidden')
        _require(all(_safe(node.get(key,'')) for key in ('text','hint','content-desc','resource-id')),
                 'plan_unsafe')
        x,y,x2,y2=_bounds(node)
        _require(rect[0]<=x and rect[1]<=y and x2<=rect[2] and y2<=rect[3],'plan_bounds')
        rect=(x,y,x2,y2)
        if node.get('scrollable')=='true' and node.get('class') in (
                'android.widget.ScrollView','android.widget.ListView','androidx.recyclerview.widget.RecyclerView'):
            scroll=rect
    if step.op=='tap':
        _require(node.get('clickable')=='true' and node.get('password')=='false','plan_unsafe')
        return ((x+x2)//2,(y+y2)//2)
    if step.op=='text':
        _require(node.get('focused')=='true' and node.get('class')=='android.widget.EditText'
                 and node.get('password')=='false','plan_focus')
        return (step.value,)
    if step.op=='swipe':
        _require(scroll and scroll[3]-scroll[1]>=120,'plan_scroll')
        left,top,right,bottom=scroll
        center=(left+right)//2
        margin=(bottom-top)//4
        a,b=top+margin,bottom-margin
        if step.value=='up':
            a,b=b,a
        return (center,a,center,b)
    return ()


def run_plan(plan,app:str,tree,act,progress,check):
    """One fresh tree per step. No retries on stale focus, ambiguous UI or failed input."""
    _require(type(app) is str and len(app)<=200
             and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+',app))
    for index,step in enumerate(plan,1):
        check()
        args=_locate(tree(),app,step)
        check()
        if step.op!='assert':
            act(step.op,args)
            check()
        progress(index,len(plan))
