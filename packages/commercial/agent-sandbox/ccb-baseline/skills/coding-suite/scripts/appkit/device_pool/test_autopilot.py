"""No ADB or external services. Model the API 29 XML contract at the device boundary."""
import json
import unittest
from unittest.mock import Mock

from autopilot import PlanError, describe, load_plan, run_plan


APP='org.example.test'
SHA='a'*64
FIELD='巡检地点（必填）'
VALUE='KVM1372'
TAP=dict(op='tap',target=FIELD)
TYPE=dict(op='text',target=FIELD,value=VALUE)
VERIFY=dict(op='assert',target=VALUE)


def encode(steps,**extra):
    doc=dict(schema='clarvy.plan/1',apkSha256=SHA,steps=steps)
    doc.update(extra)
    return json.dumps(doc).encode()


def frame(children='',**props):
    field={'class':'android.widget.EditText','package':APP,'text':'','content-desc':FIELD,
           'enabled':'true','clickable':'true','focused':'false','password':'false',
           'bounds':'[36,270][444,336]'}
    field.update(props)
    attrs=' '.join(f'{k}="{v}"' for k,v in field.items())
    return (f"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n"
            f'<hierarchy rotation="0"><node package="{APP}" bounds="[0,0][480,800]">'
            f'<node class="android.widget.ScrollView" package="{APP}" scrollable="true" '
            f'bounds="[0,36][480,728]"><node {attrs}/>{children}</node></node></hierarchy>'
            'UI hierchary dumped to: /dev/tty\r\n').encode()


class AutoTest(unittest.TestCase):
    def setUp(self):
        self.steps=[TAP,TYPE,VERIFY]
        self.plan=load_plan(encode(self.steps),SHA)
        self.act=Mock()
        self.progress=Mock()

    def perform(self,screens,check=lambda:None):
        tree=Mock(side_effect=screens)
        run_plan(self.plan,APP,tree,self.act,self.progress,check)
        self.assertEqual(tree.call_count,len(self.plan))

    def test_semantic_actions_and_postcondition(self):
        self.assertEqual(len(describe(self.plan)),3)
        self.assertIn(VALUE,describe(self.plan)[1])
        self.assertIn(FIELD,describe(self.plan)[0])
        self.perform([frame(text=FIELD),frame(focused='true'),frame(text=VALUE)])
        self.assertEqual([c.args for c in self.act.call_args_list],
                         [('tap',(240,303)),('text',(VALUE,))])
        self.assertEqual([c.args for c in self.progress.call_args_list],[(1,3),(2,3),(3,3)])

    def test_readonly_swipe_anchor_is_bound_to_scroll_area(self):
        step=dict(op='swipe',target=FIELD,direction='up')
        self.plan=load_plan(encode([step,VERIFY]),SHA)
        self.perform([frame(),frame(text=VALUE)])
        op,(x,y,x2,y2)=self.act.call_args.args
        self.assertEqual((op,x,x2),('swipe',240,240))
        self.assertTrue(36<y2<y<728)
        self.act.reset_mock()
        with self.assertRaises(PlanError):
            self.perform([frame().replace(b'scrollable="true"',b'scrollable="false"')])
        self.act.assert_not_called()

    def test_invalid_structure_or_digest(self):
        good=encode(self.steps)
        for raw in [good+b' ',good[:-1],good.replace(b'"steps":',b'"steps":[],"steps":'),
                    b'\xff',b'['*8000,encode(self.steps,apkSha256='b'*64),
                    encode(self.steps,command='echo'),encode(self.steps,schema='other'),
                    encode([]),encode([TAP]),encode([VERIFY]),encode([TYPE,VERIFY]),
                    encode([dict(TAP,target='other'),TYPE,VERIFY]),encode([TAP,TYPE]),
                    encode([TAP]*10+[VERIFY]),encode([dict(TAP,x=1),VERIFY]),
                    encode([dict(TAP,op='shell'),VERIFY]),encode([None,VERIFY]),
                    encode([dict(TAP,op=[]),VERIFY]),encode([dict(TAP,target='a\u202Eb'),VERIFY]),
                    encode([dict(TAP,target='确 认 支 付'),VERIFY]),
                    encode([dict(TAP,target='PASSWORD'),VERIFY]),
                    encode([dict(TAP,target=''),VERIFY])]:
            if raw==good+b' ':
                raw+=b' '*65536
            with self.subTest(length=len(raw)),self.assertRaises(PlanError):
                load_plan(raw,SHA)
        with self.assertRaises(PlanError):
            load_plan(good,'a')

    def test_non_literal_input(self):
        for value in ['x;id','x%sy','$(id)','x/y','a b','--user','a\n','x'*33,'A中',None]:
            with self.assertRaises(PlanError):
                load_plan(encode([TAP,dict(TYPE,value=value),VERIFY]),SHA)

    def test_invalid_tree_never_touches_device(self):
        duplicate=f'<node package="{APP}" text="{FIELD}" bounds="[1,1][10,10]"/>'
        for data in [frame(duplicate),frame(password='true'),frame(enabled='false'),
                     frame(package='org.other.app'),frame(clickable='false'),frame(text='验证码'),
                     frame(bounds='[4,9][4,40]'),frame(bounds='[418,37][500,400]'),
                     frame(bounds='[0,0][8,25]'),frame(**{'visible-to-user':'false'}),
                     frame().replace(b'rotation="0"',b'rotation="1"'),
                     b'<!DOCTYPE foo>'+frame(),frame()+b'garbage',b'invalid',b'x'*1048577]:
            with self.assertRaises(PlanError) as ctx:
                self.perform([data])
            self.assertNotIn(FIELD,str(ctx.exception))
            self.act.assert_not_called()
            self.progress.assert_not_called()

    def test_focus_loss_or_wrong_control_cannot_type(self):
        for data in [frame(),frame(focused='true',password='true'),
                     frame(focused='true',**{'class':'android.widget.Button'})]:
            with self.assertRaises(PlanError):
                self.perform([frame(),data])
            self.act.assert_called_once_with('tap',(240,303))
            self.act.reset_mock()

    def test_failed_assertion_not_counted(self):
        with self.assertRaises(PlanError) as ctx:
            self.perform([frame(),frame(focused='true'),frame(text='wrong')])
        self.assertEqual(ctx.exception.code,'plan_assertion')
        self.assertNotIn(VALUE,str(ctx.exception))
        self.assertEqual(self.progress.call_count,2)

    def test_stop_after_read_fences_action(self):
        check=Mock(side_effect=[None,RuntimeError('cancelled')])
        with self.assertRaises(RuntimeError):
            self.perform([frame()],check)
        self.act.assert_not_called()
        self.progress.assert_not_called()
