"""Learn a small UI transition graph inside a frozen, human-reviewed scope.
Only exact approved buttons can be explored. No hardcoded coordinates or Back.
"""
from collections import Counter, deque
from dataclasses import dataclass,field
import json
from xml.etree import ElementTree

from autopilot import _locate, _require, _safe, _Step, _unique, PlanError


@dataclass(frozen=True)
class Scope:
    allowed: tuple
    goals: tuple
    fail_on: tuple
    limit: int
    metrics: dict=field(default_factory=dict,compare=False,repr=False)

    def describe(self):
        return ['仅可点击：'+'、'.join(self.allowed),'验证目标：'+'、'.join(self.goals),
                '发现即失败：'+'、'.join(self.fail_on),f'按实际界面选路 · 最多 {self.limit} 次点击']


def load_scope(raw,apk_sha):
    _require(type(raw) is bytes and 0<len(raw)<=8192,'scope_invalid')
    try:
        data=json.loads(raw.decode('utf8'),object_pairs_hook=_unique)
    except (ValueError,RecursionError):
        raise PlanError('scope_invalid') from None
    _require(type(data) is dict and set(data)=={'schema','apkSha256','allowed','goals','failOn','maxSteps'}
             and data['schema']=='clarvy.explore/1','scope_invalid')
    _require(type(apk_sha) is str and len(apk_sha)==64 and all(c in '0123456789abcdef' for c in apk_sha)
             and data['apkSha256']==apk_sha,'plan_digest')
    limit=data['maxSteps']
    _require(type(limit) is int and 1<=limit<=12,'scope_budget')
    labels=set()
    for key in ('allowed','goals','failOn'):
        items=data[key]
        _require(type(items) is list and 1<=len(items)<=8,'scope_invalid')
        for label in items:
            _require(type(label) is str and 1<=len(label)<=48 and label==label.strip()
                     and label.isprintable() and label not in labels and _safe(label),'scope_label')
            labels.add(label)
    scope=Scope(tuple(data['allowed']),tuple(data['goals']),tuple(data['failOn']),limit)
    scope.metrics.update(states=0,steps=0,limit=limit,reached=0,targets=len(scope.goals),trail=[])
    return scope


def inspect(raw,app,scope):
    # Reuse signed-plan parsing and all package, visibility, password, ancestor,
    # ambiguity and geometry checks. Fail closed on uncertain matches.
    def lookup(label,tap=False):
        try:
            return _locate(raw,app,_Step('tap' if tap else 'assert',label,''))
        except PlanError as exc:
            if exc.code not in ('plan_missing','plan_assertion'):
                raise
            return None
    for label in scope.fail_on:
        _require(lookup(label) is None,'explore_failure_marker')
    goals=tuple(i for i,x in enumerate(scope.goals) if lookup(x) is not None)
    buttons={}
    for i,label in enumerate(scope.allowed):
        args=lookup(label,True)
        if args is not None:
            buttons[i]=args
    # No dynamic feed content or labels in the state ID or persistent trace.
    root=ElementTree.fromstring(raw.decode('utf8').strip())
    for node in root.iter('node'):
        if node.get('text') in scope.allowed or node.get('content-desc') in scope.allowed:
            _require(node.get('class') in ('android.widget.Button','android.widget.TextView')
                     and node.get('checkable','false')=='false','explore_control')
    return (tuple(buttons),goals),buttons


class Frontier:
    """Prefer untried actions here, otherwise route to the nearest known frontier."""
    def __init__(self):
        self.edges={}
        self.uses=Counter()

    def choose(self,state):
        queue=deque([(state,None)])
        seen={state}
        while queue:
            current,via=queue.popleft()
            todo=[x for x in current[0] if (current,x) not in self.edges]
            if todo:
                if via is not None:
                    return via
                return min(todo,key=lambda x:(self.uses[x],x))
            for action in current[0]:
                target=self.edges[current,action]
                if target not in seen:
                    seen.add(target)
                    queue.append((target,action if via is None else via))
        raise PlanError('explore_exhausted')


def explore(scope,app,tree,act,progress,check):
    graph=Frontier()
    ids={}
    covered=set()
    pending=None
    result=scope.metrics
    _require(not result['states'],'explore_replay')
    while True:
        check()
        state,available=inspect(tree(),app,scope)
        check()
        here=ids.setdefault(state,len(ids))
        if pending is not None:
            previous,choice=pending
            result['trail'].append([ids[previous],choice,here])
            # If an edge has changed, learn the new target instead of following
            # an obsolete path. The absolute input budget is never extended.
            graph.edges[previous,choice]=state
            covered.update(state[1])
        result.update(states=len(ids),reached=len(covered))
        progress(result['steps'],scope.limit)
        if len(covered)==len(scope.goals):
            return
        _require(result['steps']<scope.limit,'explore_budget')
        choice=graph.choose(state)
        check()
        _require(act('tap',available[choice]) is True,'explore_input')
        result['steps']+=1
        graph.uses[choice]+=1
        pending=state,choice
