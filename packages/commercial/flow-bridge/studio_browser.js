// Only the worker supplies this program. Playwright CLI evaluates it in the
// current, dedicated studio-flow window. No network probes, auth state or new tabs.
async function studioBrowser(page, j) {
  let submitted = j.step === 'collect'
  let stage = submitted ? 'document' : j.step === 'resume' ? 'resume' : 'editor'
  let quoteFailure
  let resumeFailure
  const error = code => {
    if (j.step === 'collect') return { code, stage }
    if (code !== 'SETUP' && code !== 'BUSY') return { code }
    if (code === 'SETUP' && stage === 'credits' && quoteFailure) return { code, stage, reason: quoteFailure }
    if (code === 'SETUP' && j.step === 'resume' && resumeFailure === 'RESUME_TIMEOUT') {
      return { code, stage, reason: resumeFailure }
    }
    return { code, stage }
  }
  const project = () => /^https:\/\/flow\.google\.com\/project\/([a-zA-Z0-9_-]{8,128})\/?(?:[?#].*)?$/.exec(page.url())?.[1]
  const chat = () => /^https:\/\/flow\.google\.com\/project\/([a-zA-Z0-9_-]{8,128})\/chat\/new\/?(?:[?#].*)?$/.exec(page.url())?.[1]
  // A new editor route, timeout or unavailable control is not a sign-out.
  const missingEditor = () => error(page.url().startsWith('https://flow.google.com/') ? 'SETUP' : 'LOGIN')
  // Exclude Flow's Agent session-switcher cover thumbnail inside flow-prompt-box;
  // only real composer media/attachments should count as an occupied draft or input.
  const notSessionThumb = ':not(flow-agent-session-picker *, flow-agent-session-thumbnail *)'
  const promptMedia = ':is(img,video)' + notSessionThumb
  const promptImages = 'img' + notSessionThumb
  if (j.step === 'resume') {
    // Resume only the dedicated workspace. Never navigate away from an editor,
    // account/verification page or unrelated tab. Credentials remain in Chrome.
    const home = () => /^https:\/\/flow\.google\.com\/(?:projects\/?)?(?:[?#].*)?$/.test(page.url())
    const remaining = () => Math.max(1, Math.min(40000, j.deadline - Date.now()))
    const isTimeout = err => Date.now() >= j.deadline || err?.name === 'TimeoutError' || /Timeout/i.test(String(err?.message || ''))
    const shared = j.slot != null
    const original = project() || chat()
    const editor = page.locator('flow-prompt-box [contenteditable=true][role=textbox]')
    const emptyChat = async id => {
      const input = page.locator('flow-creative-agent-prompt-box [contenteditable=true][role=textbox]')
      await input.waitFor({ state: 'visible', timeout: remaining() })
      return chat() === id && await page.locator('flow-chat-empty-state').isVisible() &&
        !await page.getByRole('dialog').count() && !(await input.innerText({ timeout: Math.min(5000, remaining()) })).trim() &&
        !await page.locator('flow-creative-agent-prompt-box ' + promptMedia + ',flow-grid-tile-container').count() &&
        chat() === id
    }
    try {
      // Pooled jobs never inherit another user's project, refs, drafts or history.
      // Only leave a clean service editor, never a verification screen or dialog.
      if (shared && original) {
        if (chat()) {
          if (!await emptyChat(original)) return error('BUSY')
        } else if (await page.getByRole('dialog').count() ||
            (await editor.innerText({ timeout: Math.min(5000, remaining()) })).trim() ||
            await page.locator('flow-prompt-box ' + promptMedia).count() ||
            project() !== original) return error('BUSY')
        await page.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: remaining() })
      }
      let created = false
      if (!project() && home()) {
        if (j.saved && !shared) {
          if (!/^[a-zA-Z0-9_-]{8,128}$/.test(j.saved)) return error('SETUP')
          await page.goto('https://flow.google.com/project/' + j.saved, {
            waitUntil: 'domcontentloaded', timeout: remaining(),
          })
        } else {
          // First authorised use: start an empty workspace, never pick an arbitrary recent project.
          const create = page.getByRole('button', { name: /^(?:\+\s*)?(?:新建项目|创建项目|New project|Create project)$/i })
          await create.waitFor({ state: 'visible', timeout: remaining() })
          if (home() && !await page.getByRole('dialog').count()) {
            if (Date.now() >= j.deadline) {
              resumeFailure = 'RESUME_TIMEOUT'
              return error('SETUP')
            }
            await create.click({ timeout: Math.min(10000, remaining()) })
            created = true
            await page.waitForURL(/^https:\/\/flow\.google\.com\/project\//, { timeout: remaining() })
          }
        }
      }
      // A fresh Flow project may land in Agent chat. Only follow its own
      // "All media" link, never an old conversation, a recent project or a redirect.
      if (created && (project() || chat())) {
        await editor.or(page.locator('flow-chat-empty-state')).first().waitFor({ timeout: remaining() })
      }
      const fresh = chat()
      if (fresh) {
        if (!created || original === fresh) return error('SETUP')
        if (!await emptyChat(fresh)) return error('BUSY')
        const media = page.locator('flow-agent-centric-nav-rail a[href="/project/' + fresh + '"]')
          .filter({ hasText: /(?:所有媒体|All media)\s*$/i })
        await media.first().waitFor({ state: 'visible', timeout: Math.min(8000, remaining()) }).catch(() => {})
        if (await media.count() !== 1 || !await media.isVisible() || !await emptyChat(fresh)) {
          if (Date.now() >= j.deadline && (await media.count() !== 1 || !await media.isVisible())) {
            resumeFailure = 'RESUME_TIMEOUT'
          }
          return error('SETUP')
        }
        await media.click({ timeout: remaining() })
        await page.waitForURL(new RegExp('^https://flow[.]google[.]com/project/'+fresh+'/?(?:[?#].*)?$'), { timeout: remaining() })
      }
      stage = 'editor'
      if (!project()) return missingEditor()
      await editor.waitFor({ state: 'visible', timeout: remaining() })
      if (fresh && project() !== fresh) return error('SETUP')
      if (shared && (!created || original === project() || await page.locator('flow-grid-tile-container').count())) {
        return error('SETUP')
      }
      if (project()) return { code: 'PROJECT', project: project() }
    } catch (err) {
      if (isTimeout(err)) resumeFailure = 'RESUME_TIMEOUT'
      return missingEditor()
    }
    return missingEditor()
  }
  const id = project()
  if (!id) return submitted ? error('UNCERTAIN') : missingEditor()
  const exact = name => ({ name, exact: true })
  const button = name => page.getByRole('button', exact(name))
  const radio = name => page.getByRole('radio', exact(name))
  const settings = button(/^(设置触发器|Settings trigger|Settings Trigger|Generation settings)$/i)
  const input = page.locator('flow-prompt-box [contenteditable=true][role=textbox]')
  const box = page.locator('flow-prompt-box')
  // Chromium contenteditable represents spaces before a newline as NBSP.
  const normalize = value => value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim()
  const prompt = async () => normalize(await input.innerText({ timeout: 2000 }))
  const check = yes => { if (!yes) throw Error('not ready') }
  const guard = () => check(project() === id && Date.now() < j.deadline)
  const video = j.kind === 'video'
  const tile = page.locator('flow-grid-tile-container').filter({
    has: page.locator(video ? 'flow-video-tile' : 'flow-image-tile'),
  })
  // Pin the document and previous tile nodes, not mutable/non-unique translated
  // labels. A navigation, virtualization or concurrent output must fail closed.
  const sameDocument = () => page.evaluate(key => document.documentElement.dataset.studioJob === key, j.marker)
  const attachments = box.locator(promptImages)
  const mediaAttachments = box.locator(promptMedia)
  const sameInputs = () => attachments.evaluateAll((items, expected) =>
    items.length === expected.count && items.every((item, i) =>
      item.dataset.studioInput === expected.marker + i), { marker: j.marker, count: j.inputs.length })
  const mark = () => tile.evaluateAll((ts, key) => {
    const priorIds = []
    const seen = new Set()
    let allValid = true
    for (const t of ts) {
      t.dataset.studioPrior = key
      const nodes = t.querySelectorAll('[data-media-id]')
      const mid = nodes.length === 1 ? nodes[0].getAttribute('data-media-id') : null
      if (typeof mid === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(mid) && !seen.has(mid)) {
        seen.add(mid)
        priorIds.push(mid)
      } else {
        allValid = false
      }
    }
    document.documentElement.__ocPriorMedia = allValid && ts.length > 0 && priorIds.length === ts.length
      ? { key, ids: priorIds }
      : null
    return ts.length
  }, j.marker)
  const click = async el => { guard(); await el.click({ timeout: 3500 }) }
  const choose = async el => {
    if (!(await el.isChecked({ timeout: 2500 }))) await click(el)
    check(await el.isChecked({ timeout: 2500 }))
  }
  const model = {
    nano3: /Nano Banana 3\b/i, 'nano-pro': /Nano Banana Pro\b/i,
    nano2: /Nano Banana 2\.1\b/i, imagen4: /Imagen 4\b/i,
    'veo-lite': /Veo 3\.1\s*[-–·]?\s*Lite\b/i, 'omni-1.2-flash': /Omni 1\.2 Flash\b/i,
  }[j.model]
  const aspect = j.aspect
  const family = button(/^(选择模型系列|Select model family|Choose model family)$/i)
  const quantity = radio(/^[x×]1$/i)
  const credits = async () => {
    // Reset on each prepare recheck. No page text or price is included in a failure.
    quoteFailure = 'QUOTE_UNREADABLE'
    const price = /^(\d+)\s*(?:个点数|点数|积分|(?:AI )?credits?)$/i
    const link = page.getByRole('link', { name: price })
    const text = (await link.innerText({ timeout: 2500 })).trim()
    const n = Number(price.exec(text)?.[1])
    check(Number.isSafeInteger(n) && n >= 0)
    if (n > j.cap) quoteFailure = 'QUOTE_OVER_CAP'
    check(n <= j.cap)
    quoteFailure = undefined
    return n
  }
  const chip = box.locator('flow-direct-command-chip')
  const agentBox = box.locator('flow-creative-agent-prompt-box')
  const command = !video ? 'image' : j.mode === 'i2v' ? 'animate' : 'video'
  const commandLabel = {
    image: /^image\s*(?:图片|Image)\s*close$/i,
    animate: /^motion_blur\s*(?:生成动画|Animate)\s*close$/i,
    video: /^videocam\s*(?:视频|Video)\s*close$/i,
  }[command]
  const direct = async () => {
    if (!await chip.count()) return false
    check(await chip.count() === 1 && await chip.isVisible() &&
      commandLabel.test((await chip.innerText({ timeout: 2000 })).trim()))
    return true
  }
  // Do not send a user prompt to the Agent. The slash menu is only used
  // in a new, empty pooled project before uploading or issuing a permit.
  const selectDirect = async () => {
    if (await settings.isVisible()) return
    const agentSettings = agentBox.getByRole('button', { name: /^Agent settings,/i })
    await settings.or(agentSettings).waitFor({state:'visible', timeout:6000})
    if (await settings.isVisible()) return
    guard()
    check(await agentSettings.isVisible() && !await chip.count() && !await prompt() &&
      !await mediaAttachments.count() && !await page.getByRole('dialog').count() &&
      !await page.locator('flow-grid-tile-container').count())
    await input.press('/', {timeout:2500})
    // Icons, the slash token and help text may be adjacent text nodes.
    // Match the rendered command as a whole line, not the translated help.
    const item = page.getByRole('option').filter({hasText:'/'+command})
    await item.waitFor({state:'visible',timeout:3500})
    check(await item.count() === 1 && (await item.innerText({timeout:2000})).split(/\r?\n/).some(line =>
      line.trim() === '/'+command) && await prompt() === '/' && !await page.getByRole('dialog').count())
    await click(item)
    await chip.waitFor({state:'visible', timeout:3500})
    check(await direct() && !await prompt())
  }
  const configure = async verify => {
    stage = 'settings'
    // Some editors restore an expanded popover. A blind click would close it.
    if (!(await family.isVisible())) await click(settings)
    const pinned = await direct()
    if (!pinned) {
      const kind = radio(video ? /^(视频|Video)$/i : /^(图片|Image)$/i)
      if (!verify) await choose(kind)
      check(await kind.isChecked({ timeout: 2500 }))
    }
    stage = 'model'
    if (!verify && !model.test(await family.innerText({ timeout: 2500 }))) {
      await click(family)
      const choices = page.getByRole('menuitem', { name: model })
      await click(j.model === 'veo-lite' ? choices.filter({ hasNotText: /Lower Priority|低优先级/i }) : choices)
    }
    check(model.test(await family.innerText({ timeout: 2500 })))
    if (video) {
      stage = 'mode'
      const mode = radio(j.mode === 'i2v' ? /^(帧|Frames)$/i : /^(素材|Ingredients|References)$/i)
      if (!pinned && j.mode !== 't2v') {
        if (!verify) await choose(mode)
        check(await mode.isChecked({ timeout: 2500 }))
      }
      stage = 'duration'
      const length = radio(new RegExp('^' + j.seconds + '\\s*(秒|s|sec|seconds?)$', 'i'))
      const duration = page.locator('flow-duration-slider')
      if (j.model === 'omni-1.2-flash' && await duration.count()) {
        // Attaching the end frame can narrow 0..12 to 0..7 without changing
        // the selection. Accept that shape only for start/end verification;
        // never clamp a request, skip the rendered seconds or edit on submit.
        const slider = duration.getByRole('slider', { name: /^(时长|视频时长|Duration|Video duration|Length|Video length)$/i })
        check(Number.isInteger(j.seconds) && j.seconds >= 3 && j.seconds <= 15)
        const paired = verify && j.mode === 'i2v' && j.inputs.length === 2 &&
          j.inputs[0].role === 'initial_frame' && j.inputs[1].role === 'end_frame'
        check(await slider.evaluate((el, { paired, index }) =>
          el.type === 'range' && el.min === '0' && el.step === '1' &&
          (el.max === '12' || (paired && el.max === '7' && index <= 7)),
        { paired, index: j.seconds - 3 }, { timeout: 2000 }))
        const value = String(j.seconds - 3)
        if (!verify && await slider.inputValue({ timeout: 2000 }) !== value) {
          guard()
          await slider.fill(value, { timeout: 2500 })
        }
        const label = new RegExp('^(?:时长|视频时长|Duration|Video duration|Length|Video length)\\s*' + j.seconds + '\\s*(?:秒|s|sec|seconds?)$', 'i')
        check(label.test((await duration.innerText({ timeout: 2000 })).trim()))
        check(await slider.inputValue({ timeout: 2000 }) === value)
      } else if (!(await length.count())) {
        const toggle = page.getByRole('button', { name: /^(时长|视频时长|Duration|Video duration|Length|Video length|\d+\s*(?:秒|s|sec|seconds?))$/i })
        const target = new RegExp('^' + j.seconds + '\\s*(秒|s|sec|seconds?)$', 'i')
        if (!verify && !target.test((await toggle.innerText({ timeout: 2000 })).trim())) {
          await click(toggle)
          await click(page.getByRole('menuitem', { name: target }))
        }
        check(target.test((await toggle.innerText({ timeout: 2000 })).trim()))
      } else {
        if (!verify) await choose(length)
        check(await length.isChecked({ timeout: 2500 }))
      }
    }
    stage = 'aspect'
    if (video) {
      if (!verify) await choose(radio(aspect))
      check(await radio(aspect).isChecked({ timeout: 2500 }))
    } else {
      const ratio = button(/^(宽高比|Aspect ratio)/i)
      // Flow uses a radio menu in the new image editor. The legacy menu
      // remains available in some workspaces. Never accept 21:10 for 1:1.
      check(['16:9', '9:16', '1:1', '4:3', '3:4'].includes(aspect))
      const target = new RegExp('(?:^|[^0-9:])' + aspect + '(?![0-9:])')
      const matches = async () => target.test(await ratio.innerText({ timeout: 2500 }))
      if (!verify && !await matches()) {
        await click(ratio)
        const item = page.getByRole('menuitemradio', { name: target })
          .or(page.getByRole('menuitem', { name: target }))
        await click(item) // strict: no guessing when multiple options match
        await ratio.filter({ hasText: target }).waitFor({ state: 'visible', timeout: 2500 })
      }
      check(await matches())
    }
    stage = 'quantity'
    if (!verify) await choose(quantity)
    check(await quantity.isChecked({ timeout: 2500 }))
    await page.waitForTimeout(450)
    check(await direct() === pinned)
    stage = 'credits'
    const quote = await credits()
    stage = 'model'
    check(model.test(await family.innerText({ timeout: 2000 })))
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)
    return quote
  }
  const sameMode = async () => await page.evaluate(mode =>
    document.documentElement.dataset.studioMode === mode, await direct() ? command : '')
  const projectTitle = 'flow-agent-centric-nav-rail flow-editable-text.project-title-editable input[type=text]'
  const pinDocument = async () => {
    const mode = await direct() ? command : ''
    await page.evaluate(({ key, mode, titleSelector }) => {
      const doc = document.documentElement
      doc.dataset.studioJob = key
      doc.dataset.studioMode = mode
      // The nav rail pre-fills a project name. Pin only the original field
      // before upload, inside this document; never export its text.
      if (titleSelector) {
        const titles = document.querySelectorAll(titleSelector)
        const el = titles.length === 1 && titles[0]
        doc.__ocProjectTitle = el && el !== document.activeElement ? { key, el, value: el.value } : null
      }
    }, { key: j.marker, mode, titleSelector: pooledFrames && j.step === 'prepare_begin' ? projectTitle : null })
  }
  // One extra check only in the isolated, pre-submit editor. Never replay
  // uploads, dismiss consent, refill a draft or retry a generation click.
  const preflight = async verify => {
    try {
      return await configure(verify)
    } catch (err) {
      const maxTiles = verify ? j.inputs.length : 0
      if (j.slot == null || Date.now() + 5000 >= j.deadline || project() !== id ||
          await page.getByRole('dialog').count() || await prompt() ||
          await page.locator('flow-grid-tile-container').count() > maxTiles ||
          await attachments.count() !== (verify ? j.inputs.length : 0)) throw err
      await page.waitForTimeout(800)
      guard()
      if (await page.getByRole('dialog').count() || await prompt() ||
          await page.locator('flow-grid-tile-container').count() > maxTiles) throw err
      return configure(verify)
    }
  }
  const consentDialog = page.getByRole('dialog').filter({
    hasText: /版权|上传声明|consent|copyright|have the rights|rights to use|necessary rights|prohibited use policy/i,
  })
  const pooledFrames = j.slot != null && j.mode === 'i2v'
  // The split picker commands run in different processes. Keep identity inside
  // this fresh editor, not in a shared registry or a filename-only lookup.
  const checkFrames = async (count, bind = false) => {
    if (!pooledFrames) return
    stage = 'frame_binding'
    const src = j.inputs[count - 1]
    const name = bind ? (src.reused ? j.inputs[0] : src).name : ''
    check(await attachments.evaluateAll((items, { key, count, bind, name }) => {
      const doc = document.documentElement
      if (doc.dataset.studioJob !== key || doc.dataset.studioSent || items.length !== count) return false
      const frames = doc.__ocFrameRefs || []
      if (frames.length !== count - Number(bind) ||
          !frames.every(f => f.key === key && items.includes(f.el) && f.el.src === f.src)) return false
      if (bind) {
        const el = items.find(img => !frames.some(f => f.el === img))
        if (!el || !el.src) return false
        doc.__ocFrameRefs = [...frames, { key, el, src: el.src, name }]
      }
      return true
    }, { key: j.marker, count, bind, name }))
  }
  // Only release a known pre-submit failure, in the same pooled project and
  // unchanged document. Unknown drafts, prompts, dialogs, new/changed media or
  // work in progress are left for the owner. No submit action or cleanup here.
  const leaveOwnedFrames = async () => {
    if (!pooledFrames || id !== j.project || project() !== id || submitted ||
        !['prepare_open_picker', 'prepare_wait_upload', 'prepare_finish'].includes(j.step) ||
        Date.now() >= j.deadline || !await sameMode()) return false
    const home = 'https://flow.google.com/'
    const left = await page.evaluate(({ key, id, home, media, titleSelector }) => {
      const doc = document.documentElement
      const frames = doc.__ocFrameRefs
      if (location.href !== home + 'project/' + id || doc.dataset.studioJob !== key ||
          doc.dataset.studioSent || !frames?.length ||
          document.querySelector('dialog[open],[role=dialog],[role=alertdialog],[role=listbox],[role=menu],'
            + '[aria-busy=true],[role=progressbar],flow-video-tile,flow-folder-tile,flow-collection-tile,'
            + 'a[href*="/chat/"]:not([href$="/chat/new"])')) return false
      const editors = document.querySelectorAll('[contenteditable=true]')
      const title = doc.__ocProjectTitle
      if (title && (title.key !== key || !title.el.isConnected || !title.el.matches(titleSelector) ||
          title.el === document.activeElement || title.el.value !== title.value)) return false
      if (editors.length !== 1 || !editors[0].closest('flow-prompt-box') ||
          editors[0].textContent.trim() ||
          [...document.querySelectorAll('textarea,input[type=text]')].some(el => el !== title?.el && el.value.trim())) return false
      const attachments = [...document.querySelectorAll('flow-prompt-box ' + media)]
      if (frames.length !== attachments.length ||
          !frames.every(f => f.key === key && attachments.includes(f.el) && f.src && f.src === f.el.src)) return false
      const tiles = [...document.querySelectorAll('flow-grid-tile-container')]
      const available = new Set(frames.map(f => f.name))
      if (tiles.length !== available.size) return false
      for (const tile of tiles) {
        if (!tile.querySelector('flow-image-tile')) return false
        const thumbnail = tile.querySelector('img')
        const labels = [tile.getAttribute('aria-label'), thumbnail?.alt,
          ...tile.innerText.split(/\r?\n/).map(l => l.trim())]
        const matches = [...available].filter(name =>
          name?.startsWith('source-' + key.slice(0, 8) + '-') && labels.includes(name))
        if (matches.length !== 1) return false
        if (frames.some(f => f.name === matches[0] && f.el.alt !== f.name && f.src !== thumbnail?.src)) return false
        available.delete(matches[0])
      }
      // Check and leave synchronously: no intervening action or page token is
      // accepted. The isolated project itself is retained, never deleted.
      location.assign(home)
      return true
    }, { key: j.marker, id, home, media: promptMedia, titleSelector: projectTitle })
    if (!left) return false
    await page.waitForURL(home, { waitUntil: 'domcontentloaded', timeout: 4000 })
    return page.url() === home
  }
  const pickNamedImage = async (name, ix) => {
    const list = page.getByRole('listbox')
    if (await list.count() !== 1 || !await list.isVisible()) return false
    const match = list.getByRole('option').filter({ hasText: name })
    if (await match.count() !== 1 || !await match.isVisible() || await match.getByRole('progressbar').count())
      return false
    const lines = (await match.innerText({ timeout: 2000 })).split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    if (!lines.includes(name) || lines.some(l => /^(正在上传|Uploading)(?:\s|\.|…|$)/i.test(l))) return false
    if (await consentDialog.count()) return false
    if ((await match.getAttribute('aria-selected')) !== 'true') {
      await click(match)
      await page.waitForTimeout(250)
    }
    if (await attachments.count() < ix + 1 && !await consentDialog.count()) {
      const addBtn = button(/^(添加到提示|Add to (?:the )?prompt(?: box)?)$/i)
      if (await addBtn.count() === 1 && await addBtn.isVisible()) {
        if (!await addBtn.isEnabled()) return false
        await click(addBtn)
      } else if (await match.count() === 1 && await match.isVisible()) {
        await click(match)
      }
    }
    return true
  }
  const openPicker = async ix => {
    stage = 'picker'
    const src = j.inputs[ix]
    const control = j.mode === 'i2v'
      ? button(src.role === 'end_frame' ? /^(结束|尾帧|End|End frame|Last frame)$/i : /^(开始|首帧|Start|Start frame|First frame)$/i)
      : button(/^(在提示框中添加素材|Add (?:assets|media|ingredients) to (?:the )?prompt(?: box)?)$/i)
    await click(control)
    // Identical files may be de-duplicated by the editor: uploading twice
    // then waiting for a second filename is not a reliable two-frame binding.
    if (j.step === 'prepare_open_picker' && pooledFrames && ix === 1 && src.role === 'end_frame' && src.sameAsFirst === true &&
        j.inputs[0].role === 'initial_frame' && j.inputs[0].name) {
      const name = j.inputs[0].name
      const option = page.getByRole('listbox').getByRole('option').filter({ hasText: name })
      await option.waitFor({ state: 'visible', timeout: 1600 }).catch(() => {})
      if (await consentDialog.count()) return null
      if (await option.count()) {
        await checkFrames(1)
        stage = 'picker'
        check(await sameMode() && !await prompt() && await pickNamedImage(name, ix))
        return 'REUSED'
      }
    }
    let gotPicker = null
    const pickerWait = page.waitForEvent('filechooser', { timeout: 4500 }).then(p => { gotPicker = p; return 'picker' }).catch(() => null)
    const consentWait = consentDialog.first().waitFor({ state: 'visible', timeout: 4500 }).then(() => 'consent').catch(() => null)
    await click(button(/上传媒体|Upload media/i))
    const winner = await Promise.race([
      pickerWait.then(v => v || consentWait),
      consentWait.then(v => v || pickerWait),
    ])
    if (winner === 'picker' && gotPicker) return gotPicker
    if (winner === 'consent' || await consentDialog.count()) return null
    throw Error('picker timeout')
  }
  const waitUploaded = async ix => {
    stage = 'attach'
    const src = j.inputs[ix]
    const name = src.name || (typeof src.file === 'string' ? src.file.split(/[\\/]/).pop() : '')
    let picked = src.reused === true
    // Never accept a legal declaration, dismiss a policy gate or choose a different asset.
    for (let k = 0; k < 60; k++) {
      guard()
      if (await consentDialog.count()) return false
      if (await attachments.count() >= ix + 1) {
        if (!pooledFrames || await attachments.evaluateAll(items => items.every(el => !!el.src))) return true
        await page.waitForTimeout(400)
        continue
      }
      if (!picked && name) picked = await pickNamedImage(name, ix)
      await page.waitForTimeout(400)
    }
    throw Error('missing media')
  }
  const release = async ix => {
    const picker = await openPicker(ix)
    if (!picker) return false
    guard()
    await picker.setFiles(j.inputs[ix].file, { timeout: 5000 })
    return waitUploaded(ix)
  }
  try {
    guard()
    if (j.step === 'collect') {
      // No prompt, project lookup, navigation, reload or submit permit on this
      // path. A new CLI invocation must re-prove ownership before doing anything.
      const fresh = tile.and(page.locator(':not([data-studio-prior="' + j.marker + '"])'))
      // Flow's masonry grid can recreate/recycle <flow-grid-tile-container> DOM nodes
      // when inserting a newly generated tile alongside multiple uploaded inputs,
      // wiping ephemeral dataset.studioPrior attributes. When every pre-submit tile
      // had a distinct server-assigned data-media-id and all `before` prior IDs remain
      // present 1-to-1, re-sync studioPrior fail-closed without relaxing ownership.
      const reconcilePrior = async () => {
        if (j.before <= 0) return
        await tile.evaluateAll((ts, { key, before }) => {
          const doc = document.documentElement
          const prior = doc.__ocPriorMedia
          if (doc.dataset.studioJob !== key || doc.dataset.studioSent !== key ||
              !prior || prior.key !== key || !Array.isArray(prior.ids) || prior.ids.length !== before) return
          if (ts.length < before || ts.length > before + 1) return
          const priorSet = new Set(prior.ids)
          const matched = new Set()
          const priorEls = []
          const freshEls = []
          for (const el of ts) {
            const nodes = el.querySelectorAll('[data-media-id]')
            const mid = nodes.length === 1 ? nodes[0].getAttribute('data-media-id') : null
            if (typeof mid === 'string' && priorSet.has(mid)) {
              if (matched.has(mid)) return
              matched.add(mid)
              priorEls.push(el)
            } else {
              freshEls.push(el)
            }
          }
          if (matched.size !== before) return
          for (const el of priorEls) el.dataset.studioPrior = key
          for (const el of freshEls) {
            if (el.dataset.studioPrior === key) delete el.dataset.studioPrior
          }
        }, { key: j.marker, before: j.before })
      }
      const owned = async () => project() === j.project && id === j.project && Date.now() < j.deadline &&
        await page.evaluate(key => {
          const doc = document.documentElement
          return !!key && doc.dataset.studioJob === key && doc.dataset.studioSent === key &&
            !document.querySelector('dialog[open],[role=dialog],[role=alertdialog]')
        }, j.marker)
      const matches = async (bind = false) => {
        if (!await owned()) return false
        await reconcilePrior()
        return await tile.count() === j.before + 1 &&
          await fresh.count() === 1 && await fresh.evaluate((el, { key, bind, video }) => {
            const doc = document.documentElement
            const current = doc.__ocCollect
            const contents = el.querySelectorAll(video ? 'flow-video-tile' : 'flow-image-tile')
            if (contents.length !== 1) return false
            const media = el.querySelector('[data-media-id]')?.getAttribute('data-media-id')
            if (current?.key === key && (current.el !== el || (current.content && current.content !== contents[0]) ||
                (current.media && current.media !== media))) return false
            if (bind) doc.__ocCollect = { key, el, content: contents[0], media }
            return true
          }, { key: j.marker, bind, video }, { timeout: 1500 })
      }
      stage = 'document'
      check(await owned())
      await reconcilePrior()
      stage = 'tile'
      if (!await fresh.count()) {
        check(await tile.count() === j.before &&
          !await page.evaluate(key => document.documentElement.__ocCollect?.key === key, j.marker))
        return error('WAIT')
      }
      stage = 'identity'
      check(await matches())
      const target = fresh
      if (await target.evaluate(el => el.matches('[aria-busy=true]') ||
          !!el.querySelector('[aria-busy=true],[role=progressbar]'))) {
        stage = 'controls'
        return error('WAIT')
      }
      const more = target.getByRole('button', exact(/^(更多选项|More options|More)$/i))
      const menus = page.getByRole('menu')
      const download = /^(?:download\s*)?(?:下载|Download)$/i
      const originalSize = /原始尺寸|原始大小|Original size|Original resolution/i
      // Portal menus are siblings, not descendants of the tile. Bind each
      // visible menu to the trigger we operated, not a global first match.
      // Angular Material can mount cdk-overlay-pane a tick before updating
      // aria-controls on the trigger (or while animating visibility), so allow
      // a bounded wait without ever relaxing trigger-to-menu ownership.
      const popup = async (trigger, waitMs = 0) => {
        const until = Date.now() + waitMs
        while (true) {
          const ref = await trigger.getAttribute('aria-controls', { timeout: 1200 }).catch(() => null)
          if (ref && /^[\w:-]+$/.test(ref)) {
            const menu = menus.and(page.locator('[id="' + ref + '"]'))
            if (await menu.count() === 1 && await menu.isVisible()) return menu
          }
          if (Date.now() >= until || Date.now() >= j.deadline) return null
          await page.waitForTimeout(50)
        }
      }
      let item
      // Never dismiss an unrelated menu, prompt, consent or takeover. A portal
      // can take a frame to remove its submenu after Escape.
      const releaseMenu = async () => {
        for (let i = 0; i < 2 && await menus.count(); i++) {
          if (!await matches()) return false
          const root = await popup(more, 500)
          if (!root) return false
          const openCount = await menus.count()
          const sub = item && await item.count() === 1 ? await popup(item, openCount > 1 ? 500 : 0) : null
          if (await menus.count() !== (sub ? 2 : 1)) return false
          await page.keyboard.press('Escape')
          await (sub || root).waitFor({ state: 'hidden', timeout: 2000 })
        }
        return !await menus.count()
      }
      check(!await menus.count())
      try {
        stage = 'hover'
        await target.hover({ timeout: 3000 })
        stage = 'controls'
        await more.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {})
        if (!await more.isVisible() || !await more.isEnabled()) return error('WAIT')
        stage = 'identity'
        check(await matches(true) && !await menus.count())
        stage = 'menu'
        await click(more)
        await menus.waitFor({ state: 'visible', timeout: 3000 })
        const options = await popup(more, 2000)
        if (!options) return error(await matches() && await releaseMenu() ? 'RETRY' : 'UNCERTAIN')
        item = options.getByRole('menuitem', { name: download })
        await item.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {})
        if (!await item.isVisible() || !await item.isEnabled()) {
          // The tile and More button can appear before rendering completes.
          return error(await releaseMenu() ? 'WAIT' : 'UNCERTAIN')
        }
        await item.hover({ timeout: 3000 })
        stage = 'original'
        await page.getByRole('menuitem', { name: originalSize }).first().waitFor({ state: 'visible', timeout: 4000 })
        const formats = await popup(item, 2000)
        if (!formats || await menus.count() !== 2) {
          return error(await matches() && await releaseMenu() ? 'RETRY' : 'UNCERTAIN')
        }
        const original = formats.getByRole('menuitem', { name: originalSize })
        stage = 'price'
        check(await original.count() === 1)
        // Guard both visible and accessible labels: never select Animated GIF,
        // paid/upscaled tiers (1080p video, 4K/8K image), mismatched resolutions,
        // or items showing credits/cost, while tolerating benign Flow copy tweaks.
        const paidOrUpscaledRe = /(?:\b(?:upscaled?|gif|animated|credits?|coins?|points?|usd|paid|fee)\b|放大|超分|动图|点数|积分|消耗|付费|[$¥€£])/i
        const isFreeOriginalLabel = (raw, isVideo) => {
          const text = normalize(raw)
          if (!text || text.length > 120 || !originalSize.test(text) || paidOrUpscaledRe.test(text)) return false
          const stripped = text.replace(/\b(?:720p|1080p|1440p|2160p|[1248]k|\d{3,4}\s*[x×]\s*\d{3,4}|mp4)\b/gi, '')
          if (/\d/.test(stripped)) return false
          const resMatches = [...text.matchAll(/\b(720p|1080p|1440p|2160p|[1248]k)\b/gi)].map(m => m[1].toLowerCase())
          const allowed = isVideo ? new Set(['720p']) : new Set(['1k', '2k'])
          if (resMatches.some(r => !allowed.has(r))) return false
          return new Set(resMatches).size <= 1
        }
        const [visibleText, ariaLabel, titleAttr, labelledText] = await original.evaluate(el => {
          const ids = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)
          const labelled = ids.map(i => document.getElementById(i)?.textContent || '').join(' ').trim()
          return [
            el.innerText || '',
            el.getAttribute('aria-label') || '',
            el.getAttribute('title') || '',
            labelled,
          ]
        })
        check(
          isFreeOriginalLabel(visibleText, video) &&
          (!normalize(ariaLabel) || isFreeOriginalLabel(ariaLabel, video)) &&
          (!normalize(labelledText) || isFreeOriginalLabel(labelledText, video)) &&
          (!normalize(titleAttr) || !paidOrUpscaledRe.test(titleAttr)),
        )
        const choice = original
        if (!await choice.isEnabled()) return error(await releaseMenu() ? 'WAIT' : 'UNCERTAIN')
        stage = 'identity'
        check(await matches(true) && await popup(more) && await popup(item))
        stage = 'download'
        const [file] = await Promise.all([
          page.waitForEvent('download', { timeout: Math.max(1, Math.min(45000, j.deadline - Date.now())) }),
          click(choice),
        ])
        // A download event means "started", not "complete". Leave failed
        // transfers in the disposable runner; never deliver partial bytes.
        stage = 'transfer'
        if (await file.failure() !== null) throw Error('incomplete download')
        stage = 'save'
        await file.saveAs(j.dest)
        stage = 'identity'
        check(await matches())
      } catch {
        if (['hover', 'menu', 'original', 'download', 'transfer', 'save'].includes(stage) &&
            await matches().catch(() => false) && await releaseMenu().catch(() => false)) return error('RETRY')
        return error('UNCERTAIN')
      }
      // A missing proof must never invalidate a downloaded, paid result.
      const rawMediaId = project() === id
        ? await target.locator('[data-media-id]').first().getAttribute('data-media-id', { timeout: 1500 }).catch(() => null)
        : null
      const mediaId = typeof rawMediaId === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(rawMediaId) ? rawMediaId : null
      let seal = null
      if (j.slot != null && typeof flowProjectSeal === 'function' && project() === id) {
        const s = await page.evaluate(flowProjectSeal, 1 + j.inputs.length).catch(() => null)
        if (s && project() === id) seal = s
      }
      return { code: 'OK', ...(seal ? { seal } : {}), ...(mediaId ? { mediaId } : {}) }
    }
    if (j.step === 'prepare_wait_upload') {
      check(id === j.project && await sameDocument() && await sameMode() &&
        Number.isInteger(j.index) && j.index >= 0 && j.index < j.inputs.length)
      if (!(await waitUploaded(j.index))) return error('CONSENT')
      await checkFrames(j.index + 1, true)
      return { code: 'UPLOADED' }
    }
    if (j.slot != null && (j.step === 'prepare' || j.step === 'prepare_begin')) {
      if (!j.project || j.project !== id || !model || await page.locator('flow-grid-tile-container').count())
        return error('SETUP')
      await input.waitFor({ state: 'visible', timeout: 6000 })
      if (await prompt() || await mediaAttachments.count() || await page.getByRole('dialog').count())
        return error('BUSY')
      stage = 'direct'
      await selectDirect()
      stage = 'settings'
      await settings.waitFor({ state: 'visible', timeout: 6000 })
    }
    if (!(await settings.isVisible()) || !(await input.isVisible())) return error(j.slot != null ? 'SETUP' : 'LOGIN')
    if (j.step === 'prepare' || j.step === 'prepare_begin') {
      if (j.project && j.project !== id) return error('BUSY')
      if (j.slot != null && (!j.project || await page.locator('flow-grid-tile-container').count())) return error('SETUP')
      if (await prompt() || await attachments.count()) return error('BUSY')
      check(model)
      await preflight(false)
      if (j.step === 'prepare_begin') {
        await pinDocument()
        return { code: 'PREFLIGHT', project: id }
      }
      if (pooledFrames && j.inputs.length) await pinDocument()
      for (let i = 0; i < j.inputs.length; i++) {
        if (!(await release(i))) return error('CONSENT')
        await checkFrames(i + 1, true)
      }
    }
    if (j.step === 'prepare_open_picker') {
      check(id === j.project && await sameDocument() && await sameMode() &&
        Number.isInteger(j.index) && j.index >= 0 && j.index < j.inputs.length)
      if (await prompt() || await page.getByRole('dialog').count()) return error('BUSY')
      check((await attachments.count()) === j.index)
      await checkFrames(j.index)
      const picker = await openPicker(j.index)
      if (!picker) return error('CONSENT')
      return { code: picker === 'REUSED' ? 'REUSED' : 'PICKER' }
    }
    if (j.step === 'prepare' || j.step === 'prepare_finish') {
      if (j.step === 'prepare_finish') check(id === j.project && await sameDocument() && await sameMode())
      if (await consentDialog.count()) return error('CONSENT')
      if (await page.getByRole('dialog').count() || await prompt()) return error('BUSY')
      const quote = await preflight(true)
      guard()
      if (await prompt()) return error('BUSY')
      stage = 'frame_binding'
      check((await attachments.count()) === j.inputs.length)
      if (j.step === 'prepare_finish') await checkFrames(j.inputs.length)
      await attachments.evaluateAll((items, key) => {
        items.forEach((item, i) => { item.dataset.studioInput = key + i })
      }, j.marker)
      await pinDocument()
      return { code: 'READY', project: id, quote }
    }
    check(j.step === 'submit' && id === j.project && await sameDocument())
    check(await page.evaluate(key => document.documentElement.dataset.studioSent !== key, j.marker))
    if (await prompt() || await page.getByRole('dialog').count()) return error('BUSY')
    check(await sameMode())
    const quote = await configure(true)
    stage = 'credits'
    if (quote !== j.quote) quoteFailure = 'QUOTE_CHANGED'
    check(quote === j.quote)
    stage = 'frame_binding'
    check(await sameInputs())
    await checkFrames(j.inputs.length)
    const before = await mark()
    check(await sameDocument() && !await prompt())
    guard()
    stage = 'prompt'
    await input.fill(j.prompt, { timeout: 3000 })
    // Chromium inserts two layout line breaks between adjacent paragraphs.
    // Compare the editor's logical lines without collapsing intentional blanks.
    const filled = await input.evaluate(el => {
      const nodes = [...el.childNodes]
      if (nodes.length && nodes.every(n => n.nodeName === 'P' &&
        [...n.childNodes].every(c => c.nodeType === Node.TEXT_NODE ||
          (c.nodeName === 'BR' && n.childNodes.length === 1)))) {
        return nodes.map(p => p.textContent).join('\n')
      }
      return el.innerText
    }, undefined, { timeout: 2000 })
    check(normalize(filled) === normalize(j.prompt))
    stage = 'permit'
    const generate = button(/^(开始生成|Start generation|Generate|Create)$/i)
    await generate.waitFor({ state: 'visible', timeout: 2000 })
    guard()
    check(await sameDocument() && await sameMode() && await sameInputs() && await tile.count() === before)
    await checkFrames(j.inputs.length)
    stage = 'permit'
    // Consume the permit in this document before attempting a click. A lost ACK
    // cannot turn the exact same submit action into another charge.
    check(await page.evaluate(key => {
      const state = document.documentElement.dataset
      if (state.studioJob !== key || state.studioSent === key) return false
      state.studioSent = key
      return true
    }, j.marker))
    guard()
    submitted = true
    await generate.click({ timeout: 4000 })
    return { code: 'SENT', before }
  } catch {
    if (j.slot != null && j.step === 'prepare' && !j.inputs.length && project() === j.project &&
        typeof flowProjectSeal === 'function') {
      const empty = await page.evaluate(flowProjectSeal, 0).catch(() => null)
      if (empty && project() === j.project) return { ...error('SETUP'), project: j.project, empty_seal: empty }
    }
    if (submitted) return error('UNCERTAIN')
    const result = missingEditor()
    if (result.code === 'SETUP' && await leaveOwnedFrames().catch(() => false)) result.returned = true
    return result
  }
}
