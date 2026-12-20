// No renderer internals or source evaluation: controls and readings come from the live DOM.
async function snapshot() {
  await new Promise(done => {
    const timer = setTimeout(done, 100);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); done(); }));
  });
  const doc = document.documentElement, el = document.querySelector('.oc-oui');
  if (!el?.getBoundingClientRect().height || !el.innerText.trim()) {
    return { render: false, text: document.body.innerText.trim().slice(0, 180) };
  }
  const text = n => n?.textContent?.trim() || '';
  const all = (s, root = el) => [...root.querySelectorAll(s)];
  const range = el.querySelector('input[type=range]');
  const rect = el.getBoundingClientRect();
  const metrics = all('.oc-oui-v-key').map(n => [text(n.parentElement.querySelector('.oc-oui-v-sub')), text(n)]);
  // Also allow a labeled Text/Caption instead of requiring a particular Metric template.
  for (const node of all('div').filter(n => !n.children.length && !n.closest('figure'))) {
    for (const part of text(node).split(/[，,；;、|\n]/)) {
      const m = part.match(/^(.+?)\s*[:：￥¥$]?\s*(-?\d+(?:\.\d+)?)[^\d]*$/);
      if (m) metrics.push([m[1], m[2]]);
    }
  }
  return {
    render: true, text: el.innerText.trim().slice(0, 350), metrics,
    width: doc.clientWidth, overflow: Math.max(-rect.left, rect.right - doc.clientWidth,
      doc.scrollWidth - doc.clientWidth, el.scrollWidth - el.clientWidth),
    slider: range && [+range.min, +range.max, +range.step, +range.value],
    toggle: el.querySelector('[role=switch]')?.getAttribute('aria-checked'),
    check: el.querySelector('input[type=checkbox]')?.checked,
    modes: all('button[aria-pressed]').map(n => [text(n), n.getAttribute('aria-pressed') === 'true']),
    bars: all('.oc-oui-v-bar').map(n => [text(n.firstElementChild), text(n.querySelector('.oc-oui-v-num'))]),
    trends: all('figure:has(svg.oc-oui-v-trend)').map(fig => ({
      points: all('circle title', fig).map(n => text(n).split('：').at(-1)),
      end: text(all('.oc-oui-v-axis .oc-oui-v-num', fig).at(-1)),
    })),
  };
}

const standard = /标\s*准|標\s*準|standard/i;
const light = /轻\s*量|輕\s*量|light/i;
const mean = /人均|每[位人]|平均|均摊|均攤|平摊|分摊|单人|一人|每名|\/人|per\s*(person|capita)|average/i;
const total = /总|總|合计|合計|共计|共計|累计|累計|合共|一共|全部|全程|全团|总额|预算|开销|花费|总价|四[周週]|4\s*[周週]|28\s*天|total|sum/i;
const number = raw => Number(String(raw).replaceAll(',', '').match(/-?\d+(?:\.\d+)?/)?.[0]);
const pressed = (s, pattern) => s.modes.find(([name]) => pattern.test(name))?.[1];

function verify(s, trip, changed, extra) {
  if (!s.render) return ['未渲染：' + s.text];
  const errors = [];
  const equals = (name, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      errors.push(name + '应为' + JSON.stringify(expected) + '，实为' + JSON.stringify(actual ?? '缺失'));
  };
  const metric = (name, filter, value) => {
    const readings = s.metrics.filter(([label]) => filter(label)).map(([, v]) => number(v));
    if (!readings.includes(value)) errors.push(name + '应为' + value + '，读到' + JSON.stringify(s.metrics).slice(0, 120));
  };
  if (trip) {
    const n = changed ? 4 : 3, meal = extra ? 20 * n : 0, cost = 120 + n * 90 + meal;
    equals('滑块[最小,最大,步长,当前]', s.slider, [1, 6, 1, n]);
    equals('午餐开关', s.toggle, String(extra));
    metric('总价', label => total.test(label) && !mean.test(label), cost);
    metric('人均', label => mean.test(label), cost / n);
    for (const [label, re, value] of [
      ['租车', /租|车费|包车|车辆|交通|車費|包車|car|rental|transport/i, 120],
      ['门票', /票|入场|入园|景区|ticket|admission/i, n * 90],
      ['午餐', /餐|饭|伙食|午膳|meal|lunch|food/i, meal],
    ]) {
      const bar = s.bars.find(([name]) => re.test(name));
      equals(label + '条形图', bar && number(bar[1]), value);
    }
  } else {
    const weekly = ((changed ? 20 : 10) + (extra ? 5 : 0)) * 7;
    equals('轻量/标准选中态', [pressed(s, light), pressed(s, standard)], [!changed, changed]);
    equals('复习勾选', s.check, extra);
    metric('四周总时长', label => total.test(label), weekly * 4);
    const trend = s.trends[0];
    const points = trend?.points.map(number);
    if (points?.length === 5 && points[0] === 0) points.shift();
    equals('折线各周累计', points, [1, 2, 3, 4].map(i => i * weekly));
    equals('折线末端标注', trend && number(trend.end), weekly * 4);
  }
  return errors;
}

export async function evaluatePanel(page, id, source) {
  const result = { render: false, initial: false, interactive: false, streamed: false, reset: false, fits: false, issues: [] };
  const trip = id === 'trip';
  const note = (phase, message) => result.issues.push(phase + '：' + String(message).split('\n')[0].slice(0, 260));
  const bounded = async operation => {
    let timer;
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('浏览器响应超时')), 3000);
      })]);
    } finally { clearTimeout(timer); }
  };
  const put = (code, live) => bounded(page.evaluate(([src, streaming]) => window.setAnswer(src, streaming), [code, live]));
  const read = () => bounded(page.evaluate(snapshot));
  const check = (stage, state, main, extra) => {
    if (state.render && (state.width !== 360 || state.overflow > 1)) {
      if (result.fits) note(stage, '视口 ' + state.width + 'px，横向溢出 ' + state.overflow.toFixed(1) + 'px');
      result.fits = false;
    }
    const errors = verify(state, trip, main, extra);
    if (errors.length) note(stage, errors.join('；'));
    return !errors.length;
  };
  try {
    await put('', true); // Unmount any previous answer, including an identical program.
    await put(source, false);
    const initial = await read();
    result.initialText = initial.text;
    result.render = result.fits = initial.render;
    result.initial = check('初始', initial, false, false);
    if (!initial.render) return result;

    const panel = page.locator('.oc-oui');
    const slider = panel.locator('input[type=range]');
    const mode = panel.locator('button[aria-pressed]').filter({ hasText: standard });
    const bonus = panel.locator(trip ? '[role=switch]' : 'input[type=checkbox]');
    const reset = panel.locator('button:not([role=switch]):not([aria-pressed])');
    const act = async (stage, locator, action = 'click') => {
      try {
        if (await bounded(locator.count()) !== 1) throw Error('未找到唯一对应控件');
        await bounded(action === 'click' ? locator.click({ timeout: 950 }) : locator.press('ArrowRight', { timeout: 950 }));
        return true;
      } catch (e) { note(stage, e.message); return false; }
    };
    const main = stage => act(stage, trip ? slider : mode, trip ? 'press' : 'click');
    const first = trip ? '调至4人' : '切换标准', second = trip ? '开启午餐' : '勾选复习';
    const didMain = await main(first);
    const okMain = check(first, await read(), true, false);
    const didExtra = await act(second, bonus);
    const after = await read();
    result.interactive = check(second, after, true, true) && didMain && didExtra && okMain;
    const wasEdited = after.render && (trip ? after.slider?.[3] === 4 || after.toggle === 'true' : pressed(after, standard) || after.check);
    if (await act('重置', reset)) {
      result.reset = check('重置', await read(), false, false) && !!wasEdited;
      if (!wasEdited) note('重置', '未形成可验证的非默认状态');
    }

    const graph = trip ? /\bBars\s*\(/ : /\bTrend\s*\(/;
    const prefix = source.split('\n');
    const cut = prefix.findIndex(line => graph.test(line.replace(/"(?:[^"\\]|\\.)*"/g, '')));
    if (cut < 1) { note('流式', '没有可单独发送的图表前缀'); return result; }
    // Count bytes in the observed, usable pre-chart prefix. Not a model latency.
    await put('', true);
    try {
      await put(prefix.slice(0, cut).join('\n') + '\n', true);
      const pre = await read();
      if (!pre.render) { note('流式', '图表前没有可见面板'); return result; }
      const primary = trip ? pre.slider?.[3] === 3 : pressed(pre, light) && pressed(pre, standard) === false;
      const secondary = trip ? pre.toggle === 'false' : pre.check === false;
      if (!primary && !secondary) { note('流式', '图表前没有可操作的默认控件'); return result; }
      if (!await (primary ? main('流式') : act('流式', bonus))) return result;
      const edit = await read();
      const kept = edit.render && (primary ? (trip ? edit.slider?.[3] === 4 : pressed(edit, standard))
        : (trip ? edit.toggle === 'true' : edit.check));
      if (!kept) { note('流式', '前缀控件未响应'); return result; }
      result.usablePrefixBytes = Buffer.byteLength(prefix.slice(0, cut).join('\n') + '\n');
      await put(source, true);
      const appended = check('流式追加图表', await read(), !!primary, !primary);
      await put(source, false);
      result.streamed = check('流式收尾', await read(), !!primary, !primary) && appended;
    } finally {
      await put('', true);
      await put(source, false);
    }
  } catch (error) { note('浏览器', error?.message || error); }
  return result;
}
