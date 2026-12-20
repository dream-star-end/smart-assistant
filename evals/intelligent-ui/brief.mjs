// Manual input pack: generate text only. No API calls or access to real conversations.
import { readFileSync } from 'node:fs'
import { INTELLIGENT_UI_PROMPT } from '../../packages/commercial/src/intelligentUi/index.ts'

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const cases = JSON.parse(read('cases.json'))
const variant = process.argv[2] || 'B'
if (!['A', 'B'].includes(variant)) throw new Error('Choose A or B')
const guide = read('../../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/ui.md')
const start = guide.indexOf('### 先选表达')
const end = guide.indexOf('## 联动面板')
const table = guide.indexOf('\n- table:')
const fields = guide.split('\n').filter(line => /^- (table|chart|calculator):/.test(line))
if (start < 0 || end <= start || table <= end || fields.length !== 3) throw new Error('Review the UI prompt projection')
const profile = variant === 'A' ? guide.slice(0, start) + guide.slice(end, table) : guide.slice(0, table)
const context = [INTELLIGENT_UI_PROMPT, profile, ...fields].join('\n')
const goal = [
  '这是独立的前端内容生成样本，不是代码审计。以下5题是5位独立 WebChat 用户。按提供的回答协议分别写出可直接给用户的完整中文回答，回答短，保留实际组件围栏，绝不描述你会怎么做。已附本次所需协议片段，直接作答，不调用工具、不读写文件、不委派、不做真实外部操作、不加输入预测。每题先独占一行输出标识（例如 @@brief），下一行起写该题回答，不要把整份结果再套代码块，不加额外标题。',
  ...cases.map(([id, text]) => '@@' + id + '：' + text),
].join('\n')
console.log(JSON.stringify({ goal, context }, null, 2))
