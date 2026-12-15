import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { MUSIC_BROWSER } from '../music.js'
import { PRODUCER_BINDING } from '../producer.js'

const id = 'aacdb9d5-cd12-4d3f-9dfa-f6c9d653c461'
const msg = '3975b8dd-8bed-4ca2-816f-1e65f59724bb'
const base = 'https://www.flowmusic.app/session/'
const route = base + id + '?side=1'
const key = id + ':user-msg-' + msg

it('binds the song to a specific side session and reply, not its title or library position', () => {
  const { bindTurn, validSong } = runInNewContext(PRODUCER_BINDING + ';({bindTurn,validSong})')
  const prefix = bindTurn(route, key)
  assert.equal(prefix, id + ':producer-after-user-msg-' + msg + '-')
  assert.ok(!(id + ':producer-after-user-msg-' + id + '-0').startsWith(prefix))
  for (const wrong of [base+id,route+'#x',route.replace(id,msg),route.replace('.app/', '.app.invalid/'),base+'?side=1'])
    assert.equal(bindTurn(wrong,key), null)
  assert.equal(bindTurn(route, key+'"]'), null)
  assert.equal(bindTurn(route, id+':producer-after-user-msg-'+msg+'-0'), null)
  assert.ok(validSong('song-'+msg))
  assert.ok(!validSong('song-'+msg+',button'))
})

// Exercise the shipped browser program against a representative Producer turn.
// The mock has no shared-library download path or classic composer.
async function run(fault = '', input: unknown = { sound: 'TEST_STYLE', lyrics: 'TEST_LYRICS', instrumental: false }) {
  let url = base+id
  let sent = ''
  let submissions = 0
  let reads = 0
  let saved = 0
  let closed = 0
  let editor = ''
  let edited = false
  const commits: string[] = []
  const actionCount = (name: string) => {
    if (!editor) return 0
    if (name === 'More '+editor+' options') return Number(fault !== 'wrong options')
    if (name === 'Close') return Number(fault === 'both actions' || (fault !== 'legacy' && !edited) || fault === 'no done')
    if (name === 'Done') return Number(fault === 'legacy' || fault === 'both actions' || (edited && fault !== 'no done'))
    return 0
  }
  const fields = new Map<string,string>()
  const item = (s: string): any => ({
    first: () => item(s), last: () => item(s), or: () => item(s), and: () => item(s),
    filter: ({has}: {has: {selector:string}}) => {
      if (s !== 'dialog') return item(s)
      const expected = editor === 'style' ? 'Describe the instruments' : 'Write your lyrics'
      return item(has.selector.includes(expected) && fault !== 'wrong dialog' ? 'editor' : 'missing')
    },
    selector: s,
    getByRole: (_role:string,opts:{name:string}) => item(s === 'editor' ? 'local:'+opts.name : 'missing'),
    locator: (name:string) => item(name),
    getByText: (text:string) => item(text === sent ? 'owned' : 'member'),
    isVisible: async () => {
      if (s.startsWith('local:')) return actionCount(s.slice(6)) === 1
      if (s === 'Done') return fault === 'wrong dialog' || actionCount(s) === 1
      return !['Open compose panel','guest','missing'].includes(s)
    },
    waitFor: async () => {},
    hover: async () => {},
    count: async () => {
      if (s.includes('Remove ') || s === 'missing') return 0
      if (s === 'dialog') return editor ? (fault === 'two dialogs' ? 2 : 1) : 0
      if (s.startsWith('local:')) return actionCount(s.slice(6))
      if (s.includes('[data-turn-key],')) return Number(fault === 'history')
      if (s.includes('Open lyrics')) return Number(fields.has('lyrics'))
      if (s.includes('producer-after-user-msg')) return fault === 'ambiguous' ? 2 : 1
      if (s==='owned' && fault==='wrong nonce') return 0
      return 1
    },
    getAttribute: async (name:string) => ({
      'data-turn-key':fault==='other session' ? msg+':user-msg-'+id : key,
      id:'song-'+msg, 'aria-label':'More options for Different title', 'aria-expanded':'true',
    } as Record<string,string>)[name],
    isEnabled: async () => s.startsWith('local:') ? fault !== 'disabled' : fault==='draft',
    isEditable: async () => fault !== 'read only',
    inputValue: async () => fault === 'style draft' && s.includes('Describe the instruments') ? 'old' : fields.get(s) ?? '',
    fill: async (v:string) => {
      if (editor) edited = true
      fields.set(s,v)
      if (s.includes('Chat message')) sent=v
      if (s.includes('Write your lyrics')) fields.set('lyrics',v)
    },
    click: async () => {
      if (s === 'Style' || s === 'Lyrics') {
        editor = s.toLowerCase()
        edited = false
        if (fault === 'wrong route') url = base+msg
      }
      if (s.endsWith('Close')) assert.fail('Close must never commit data')
      if (s === 'Done' || s === 'local:Done') {
        assert.equal(actionCount('Done'),1)
        assert.ok(edited)
        commits.push(editor)
        editor = ''
      }
      if (s.includes('New side chat')) url = base.slice(0,-1)+'?side=1'
      if (s.includes('Send message')) { submissions++; url=route }
      if (s==='MP3' && fault==='redirect') url=base+msg+'?side=1'
    },
  })
  const tab = {
    url: () => url, goto: async(dest:string)=>{
      if (++reads === 2) {
        assert.equal(dest,route)
        if (fault==='stale read') url=base+msg+'?side=1'
      }
    }, setDefaultTimeout:()=>{},
    getByText:(text:unknown)=>item(text==='MP3'?'MP3':'guest'), locator:item,
    getByRole:(role:string,opts?:{name:string})=>item(opts?.name||role),
    waitForURL:async (expected:string|RegExp)=>assert.ok(typeof expected==='string'? expected===url:expected.test(url)),
    waitForEvent:async()=>({
      suggestedFilename:()=>fault==='wrong file'?'page.html':'Different title.mp3',
      saveAs:async()=>{saved++}, delete:async()=>{},
    }),
    close:async()=>{closed++},
  }
  const page = {context:()=>({newPage:async()=>tab})}
  const script = runInNewContext('(async (page,job)=>{'+MUSIC_BROWSER+'})')
  const result = await script(page,{input,title:'CJ'+msg.replaceAll('-',''),output:'track.mp3'})
  assert.equal(closed,1)
  return {result,submissions,saved,sent,fields,commits}
}

it('checks without spending, then sends only one fixed instruction with separate style and lyrics', async()=>{
  const check=await run('',null)
  assert.ok(check.result)
  assert.equal(check.submissions,0)
  assert.equal(check.fields.size,0)
  const full=await run()
  assert.ok(full.result)
  assert.equal(full.submissions,1)
  assert.equal(full.saved,1)
  assert.doesNotMatch(full.sent,/TEST_/)
  assert.match(full.sent,/attached lyrics/)
  assert.equal(full.fields.get('lyrics'),'TEST_LYRICS')
  const noVoice=await run('',{sound:'TEST_STYLE',instrumental:true})
  assert.ok(noVoice.result)
  assert.match(noVoice.sent,/without any vocals/)
  assert.ok(!noVoice.fields.has('lyrics'))
})

it('refuses stale drafts before submit and never resubmits or delivers uncertain downloads',async()=>{
  for(const fault of ['history','draft','other session','wrong nonce','ambiguous','stale read','redirect','wrong file']){
    const actual=await run(fault)
    assert.equal(actual.result,false,fault)
    assert.equal(actual.saved,0,fault)
    assert.equal(actual.submissions,['history','draft'].includes(fault)?0:1,fault)
  }
})

it('accepts pristine Close or legacy Done only inside the empty Style editor, without writing',async()=>{
  for (const fault of ['', 'legacy']) {
    const check = await run(fault,null)
    assert.ok(check.result,fault)
    assert.equal(check.fields.size,0)
    assert.equal(check.submissions,0)
    assert.deepEqual(check.commits,[])
    const full = await run(fault)
    assert.deepEqual(full.commits,['style','lyrics'])
    assert.equal(full.submissions,1)
    assert.equal(full.saved,1)
  }
})

it('rejects unrelated or ambiguous controls, drafts and changed routes before writing or sending',async()=>{
  for (const fault of ['wrong dialog','two dialogs','both actions','wrong options','disabled','read only','style draft','wrong route']) {
    for (const check of [true,false]) {
      const actual = await run(fault,check ? null : undefined)
      assert.equal(actual.result,false,fault)
      assert.equal(actual.fields.size,0,fault)
      assert.equal(actual.submissions,0,fault)
    }
  }
  const stuck = await run('no done')
  assert.equal(stuck.result,false)
  assert.deepEqual(stuck.commits,[])
  assert.equal(stuck.submissions,0)
})
