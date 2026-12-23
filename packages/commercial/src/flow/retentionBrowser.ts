// Only execute a private receipt in a disposable tab in its own service slot.
// No GET/DELETE API, title lookup, recent-list fallback, chat clear or bulk action.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import type { Target } from './retention.js'
import type { Slot } from './servicePool.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  assertFlowPoolContainerName,
} from './poolContainer.js'

export const CLEAN_BROWSER = String.raw`
const music = job.kind==='music'
const home = music ? 'https://www.flowmusic.app/' : 'https://flow.google.com/'
const route = music ? home+'session/'+job.session+'?side=1' : home+'project/'+job.project
const ctx = page.context()
const t = await ctx.newPage()
const other = () => ctx.pages().some(p=>p!==t && (music
  ? p.url().startsWith(home+'session/'+job.session)
  : p.url().startsWith(route)))
const dialogs = t.locator('[role=dialog]:visible,[role=alertdialog]:visible,dialog[open]')
const exact = name => ({name,exact:true})
const go = url => t.goto(url,{waitUntil:'domcontentloaded',timeout:19000})
const confirm = async (url, label, expected, stillBound) => {
  const dialog = dialogs.first()
  await dialog.waitFor()
  await t.waitForTimeout(850)
  const yes = dialog.getByRole('button',exact(label))
  if (await dialogs.count()!==1 || (await dialog.innerText()).replace(/\s+/g,' ').trim()!==expected ||
      await yes.count()!==1 || !await stillBound(dialog) || t.url()!==url || other()) return false
  await yes.click({timeout:3200})
  return true
}
try {
  t.setDefaultTimeout(14000)
  if(other())return 'busy'
  await go(route)
  if (music) {
    const member=t.locator('button[aria-label="Settings menu"]').getByText(/^MEMBER$/i)
    const user=t.locator('main [data-quote-role="user"][data-turn-key="'+job.key+'"]')
    const song=t.locator('main #'+job.song)
    const link='/song/'+job.song.slice(5)
    const options=t.locator('main header button[aria-haspopup=menu][aria-label$=" options"]:visible')
    const bound=async()=>t.url()===route && await member.isVisible() && await user.count()===1 &&
      (await user.innerText()).includes('Request ID: '+job.request) &&
      await t.locator('main [data-quote-role=user][data-turn-key]').count()===1 &&
      await t.locator('main [data-clip-row]').count()===1 && await song.count()===1 &&
      await song.locator('a[href="'+link+'"]').count()===1 &&
      !(await t.locator('main textarea[aria-label="Chat message"]').inputValue()).trim()
    await user.waitFor()
    await song.waitFor()
    if(!await bound() || await dialogs.count() || await options.count()!==1)return 'review'
    await options.click()
    const del=t.getByRole('menuitem',exact('Delete'))
    await del.waitFor()
    if(!await bound() || await options.getAttribute('aria-expanded')!=='true' ||
        (await t.getByRole('menuitem').allInnerTexts()).join(',')!=='Rename,Delete')return 'review'
    await del.click()
    const ok=await confirm(route,'Delete',
      'Delete chat? This will permanently delete this chat and its history. Also delete what you made in this chat: Delete 1 song Cancel Delete',
      async d=>{
        const box=d.locator('button[role=checkbox]')
        const input=d.locator('input[type=checkbox]')
        return await bound() && await box.count()===1 && await box.getAttribute('aria-checked')==='false' &&
          await box.getAttribute('data-state')==='unchecked' && await input.count()===1 && !await input.isChecked()
      })
    if(!ok)return 'review'
    await t.waitForURL(url=>url.href!==route)
    await go(route)
    await member.waitFor()
    await t.waitForURL(url=>url.href!==route)
    if(await user.count())return 'review'
    await go(home+'library/my-songs')
    await t.locator('a[href="'+link+'"]').first().waitFor()
    return await member.isVisible() ? 'done':'review'
  }

  const input=t.locator('flow-prompt-box [contenteditable=true][role=textbox]')
  await input.waitFor()
  await t.waitForTimeout(2200)
  const same=async()=>t.url()===route && await input.isVisible() &&
    await t.evaluate(flowProjectSeal,job.count)===job.seal && t.url()===route
  if(!await same())return 'review'
  // Keep the editor open and recheck the seal immediately before confirmation.
  const list=await ctx.newPage()
  try {
    const url=home+'projects'
    list.setDefaultTimeout(10000)
    await list.goto(url,{waitUntil:'domcontentloaded',timeout:18000})
    const link=list.locator('a[href="/project/'+job.project+'"]')
    const card=list.locator('flow-project-card').filter({has:link})
    await list.locator('flow-project-card').first().waitFor()
    for(let i=0;i<20&&!await card.count();i++){
      await list.locator('flow-project-card').last().scrollIntoViewIfNeeded()
      await list.waitForTimeout(400)
    }
    const modal=list.getByRole('dialog').or(list.getByRole('alertdialog'))
    const pinned=async()=>list.url()===url && await card.count()===1 && await link.count()===1
    if(!await pinned() || await modal.count() || !await same())return 'review'
    await card.hover()
    await card.getByRole('button',exact('Delete project')).click()
    await modal.waitFor()
    const yes=modal.getByRole('button',exact('Delete project'))
    if((await modal.innerText()).replace(/\s+/g,' ').trim()!==
        'Are you sure you want to delete this project? All your clips, ingredients, and prompts will be permanently deleted. Cancel Delete project' ||
        await yes.count()!==1 || !await same() || !await pinned() || other())return 'review'
    await yes.click({timeout:3200})
    await card.waitFor({state:'detached',timeout:18000})
    await go(route)
    await t.getByText(/not found|no longer exists|couldn.t find|not available|deleted|doesn.t exist|access denied|invalid/i).first().waitFor()
    return t.url()!==route && !await t.locator('flow-grid-tile-container').count() ? 'done':'review'
  } finally {await list.close().catch(()=>{})}
} finally {await t.close().catch(()=>{})}
`

// The CLI enforces human takeover. Only a definite lock conflict before the
// browser runs is retryable. A lost browser reply after confirmation is not.
const DRIVER = String.raw`
import os,sys,json,tempfile,subprocess,fcntl
from pathlib import Path
req=json.load(sys.stdin)
assert type(req['slot']) is int and 1<=req['slot']<=4
music=req['job']['kind']=='music'
name=('flow-music-' if music else 'flow-pool-')+str(req['slot'])
env={**os.environ,'OPENCLAUDE_AGENT_ID':name,'OC_AGENT_ID':name,'OPENCLAUDE_BROWSER_OPEN_IF_IDLE':'1'}
env.pop('OPENCLAUDE_LIVE_BROWSER_INTERNAL',None)
os.umask(0o077)
base='/home/agent/.openclaude'
lock=os.open(base+'/.'+name+'.compose.lock',os.O_NOFOLLOW|os.O_RDWR|os.O_CREAT,0o600)
try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError: print('busy'); sys.exit(0)
def call(args,timeout):
    return subprocess.run(['/usr/local/bin/oc-browser',*args,'--raw'],env=env,stdout=subprocess.PIPE,
        stdin=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=timeout)
with tempfile.TemporaryDirectory(dir=base) as work:
    program=Path(work)/'check.js'
    program.write_text('async page=>{const job='+json.dumps(req['job'])+';\n'+req['program']+'\n}')
    if call(['open','https://www.flowmusic.app/' if music else 'https://flow.google.com/'],46).returncode:
        print('busy');sys.exit(0)
    result=call(['run-code','--filename',str(program)],110)
    answer=result.stdout.strip().strip(b'"')
    print(answer.decode() if not result.returncode and answer in (b'done',b'busy') else 'review')
`

export async function cleanRemote(
  slot: Slot,
  job: Target,
  container = DEFAULT_FLOW_POOL_CONTAINER,
): Promise<'busy' | 'done' | 'review'> {
  const safeContainer = assertFlowPoolContainerName(container)
  const seal =
    job.kind === 'music'
      ? ''
      : await readFile(new URL('../../flow-bridge/project_seal.js', import.meta.url), 'utf8')
  return new Promise((resolve) => {
    const p = execFile(
      '/usr/bin/docker',
      ['exec', '-i', '--user', '1000', safeContainer, '/usr/bin/python3', '-I', '-B', '-c', DRIVER],
      { timeout: 165000, maxBuffer: 2048 },
      (err, out) => {
        const result = out.trim()
        resolve(!err && (result === 'busy' || result === 'done') ? result : 'review')
      },
    )
    p.stdin
      ?.on('error', () => {})
      .end(JSON.stringify({ slot, job, program: `${seal}\n${CLEAN_BROWSER}` }))
  })
}
