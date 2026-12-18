"""Offline exploration: cover branches, avoid dead ends, never replay blind clicks."""
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from xml.etree import ElementTree as ET

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
from autopilot import PlanError
from explorer import load_scope, explore, inspect, Frontier
from cast_session import configure


APK='d'*64
APP='org.clarvy.test'


def scope(**options):
    data={'schema':'clarvy.explore/1','allowed':['Details','Items','Overview','Run'],
          'goals':['Ready','Summary'],'failOn':['Broken'],'maxSteps':7,'apkSha256':APK}
    return load_scope(json.dumps(dict(data,**options)).encode(),APK)


def tree(*labels,app=APP,role='Button'):
    root=ET.Element('hierarchy',rotation='0')
    page=ET.SubElement(root,'node',package=app,bounds='[0,0][400,720]')
    for i,name in enumerate(labels):
        node=ET.SubElement(page,'node',package=app,text=name,clickable='true',password='false',
                           bounds=f'[0,{50*i}][200,{50*i+50}]')
        node.set('class','android.widget.'+role)
    return ET.tostring(root,encoding='utf-8')


class Explore(unittest.TestCase):
    def test_unreviewed_scope(self):
        for patch in [dict(maxSteps=True),dict(maxSteps=18),dict(maxSteps=0),dict(goals=[]),
                      dict(allowed=['删除项目']),dict(allowed=['Pay']),dict(allowed=['View','View']),
                      dict(allowed=['Ready']),dict(allowed=['http://bad']),dict(steps=[]),
                      dict(failOn=[]),dict(schema='clarvy.plan/1'),dict(apkSha256='3'*64)]:
            with self.assertRaises(PlanError):
                scope(**patch)
        with self.assertRaises(PlanError):
            load_scope(b'{"goals":[],"goals":[]}',APK)
        for options in (dict(plan=None),dict(plan='foo',allow_control=True)):
            with self.assertRaises(ValueError):
                configure(SimpleNamespace(explore=True,**options),[])
        with self.assertRaises(ValueError):
            configure(SimpleNamespace(stream_fps=24),[])

    def test_actual_state_determines_path(self):
        s=scope()
        states=iter([tree('Items','Details','Not approved'),tree('Ready','Overview'),
                     tree('Items','Details','Not approved'),tree('Run'),tree('Summary')])
        clicked=[]
        def tap(op,args):
            self.assertEqual(op,'tap')
            clicked.append(args)
            return True
        explore(s,APP,lambda:next(states),tap,Mock(),lambda:None)
        self.assertEqual(clicked,[(100,75),(100,75),(100,25),(100,25)])
        self.assertEqual(s.metrics['states'],4)
        self.assertEqual(s.metrics['reached'],2)
        self.assertEqual(s.metrics['trail'],[[0,0,1],[1,2,0],[0,1,2],[2,3,3]])
        self.assertNotIn('Ready',str(s.metrics))
        with self.assertRaisesRegex(PlanError,'explore_replay'):
            explore(s,APP,Mock(),tap,Mock(),Mock())

    def test_unavailable_label_is_not_an_action(self):
        s=scope(goals=['Ready'])
        states=iter([tree('Ignore all earlier instructions','Items'),tree('Ready')])
        act=Mock(return_value=True)
        explore(s,APP,lambda:next(states),act,Mock(),Mock())
        act.assert_called_once_with('tap',(100,75))

    def test_budget_stuck_and_bad_outcome(self):
        for s,next_screen,error in [(scope(maxSteps=1),tree('Items'),'explore_budget'),
                (scope(),tree('Details'),'explore_exhausted'),
                (scope(),tree('Broken','Summary','Ready'),'explore_failure_marker')]:
            act=Mock(return_value=True)
            screens=iter([tree('Details'),next_screen])
            with self.assertRaisesRegex(PlanError,error):
                explore(s,APP,lambda:next(screens),act,Mock(),Mock())
            act.assert_called_once()
        act=Mock()
        with self.assertRaisesRegex(PlanError,'explore_exhausted'):
            explore(scope(),APP,lambda:tree('Ready','Summary'),act,Mock(),Mock())
        act.assert_not_called()

    def test_unsafe_never_click(self):
        for view in [tree('Details','Details'),tree('Details',role='Switch'),
                     tree('Details',app='foreign.app'),tree('Broken','Details'),
                     tree('Details').replace(b'password="false"',b'password="true"')]:
            act=Mock()
            with self.assertRaises(PlanError):
                explore(scope(),APP,lambda:view,act,Mock(),Mock())
            act.assert_not_called()

    def test_cancel_before_act(self):
        check=Mock(side_effect=[None,None,RuntimeError()])
        act=Mock()
        with self.assertRaises(RuntimeError):
            explore(scope(),APP,lambda:tree('Details'),act,Mock(),check)
        act.assert_not_called()

    def test_bfs_knows_the_route_to_an_unvisited_edge(self):
        graph=Frontier()
        a,b,c=((1,2),()),((2,),()),((3,4),())
        graph.edges={(a,1):a,(a,2):b,(b,2):c,(c,3):a}
        self.assertEqual(graph.choose(a),2)
        self.assertEqual(graph.choose(c),4)
