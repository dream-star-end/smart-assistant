import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { promptAction } from '@kit.ArkUI';
import {
  ChatMessage,
  MarkdownBlock,
  MediaAttachment,
  ModelInfo,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  ToolItem
} from '../model/Models';
import { parseAssistantMarkdown, ParsedAssistant } from '../model/MarkdownParser';
import { ClarvyStore } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import {
  humanizeError,
  humanizeStageStatus,
  humanizeToolName,
  humanizeToolStatus
} from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class QuickPromptCard {
  tag: string = '';
  title: string = '';
  desc: string = '';
  prompt: string = '';
}

class ParsedCacheEntry {
  textLen: number = 0;
  streaming: boolean = false;
  parsed: ParsedAssistant = new ParsedAssistant();
}

const assistantParseCache: Map<string, ParsedCacheEntry> = new Map<string, ParsedCacheEntry>();

function getCachedParsedAssistant(msg: ChatMessage): ParsedAssistant {
  const existing: ParsedCacheEntry | undefined = assistantParseCache.get(msg.id);
  if (existing !== undefined && existing.textLen === msg.text.length && existing.streaming === msg.streaming) {
    return existing.parsed;
  }
  const parsed: ParsedAssistant = parseAssistantMarkdown(msg.text);
  const entry: ParsedCacheEntry = new ParsedCacheEntry();
  entry.textLen = msg.text.length;
  entry.streaming = msg.streaming;
  entry.parsed = parsed;
  assistantParseCache.set(msg.id, entry);
  return parsed;
}

function createQuickPrompts(): QuickPromptCard[] {
  const c1: QuickPromptCard = new QuickPromptCard();
  c1.tag = '效率';
  c1.title = '整理会议纪要';
  c1.desc = '提炼核心结论与待跟进事项';
  c1.prompt = '请帮我把接下来的会议内容整理成清晰的纪要，包含核心结论、关键决策和待办分工。';

  const c2: QuickPromptCard = new QuickPromptCard();
  c2.tag = '写作';
  c2.title = '润色邮件与文案';
  c2.desc = '调整语气表达，让沟通更得体清晰';
  c2.prompt = '请帮我润色一段对外沟通的邮件文案，要求语气礼貌专业、重点突出、简洁易读。';

  const c3: QuickPromptCard = new QuickPromptCard();
  c3.tag = '分析';
  c3.title = '梳理方案优劣';
  c3.desc = '对比关键维度，辅助做出清晰决策';
  c3.prompt = '请帮我从可行性、成本、周期与风险四个维度，对比两个备选方案的优劣并给出建议。';

  const c4: QuickPromptCard = new QuickPromptCard();
  c4.tag = '计划';
  c4.title = '拆解本周待办';
  c4.desc = '按优先级排序，规划每天推进节奏';
  c4.prompt = '请帮我把本周的主要工作目标拆解成可执行清单，按轻重缓急排出每日推进顺序。';

  return [c1, c2, c3, c4];
}

function encodeUtf8Bytes(input: string): ArrayBuffer {
  const bytes: number[] = [];
  for (let i: number = 0; i < input.length; i++) {
    let code: number = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xC0 | (code >> 6));
      bytes.push(0x80 | (code & 0x3F));
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < input.length) {
      const next: number = input.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        const cp: number = ((code - 0xD800) << 10) + (next - 0xDC00) + 0x10000;
        bytes.push(0xF0 | (cp >> 18));
        bytes.push(0x80 | ((cp >> 12) & 0x3F));
        bytes.push(0x80 | ((cp >> 6) & 0x3F));
        bytes.push(0x80 | (cp & 0x3F));
        i += 1;
      } else {
        bytes.push(0xEF, 0xBF, 0xBD);
      }
    } else {
      bytes.push(0xE0 | (code >> 12));
      bytes.push(0x80 | ((code >> 6) & 0x3F));
      bytes.push(0x80 | (code & 0x3F));
    }
  }
  const view: Uint8Array = new Uint8Array(bytes.length);
  for (let j: number = 0; j < bytes.length; j++) {
    view[j] = bytes[j];
  }
  return view.buffer;
}

@Component
struct ChatMessageItem {
  msgId: string = '';
  initialMsg: ChatMessage = new ChatMessage();
  getMessageById: (id: string) => ChatMessage | null = () => null;
  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Consume('clarvy_chat_colors') colors: ThemeColors;
  @Consume('clarvy_msg_signal') @Watch('onMsgSignal') msgSignal: string;

  @State itemMsg: ChatMessage = new ChatMessage();
  @State parsed: ParsedAssistant = new ParsedAssistant();
  @State effectiveOptionGroups: OptionGroup[] = [];

  @State thinkingToggled: boolean = false;
  @State expandedToolKeys: string[] = [];
  @State copiedBlockKey: string = '';
  @State selectedOptionKeys: string[] = [];
  @State submittedOptionGroupKeys: string[] = [];
  @State permAnswerKeys: string[] = [];

  private copyResetTimer: number = -1;
  private lastTextLen: number = -1;
  private lastThinkingLen: number = -1;
  private lastThinkingDur: number = -1;
  private lastToolSig: string = '';
  private lastStreaming: boolean = false;
  private lastStatus: string = '';
  private lastErrorSig: string = '';
  private lastPermSig: string = '';

  aboutToAppear(): void {
    const latest: ChatMessage | null = this.getMessageById(this.msgId);
    this.applyMessage(latest !== null ? latest : this.initialMsg);
  }

  aboutToDisappear(): void {
    if (this.copyResetTimer !== -1) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = -1;
    }
  }

  onMsgSignal(): void {
    const sep: number = this.msgSignal.indexOf('|');
    const targetId: string = sep >= 0 ? this.msgSignal.substring(0, sep) : '';
    if (targetId !== '*' && targetId !== this.msgId) {
      return;
    }
    const fresh: ChatMessage | null = this.getMessageById(this.msgId);
    if (fresh === null) {
      return;
    }
    if (!this.hasMessageChanged(fresh)) {
      return;
    }
    this.applyMessage(fresh);
  }

  private computeToolSig(tools: ToolItem[]): string {
    if (tools.length === 0) {
      return '0';
    }
    let runningCount: number = 0;
    let errorCount: number = 0;
    let outLen: number = 0;
    for (let i: number = 0; i < tools.length; i++) {
      const t: ToolItem = tools[i];
      if (t.running) {
        runningCount += 1;
      }
      if (t.isError) {
        errorCount += 1;
      }
      outLen += t.output.length + t.preview.length + t.summary.length;
    }
    return tools.length.toString() + ':' + runningCount.toString() + ':' + errorCount.toString() + ':' + outLen.toString();
  }

  private computePermSig(perm: PermissionRequestItem | null): string {
    if (perm === null) {
      return '';
    }
    return perm.requestId + ':' + (perm.settled ? '1' : '0') + ':' + perm.behavior + ':' + perm.settledReason;
  }

  private hasMessageChanged(fresh: ChatMessage): boolean {
    const toolSig: string = this.computeToolSig(fresh.tools);
    const errorSig: string = fresh.errorCode + ':' + fresh.errorTitle + ':' + fresh.errorMessage;
    const permSig: string = this.computePermSig(fresh.permission);
    if (
      fresh.text.length === this.lastTextLen &&
      fresh.thinkingText.length === this.lastThinkingLen &&
      fresh.thinkingDurationMs === this.lastThinkingDur &&
      toolSig === this.lastToolSig &&
      fresh.streaming === this.lastStreaming &&
      fresh.status === this.lastStatus &&
      errorSig === this.lastErrorSig &&
      permSig === this.lastPermSig &&
      fresh.text === this.itemMsg.text
    ) {
      return false;
    }
    return true;
  }

  private applyMessage(fresh: ChatMessage): void {
    this.lastTextLen = fresh.text.length;
    this.lastThinkingLen = fresh.thinkingText.length;
    this.lastThinkingDur = fresh.thinkingDurationMs;
    this.lastToolSig = this.computeToolSig(fresh.tools);
    this.lastStreaming = fresh.streaming;
    this.lastStatus = fresh.status;
    this.lastErrorSig = fresh.errorCode + ':' + fresh.errorTitle + ':' + fresh.errorMessage;
    this.lastPermSig = this.computePermSig(fresh.permission);

    if (fresh.role !== 'user' && fresh.role !== 'system' && fresh.role !== 'permission') {
      const nextParsed: ParsedAssistant = getCachedParsedAssistant(fresh);
      this.parsed = nextParsed;
      this.effectiveOptionGroups = fresh.optionGroups.length > 0 ? fresh.optionGroups : nextParsed.optionGroups;
    } else {
      this.effectiveOptionGroups = [];
    }

    if (fresh === this.itemMsg) {
      this.itemMsg = fresh.clone();
    } else {
      this.itemMsg = fresh;
    }
  }

  private getBlock(idx: number): MarkdownBlock | null {
    if (idx < 0 || idx >= this.parsed.blocks.length) {
      return null;
    }
    return this.parsed.blocks[idx];
  }

  private getBlockType(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.type : 'paragraph';
  }

  private getBlockLevel(idx: number): number {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.level : 1;
  }

  private getBlockText(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.text : '';
  }

  private getBlockLanguage(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null || b.language.length === 0) {
      return '代码';
    }
    return b.language;
  }

  private getBlockItems(idx: number): string[] {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.items : [];
  }

  private getBlockListItem(blockIdx: number, liIdx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b === null || liIdx < 0 || liIdx >= b.items.length) {
      return '';
    }
    return b.items[liIdx];
  }

  private isThinkingExpanded(): boolean {
    const defaultOpen: boolean = this.itemMsg.streaming && this.itemMsg.text.trim().length === 0;
    return this.thinkingToggled ? !defaultOpen : defaultOpen;
  }

  private toggleThinking(): void {
    triggerLightTap();
    this.thinkingToggled = !this.thinkingToggled;
  }

  private getThinkingHeaderTitle(): string {
    if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
      return '正在思考...';
    }
    if (this.itemMsg.thinkingDurationMs > 0) {
      const sec: string = (this.itemMsg.thinkingDurationMs / 1000).toFixed(1);
      return '思考过程（' + sec + ' 秒）';
    }
    return '思考过程';
  }

  private getTool(idx: number): ToolItem | null {
    if (idx < 0 || idx >= this.itemMsg.tools.length) {
      return null;
    }
    return this.itemMsg.tools[idx];
  }

  private getToolKey(tool: ToolItem, idx: number): string {
    const bid: string = tool.blockId.length > 0 ? tool.blockId : idx.toString();
    return this.msgId + '_tool_' + bid;
  }

  private getToolKeyByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return this.msgId + '_tool_' + idx.toString();
    }
    return this.getToolKey(t, idx);
  }

  private isToolRunningByIdx(idx: number): boolean {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null && t.running;
  }

  private isToolErrorByIdx(idx: number): boolean {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null && t.isError;
  }

  private getToolSummaryByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '辅助处理';
    }
    if (t.summary.trim().length > 0) {
      return t.summary.trim();
    }
    return humanizeToolName(t.toolName);
  }

  private getToolStatusByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    return humanizeToolStatus(t.running, t.isError);
  }

  private getToolInputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null ? t.inputPreview.trim() : '';
  }

  private getToolFullOutputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    return t.output.length > 0 ? t.output : t.preview;
  }

  private getToolTruncatedOutputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    const src: string = t.output.trim().length > 0 ? t.output.trim() : t.preview.trim();
    if (src.length === 0) {
      return '';
    }
    const lines: string[] = src.split('\n');
    const maxLines: number = 8;
    if (lines.length <= maxLines && src.length <= 600) {
      return src;
    }
    const sliced: string[] = [];
    const limit: number = lines.length < maxLines ? lines.length : maxLines;
    for (let i: number = 0; i < limit; i++) {
      sliced.push(lines[i]);
    }
    let joined: string = sliced.join('\n');
    if (joined.length > 600) {
      joined = joined.substring(0, 600);
    }
    return joined + '\n… 内容较长，可点击右上角复制查看完整内容';
  }

  private isToolExpanded(key: string): boolean {
    for (let i: number = 0; i < this.expandedToolKeys.length; i++) {
      if (this.expandedToolKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private toggleTool(key: string): void {
    triggerLightTap();
    const next: string[] = [];
    let found: boolean = false;
    for (let i: number = 0; i < this.expandedToolKeys.length; i++) {
      if (this.expandedToolKeys[i] === key) {
        found = true;
      } else {
        next.push(this.expandedToolKeys[i]);
      }
    }
    if (!found) {
      next.push(key);
    }
    this.expandedToolKeys = next;
  }

  private copyTextToPasteboard(blockKey: string, text: string): void {
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      this.copiedBlockKey = blockKey;
      if (this.copyResetTimer !== -1) {
        clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = -1;
        this.copiedBlockKey = '';
      }, 1500);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const tip: string = e.message !== undefined && e.message.length > 0 ? '复制失败' : '复制失败';
      promptAction.showToast({ message: tip, duration: 1500 });
    }
  }

  private getFriendlyErrorBody(): string {
    return humanizeError(0, this.itemMsg.errorCode, this.itemMsg.errorMessage);
  }

  private getOptionGroupKey(groupIndex: number): string {
    return this.msgId + '_og_' + groupIndex.toString();
  }

  private getOptionChoiceKey(groupKey: string, label: string): string {
    return groupKey + '::' + label;
  }

  private isOptionGroupSubmitted(groupKey: string): boolean {
    for (let i: number = 0; i < this.submittedOptionGroupKeys.length; i++) {
      if (this.submittedOptionGroupKeys[i] === groupKey) {
        return true;
      }
    }
    return false;
  }

  private isOptionSelected(groupKey: string, label: string): boolean {
    const target: string = this.getOptionChoiceKey(groupKey, label);
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      if (this.selectedOptionKeys[i] === target) {
        return true;
      }
    }
    return false;
  }

  private getSelectedLabelsForGroup(groupKey: string): string[] {
    const prefix: string = groupKey + '::';
    const result: string[] = [];
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const item: string = this.selectedOptionKeys[i];
      if (item.indexOf(prefix) === 0) {
        result.push(item.substring(prefix.length));
      }
    }
    return result;
  }

  private toggleOptionChoice(groupKey: string, multi: boolean, label: string): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    triggerLightTap();
    const target: string = this.getOptionChoiceKey(groupKey, label);
    const prefix: string = groupKey + '::';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const cur: string = this.selectedOptionKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Replace single choice
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.selectedOptionKeys = next;
  }

  private submitOptionGroup(groupKey: string, group: OptionGroup): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    const labels: string[] = this.getSelectedLabelsForGroup(groupKey);
    if (labels.length === 0) {
      return;
    }
    triggerConfirmTap();
    const nextSubmitted: string[] = this.submittedOptionGroupKeys.slice();
    nextSubmitted.push(groupKey);
    this.submittedOptionGroupKeys = nextSubmitted;
    const answerText: string = group.question.trim().length > 0
      ? group.question.trim() + '：' + labels.join('、')
      : labels.join('、');
    this.onSendMessage(answerText, []);
  }

  private getPermAnswerEntryKey(requestId: string, question: string, label: string): string {
    return requestId + '||' + question + '||' + label;
  }

  private isPermAnswerSelected(requestId: string, question: string, label: string): boolean {
    const key: string = this.getPermAnswerEntryKey(requestId, question, label);
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      if (this.permAnswerKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private togglePermAnswer(requestId: string, question: string, multi: boolean, label: string): void {
    triggerLightTap();
    const target: string = this.getPermAnswerEntryKey(requestId, question, label);
    const prefix: string = requestId + '||' + question + '||';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      const cur: string = this.permAnswerKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Single choice replace
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.permAnswerKeys = next;
  }

  private buildPermAnswerMap(perm: PermissionRequestItem): Map<string, string> {
    const map: Map<string, string> = new Map<string, string>();
    for (let qIdx: number = 0; qIdx < perm.questions.length; qIdx++) {
      const q: OptionGroup = perm.questions[qIdx];
      const prefix: string = perm.requestId + '||' + q.question + '||';
      const chosen: string[] = [];
      for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
        const entry: string = this.permAnswerKeys[i];
        if (entry.indexOf(prefix) === 0) {
          chosen.push(entry.substring(prefix.length));
        }
      }
      if (chosen.length > 0) {
        map.set(q.question, chosen.join(', '));
      }
    }
    return map;
  }

  @Builder
  UserMessageBuilder() {
    Column({ space: 6 }) {
      if (this.itemMsg.media.length > 0) {
        Row({ space: 6 }) {
          ForEach(this.itemMsg.media, (att: MediaAttachment, idx: number) => {
            Row({ space: 4 }) {
              Text(att.kind === 'image' ? '图' : '文')
                .fontSize(10.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
              Text(att.filename.length > 0 ? att.filename : '资料')
                .fontSize(12)
                .fontColor(this.colors.muted)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 160 })
            }
            .padding({ left: 8, right: 10, top: 5, bottom: 5 })
            .backgroundColor(this.colors.surface)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.border })
          }, (att: MediaAttachment, idx: number) => this.msgId + '_att_' + idx.toString() + '_' + att.filename)
        }
        .justifyContent(FlexAlign.End)
      }

      if (this.itemMsg.text.trim().length > 0) {
        Column() {
          Text(this.itemMsg.text)
            .fontSize(15)
            .fontColor(this.colors.fg)
            .lineHeight(24)
            .copyOption(CopyOptions.LocalDevice)
        }
        .constraintSize({ maxWidth: '82%' })
        .padding({ left: 14, right: 14, top: 10, bottom: 10 })
        .backgroundColor(this.colors.bubble)
        .borderRadius({ topLeft: 16, topRight: 16, bottomLeft: 16, bottomRight: 4 })
        .border({ width: 1, color: this.colors.border })
        .shadow({
          radius: 8,
          color: this.colors.shadowSoft,
          offsetX: 0,
          offsetY: 1
        })
      }

      if (this.itemMsg.status === 'sending' || this.itemMsg.status === 'error') {
        Text(this.itemMsg.status === 'sending' ? '发送中...' : '发送失败')
          .fontSize(11)
          .fontColor(this.itemMsg.status === 'error' ? this.colors.danger : this.colors.faint)
          .padding({ right: 4 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.End)
    .padding({ left: 16, right: 16 })
  }

  @Builder
  ThinkingDisclosureBuilder() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else {
          Text('◈')
            .fontSize(12)
            .fontColor(this.colors.muted)
        }

        Text(this.getThinkingHeaderTitle())
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .fontFamily('HarmonyOS Sans SC')
          .layoutWeight(1)

        Text(this.isThinkingExpanded() ? '▾' : '▸')
          .fontSize(12)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.toggleThinking();
      })

      if (this.isThinkingExpanded()) {
        Column() {
          Text(this.itemMsg.thinkingText)
            .fontSize(13)
            .fontColor(this.colors.muted)
            .fontFamily('HarmonyOS Sans SC')
            .lineHeight(20)
            .width('100%')
        }
        .width('100%')
        .padding({ left: 10, top: 2, bottom: 2 })
        .border({ width: { left: 2 }, color: this.colors.borderStrong })
      }
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 10, bottom: 10 })
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  ToolCallPillByIndexBuilder(idx: number) {
    // Platform Iron Rule: tool failures strictly stay neutral gray, never red danger cards.
    Column({ space: 0 }) {
      Row({ space: 8 }) {
        if (this.isToolRunningByIdx(idx)) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else if (this.isToolErrorByIdx(idx)) {
          Text('ⓘ')
            .fontSize(12.5)
            .fontColor(this.colors.muted)
        } else {
          Text('✓')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
        }

        Text(this.getToolSummaryByIdx(idx))
          .fontSize(12.5)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        if (this.getToolStatusByIdx(idx).length > 0) {
          Text(this.getToolStatusByIdx(idx))
            .fontSize(11.5)
            .fontColor(this.colors.faint)
        }

        Text(this.isToolExpanded(this.getToolKeyByIdx(idx)) ? '▾' : '▸')
          .fontSize(11)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .constraintSize({ minHeight: 38 })
      .padding({ left: 11, right: 11, top: 6, bottom: 6 })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.toggleTool(this.getToolKeyByIdx(idx));
      })

      if (this.isToolExpanded(this.getToolKeyByIdx(idx))) {
        Column({ space: 8 }) {
          if (this.getToolInputByIdx(idx).length > 0) {
            Column({ space: 4 }) {
              Text('操作内容')
                .fontSize(11.5)
                .fontColor(this.colors.faint)
              Text(this.getToolInputByIdx(idx))
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
                .padding(8)
                .backgroundColor(this.colors.code)
                .borderRadius(6)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }

          if (this.getToolTruncatedOutputByIdx(idx).length > 0) {
            Column({ space: 4 }) {
              Row() {
                Text(this.isToolErrorByIdx(idx) ? '执行反馈' : '执行结果')
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                Blank()
                Text(this.copiedBlockKey === this.getToolKeyByIdx(idx) ? '已复制 ✓' : '复制')
                  .fontSize(11.5)
                  .fontColor(this.copiedBlockKey === this.getToolKeyByIdx(idx)
                    ? this.colors.success
                    : this.colors.muted)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .onClick(() => {
                    this.copyTextToPasteboard(
                      this.getToolKeyByIdx(idx),
                      this.getToolFullOutputByIdx(idx)
                    );
                  })
              }
              .width('100%')

              Text(this.getToolTruncatedOutputByIdx(idx))
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
                .padding(8)
                .backgroundColor(this.colors.code)
                .borderRadius(6)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }
        }
        .width('100%')
        .padding({ left: 11, right: 11, top: 4, bottom: 10 })
        .border({ width: { top: 0.5 }, color: this.colors.border })
      }
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(10)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  MarkdownBlockByIndexBuilder(blockIdx: number) {
    if (this.getBlockType(blockIdx) === 'heading') {
      if (this.getBlockLevel(blockIdx) <= 1) {
        Text(this.getBlockText(blockIdx))
          .fontSize(20)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .lineHeight(27)
          .width('100%')
          .margin({ top: 6, bottom: 2 })
          .copyOption(CopyOptions.LocalDevice)
      } else if (this.getBlockLevel(blockIdx) === 2) {
        Column() {
          Text(this.getBlockText(blockIdx))
            .fontSize(18)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .lineHeight(25)
            .width('100%')
            .copyOption(CopyOptions.LocalDevice)
        }
        .width('100%')
        .padding({ bottom: 6 })
        .margin({ top: 6, bottom: 2 })
        .border({ width: { bottom: 1 }, color: this.colors.border })
      } else {
        Text(this.getBlockText(blockIdx))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .lineHeight(23)
          .width('100%')
          .margin({ top: 4, bottom: 2 })
          .copyOption(CopyOptions.LocalDevice)
      }
    } else if (this.getBlockType(blockIdx) === 'quote') {
      Column() {
        Text(this.getBlockText(blockIdx))
          .fontSize(14.5)
          .fontColor(this.colors.muted)
          .lineHeight(23)
          .width('100%')
          .copyOption(CopyOptions.LocalDevice)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .backgroundColor(this.colors.surface)
      .border({ width: { left: 3 }, color: this.colors.quoteBar })
      .borderRadius({ topLeft: 0, topRight: 8, bottomRight: 8, bottomLeft: 0 })
      .clip(true)
    } else if (this.getBlockType(blockIdx) === 'list') {
      Column({ space: 6 }) {
        ForEach(this.getBlockItems(blockIdx), (li: string, liIdx: number) => {
          Row({ space: 8 }) {
            Text('•')
              .fontSize(15)
              .fontColor(this.colors.faint)
              .lineHeight(25)
            Text(this.getBlockListItem(blockIdx, liIdx))
              .fontSize(15)
              .fontColor(this.colors.fg)
              .lineHeight(25)
              .layoutWeight(1)
              .copyOption(CopyOptions.LocalDevice)
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
          .padding({ left: 8 })
        }, (li: string, liIdx: number) => this.msgId + '_li_' + blockIdx.toString() + '_' + liIdx.toString())
      }
      .width('100%')
    } else if (this.getBlockType(blockIdx) === 'code') {
      Column({ space: 0 }) {
        Row() {
          Text(this.getBlockLanguage(blockIdx))
            .fontSize(11.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.faint)
          Blank()
          Text(this.copiedBlockKey === this.msgId + '_code_' + blockIdx.toString() ? '已复制 ✓' : '复制')
            .fontSize(11.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.copiedBlockKey === this.msgId + '_code_' + blockIdx.toString()
              ? this.colors.success
              : this.colors.muted)
            .padding({ left: 10, right: 10, top: 4, bottom: 4 })
            .borderRadius(6)
            .backgroundColor(this.copiedBlockKey === this.msgId + '_code_' + blockIdx.toString()
              ? this.colors.successSoft
              : Color.Transparent)
            .onClick(() => {
              this.copyTextToPasteboard(this.msgId + '_code_' + blockIdx.toString(), this.getBlockText(blockIdx));
            })
        }
        .width('100%')
        .height(34)
        .padding({ left: 12, right: 8 })
        .backgroundColor(this.colors.surface)
        .border({ width: { bottom: 0.5 }, color: this.colors.border })
        .alignItems(VerticalAlign.Center)

        Scroll() {
          Text(this.getBlockText(blockIdx))
            .fontSize(13)
            .fontFamily('monospace')
            .fontColor(this.colors.fg)
            .lineHeight(20)
            .padding(12)
            .copyOption(CopyOptions.LocalDevice)
        }
        .width('100%')
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .backgroundColor(this.colors.code)
      }
      .width('100%')
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    } else {
      Text(this.getBlockText(blockIdx))
        .fontSize(15)
        .fontColor(this.colors.fg)
        .lineHeight(25)
        .width('100%')
        .copyOption(CopyOptions.LocalDevice)
    }
  }

  @Builder
  OptionGroupCardBuilder(group: OptionGroup, groupIdx: number) {
    Column({ space: 10 }) {
      Row({ space: 6 }) {
        Text(group.question.length > 0 ? group.question : '请选择一项')
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .layoutWeight(1)
        if (group.multi) {
          Text('多选')
            .fontSize(11)
            .fontColor(this.colors.accent)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.accentSoft)
            .borderRadius(4)
        }
        if (this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
          Text('已提交')
            .fontSize(11)
            .fontColor(this.colors.success)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.successSoft)
            .borderRadius(4)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column({ space: 8 }) {
        ForEach(group.options, (opt: OptionItem, optIdx: number) => {
          Row({ space: 10 }) {
            Text(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? (group.multi ? '☑' : '●')
              : (group.multi ? '☐' : '○'))
              .fontSize(15)
              .fontColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
                ? this.colors.accent
                : this.colors.faint)

            Column({ space: 2 }) {
              Text(opt.label)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
              if (opt.desc.length > 0) {
                Text(opt.desc)
                  .fontSize(12)
                  .fontColor(this.colors.faint)
                  .lineHeight(17)
              }
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .constraintSize({ minHeight: 44 })
          .padding({ left: 12, right: 12, top: 9, bottom: 9 })
          .borderRadius(8)
          .backgroundColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
            ? this.colors.accentSoft
            : this.colors.bg)
          .border({
            width: 1,
            color: this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? this.colors.accent
              : this.colors.border
          })
          .onClick(() => {
            this.toggleOptionChoice(this.getOptionGroupKey(groupIdx), group.multi, opt.label);
          })
        }, (opt: OptionItem, optIdx: number) => this.msgId + '_o_' + groupIdx.toString() + '_' + optIdx.toString() + '_' + opt.label)
      }
      .width('100%')

      if (!this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
        Row() {
          Blank()
          Text('提交选择')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primaryFg
              : this.colors.faint)
            .padding({ left: 16, right: 16, top: 8, bottom: 8 })
            .borderRadius(8)
            .backgroundColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primary
              : this.colors.skeleton)
            .onClick(() => {
              this.submitOptionGroup(this.getOptionGroupKey(groupIdx), group);
            })
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  PermissionCardBuilder(perm: PermissionRequestItem) {
    Column() {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text(perm.isAskUserQuestion ? '需要你的回答' : '需要你的确认')
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          if (perm.toolName.length > 0) {
            Text(humanizeToolName(perm.toolName))
              .fontSize(11.5)
              .fontFamily('HarmonyOS Sans SC')
              .fontColor(this.colors.warning)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(4)
              .backgroundColor(this.colors.warningSoft)
          }
          Blank()
          if (perm.settled) {
            Text(perm.behavior === 'allow' ? '已批准' : '已拒绝')
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(perm.behavior === 'allow' ? this.colors.success : this.colors.muted)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(4)
              .backgroundColor(perm.behavior === 'allow' ? this.colors.successSoft : this.colors.bg)
          }
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        if (perm.isAskUserQuestion && perm.questions.length > 0) {
          Column({ space: 10 }) {
            ForEach(perm.questions, (q: OptionGroup, qIdx: number) => {
              Column({ space: 6 }) {
                Text(q.question)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
                  .width('100%')

                ForEach(q.options, (opt: OptionItem, optIdx: number) => {
                  Row({ space: 8 }) {
                    Text(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? (q.multi ? '☑' : '●')
                      : (q.multi ? '☐' : '○'))
                      .fontSize(14)
                      .fontColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                        ? this.colors.accent
                        : this.colors.faint)
                    Column({ space: 2 }) {
                      Text(opt.label)
                        .fontSize(13.5)
                        .fontColor(this.colors.fg)
                      if (opt.desc.length > 0) {
                        Text(opt.desc)
                          .fontSize(11.5)
                          .fontColor(this.colors.faint)
                      }
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                  }
                  .width('100%')
                  .constraintSize({ minHeight: 40 })
                  .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                  .borderRadius(8)
                  .backgroundColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                    ? this.colors.accentSoft
                    : this.colors.bg)
                  .border({
                    width: 1,
                    color: this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? this.colors.accent
                      : this.colors.border
                  })
                  .onClick(() => {
                    if (!perm.settled) {
                      this.togglePermAnswer(perm.requestId, q.question, q.multi, opt.label);
                    }
                  })
                }, (opt: OptionItem, optIdx: number) => perm.requestId + '_qo_' + qIdx.toString() + '_' + optIdx.toString())
              }
              .width('100%')
            }, (q: OptionGroup, qIdx: number) => perm.requestId + '_q_' + qIdx.toString())
          }
          .width('100%')
        } else if (perm.inputPreview.trim().length > 0) {
          Text(perm.inputPreview.trim())
            .fontSize(12.5)
            .fontColor(this.colors.muted)
            .lineHeight(19)
            .width('100%')
            .padding(10)
            .backgroundColor(this.colors.code)
            .borderRadius(8)
        }

        if (!perm.settled) {
          Row({ space: 10 }) {
            Text(perm.isAskUserQuestion ? '跳过' : '拒绝')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .backgroundColor(this.colors.surface)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                triggerConfirmTap();
                this.onRespondPermission(perm.requestId, false, '用户拒绝', new Map<string, string>());
              })

            Text(perm.isAskUserQuestion ? '提交回答' : '批准执行')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
              .backgroundColor(this.colors.primary)
              .borderRadius(10)
              .onClick(() => {
                triggerConfirmTap();
                if (perm.isAskUserQuestion) {
                  this.onRespondPermission(perm.requestId, true, '', this.buildPermAnswerMap(perm));
                } else {
                  this.onRespondPermission(perm.requestId, true, '', new Map<string, string>());
                }
              })
          }
          .width('100%')
          .margin({ top: 2 })
        } else if (perm.settledReason.length > 0) {
          Text(perm.settledReason)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .width('100%')
        }
      }
      .width('100%')
      .padding(14)
      .border({ width: { left: 3.5 }, color: this.colors.warning })
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .clip(true)
  }

  @Builder
  AssistantContentBuilder() {
    Column({ space: 10 }) {
      if (this.itemMsg.thinkingText.trim().length > 0) {
        this.ThinkingDisclosureBuilder()
      }

      if (this.itemMsg.tools.length > 0) {
        Column({ space: 6 }) {
          ForEach(this.itemMsg.tools, (tool: ToolItem, idx: number) => {
            this.ToolCallPillByIndexBuilder(idx)
          }, (tool: ToolItem, idx: number) => this.getToolKey(tool, idx))
        }
        .width('100%')
      }

      if (this.parsed.blocks.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.parsed.blocks, (block: MarkdownBlock, blockIdx: number) => {
            this.MarkdownBlockByIndexBuilder(blockIdx)
          }, (block: MarkdownBlock, blockIdx: number) => this.msgId + '_b_' + blockIdx.toString() + '_' + block.type)
        }
        .width('100%')
      } else if (this.itemMsg.streaming && this.itemMsg.thinkingText.trim().length === 0 && this.itemMsg.tools.length === 0) {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
          Text('正在组织回复...')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .padding({ top: 4, bottom: 4 })
      }

      if (this.itemMsg.errorCode.length > 0 || this.itemMsg.errorMessage.length > 0) {
        Column({ space: 4 }) {
          Text(this.itemMsg.errorTitle.length > 0 ? this.itemMsg.errorTitle : '本次回复未能完成')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.danger)
          if (this.getFriendlyErrorBody().length > 0) {
            Text(this.getFriendlyErrorBody())
              .fontSize(12.5)
              .fontColor(this.colors.danger)
              .lineHeight(18)
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(12)
        .backgroundColor(this.colors.dangerSoft)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.danger })
      }

      if (this.effectiveOptionGroups.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.effectiveOptionGroups, (group: OptionGroup, gIdx: number) => {
            this.OptionGroupCardBuilder(group, gIdx)
          }, (group: OptionGroup, gIdx: number) => this.getOptionGroupKey(gIdx))
        }
        .width('100%')
      }

      if (this.itemMsg.permission !== null) {
        this.PermissionCardBuilder(this.itemMsg.permission)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16 })
  }

  build() {
    Column() {
      if (this.itemMsg.role === 'user') {
        this.UserMessageBuilder()
      } else if (this.itemMsg.role === 'system') {
        Row() {
          Text(this.itemMsg.text)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .padding({ left: 12, right: 12, top: 5, bottom: 5 })
            .backgroundColor(this.colors.surface)
            .borderRadius(999)
            .border({ width: 0.5, color: this.colors.border })
        }
        .width('100%')
        .justifyContent(FlexAlign.Center)
        .padding({ left: 16, right: 16 })
      } else if (this.itemMsg.role === 'permission' && this.itemMsg.permission !== null) {
        Column() {
          this.PermissionCardBuilder(this.itemMsg.permission)
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      } else {
        this.AssistantContentBuilder()
      }
    }
    .width('100%')
  }
}

@Component
export struct ChatView {
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  @Prop @Watch('onColorsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop messages: ChatMessage[] = [];
  @Prop @Watch('onMessageTickUpdated') messageTick: number = 0;
  @Prop @Watch('onStreamingChanged') streaming: boolean = false;
  @Prop turnStatus: string = '';
  @Prop turnDetail: string = '';
  @Prop connectionState: string = 'DISCONNECTED';
  @Prop models: ModelInfo[] = [];
  @Prop selectedModelId: string = '';
  @Prop selectedEffort: string = '';
  @Prop @Watch('onExternalModelPickerTrigger') openModelPickerTick: number = 0;

  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onStopGeneration: () => void = () => {};
  onSelectModel: (modelId: string, effort: string) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Provide('clarvy_chat_colors') providedColors: ThemeColors = resolveThemeColors('light', false);
  @Provide('clarvy_msg_signal') msgSignal: string = '';

  @State draftText: string = '';
  @State pendingMedia: MediaAttachment[] = [];
  @State nextSuggestions: string[] = [];
  @State isAtBottom: boolean = true;

  @State activeSheet: string = ''; // '' | 'model' | 'attach'
  @State sheetVisible: boolean = false;

  @State pickerModelId: string = '';
  @State pickerEffort: string = '';

  @State attachMode: number = 0; // 0: note/text, 1: link
  @State attachTitleInput: string = '';
  @State attachBodyInput: string = '';
  @State attachUploading: boolean = false;

  private listScroller: Scroller = new Scroller();
  private quickPrompts: QuickPromptCard[] = createQuickPrompts();
  private scrollTimer: number = -1;
  private prevMessageCount: number = 0;
  private prevFirstMsgId: string = '';
  private prevLastMsgId: string = '';

  aboutToAppear(): void {
    this.providedColors = this.colors;
    this.syncMessageTrackers();
    this.refreshNextSuggestions();
  }

  aboutToDisappear(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = -1;
    }
  }

  onColorsChanged(): void {
    this.providedColors = this.colors;
  }

  onStreamingChanged(): void {
    this.refreshNextSuggestions();
  }

  private syncMessageTrackers(): void {
    this.prevMessageCount = this.messages.length;
    if (this.messages.length > 0) {
      this.prevFirstMsgId = this.messages[0].id;
      this.prevLastMsgId = this.messages[this.messages.length - 1].id;
    } else {
      this.prevFirstMsgId = '';
      this.prevLastMsgId = '';
    }
  }

  onMessageTickUpdated(): void {
    const count: number = this.messages.length;
    if (count === 0) {
      this.prevMessageCount = 0;
      this.prevFirstMsgId = '';
      this.prevLastMsgId = '';
      this.nextSuggestions = [];
      this.isAtBottom = true;
      return;
    }

    const firstId: string = this.messages[0].id;
    const lastId: string = this.messages[count - 1].id;
    const switchedSession: boolean = this.prevFirstMsgId.length > 0 && firstId !== this.prevFirstMsgId;
    const onlyLastStreaming: boolean =
      this.streaming &&
      count === this.prevMessageCount &&
      firstId === this.prevFirstMsgId &&
      lastId === this.prevLastMsgId;

    this.prevMessageCount = count;
    this.prevFirstMsgId = firstId;
    this.prevLastMsgId = lastId;

    if (onlyLastStreaming) {
      this.msgSignal = lastId + '|' + this.messageTick.toString();
    } else {
      this.msgSignal = '*|' + this.messageTick.toString();
    }

    if (switchedSession) {
      this.isAtBottom = true;
    }

    this.refreshNextSuggestions();
    if (this.isAtBottom) {
      this.scheduleScrollToBottom();
    }
  }

  private scheduleScrollToBottom(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
    }
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = -1;
      if (this.isAtBottom && this.messages.length > 0) {
        this.listScroller.scrollEdge(Edge.Bottom);
      }
    }, 45);
  }

  private handleListScrollIndex(start: number, end: number): void {
    if (this.messages.length === 0) {
      this.isAtBottom = true;
      return;
    }
    this.isAtBottom = end >= this.messages.length - 1;
  }

  private scrollToBottomNow(): void {
    triggerLightTap();
    this.isAtBottom = true;
    this.listScroller.scrollEdge(Edge.Bottom);
  }

  private findMessageById(id: string): ChatMessage | null {
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].id === id) {
        return this.messages[i];
      }
    }
    return null;
  }

  private refreshNextSuggestions(): void {
    if (this.streaming || this.messages.length === 0) {
      if (this.nextSuggestions.length > 0) {
        this.nextSuggestions = [];
      }
      return;
    }
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const m: ChatMessage = this.messages[i];
      if (m.role !== 'assistant') {
        continue;
      }
      let raw: string = m.nextSuggestion.trim();
      if (raw.length === 0 && m.text.length > 0) {
        const parsed: ParsedAssistant = getCachedParsedAssistant(m);
        raw = parsed.nextSuggestion.trim();
      }
      if (raw.length === 0) {
        if (this.nextSuggestions.length > 0) {
          this.nextSuggestions = [];
        }
        return;
      }
      const lines: string[] = raw.split('\n');
      const chips: string[] = [];
      for (let j: number = 0; j < lines.length; j++) {
        const clean: string = lines[j].trim();
        if (clean.length > 0 && chips.length < 4) {
          chips.push(clean);
        }
      }
      this.nextSuggestions = chips;
      return;
    }
    if (this.nextSuggestions.length > 0) {
      this.nextSuggestions = [];
    }
  }

  onExternalModelPickerTrigger(): void {
    if (this.openModelPickerTick > 0) {
      this.openModelPicker();
    }
  }

  private openModelPicker(): void {
    triggerLightTap();
    this.pickerModelId = this.selectedModelId;
    if (this.pickerModelId.length === 0 && this.models.length > 0) {
      this.pickerModelId = this.models[0].id;
    }
    this.pickerEffort = this.selectedEffort;
    this.activeSheet = 'model';
    this.sheetVisible = true;
  }

  private openAttachSheet(): void {
    triggerLightTap();
    this.attachMode = 0;
    this.attachTitleInput = '';
    this.attachBodyInput = '';
    this.activeSheet = 'attach';
    this.sheetVisible = true;
  }

  private closeActiveSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
  }

  private buildSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.sheetVisible = false;
        this.activeSheet = '';
      }
    };
    return opts;
  }

  private getModelDisplayLabel(): string {
    let name: string = '默认模型';
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.selectedModelId) {
        name = this.models[i].displayName.length > 0 ? this.models[i].displayName : this.models[i].id;
        break;
      }
    }
    if (name === '默认模型' && this.selectedModelId.length > 0) {
      name = this.selectedModelId;
    }
    if (name.length > 18) {
      name = name.substring(0, 18) + '…';
    }
    const effortLabel: string = this.formatEffortShort(this.selectedEffort);
    if (effortLabel.length > 0) {
      return name + ' · ' + effortLabel;
    }
    return name;
  }

  private formatEffortShort(effort: string): string {
    if (effort === 'low') {
      return '快捷';
    }
    if (effort === 'medium') {
      return '均衡';
    }
    if (effort === 'high') {
      return '深度';
    }
    if (effort === 'xhigh') {
      return '极深';
    }
    if (effort === 'max') {
      return '最大';
    }
    return '';
  }

  private formatEffortFull(effort: string): string {
    if (effort === '') {
      return '默认';
    }
    if (effort === 'low') {
      return '快捷响应';
    }
    if (effort === 'medium') {
      return '均衡思考';
    }
    if (effort === 'high') {
      return '深度思考';
    }
    if (effort === 'xhigh') {
      return '极深思考';
    }
    if (effort === 'max') {
      return '最大深度';
    }
    return effort;
  }

  private getPickerSupportedEfforts(): string[] {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.pickerModelId) {
        const list: string[] = [''];
        for (let j: number = 0; j < this.models[i].supportedEfforts.length; j++) {
          list.push(this.models[i].supportedEfforts[j]);
        }
        return list;
      }
    }
    return ['', 'low', 'medium', 'high'];
  }

  private getModelFeatureHint(m: ModelInfo): string {
    const hints: string[] = [];
    if (m.contextWindow >= 100000) {
      hints.push('长文本');
    }
    if (m.supportsVision) {
      hints.push('支持图片');
    }
    return hints.join(' · ');
  }

  private getPhaseStatusLabel(): string {
    const label: string = humanizeStageStatus(this.turnStatus, this.turnDetail);
    if (label.length > 0) {
      return label;
    }
    if (this.streaming) {
      return '正在处理你的请求...';
    }
    return '';
  }

  private shouldShowStatusStrip(): boolean {
    return this.streaming || this.getPhaseStatusLabel().length > 0;
  }

  private canSendNow(): boolean {
    if (this.streaming) {
      return false;
    }
    return this.draftText.trim().length > 0 || this.pendingMedia.length > 0;
  }

  private handlePrimaryAction(): void {
    if (this.streaming) {
      triggerConfirmTap();
      this.onStopGeneration();
      return;
    }
    if (!this.canSendNow()) {
      return;
    }
    triggerConfirmTap();
    this.isAtBottom = true;
    const textToSend: string = this.draftText.trim();
    const mediaToSend: MediaAttachment[] = this.pendingMedia.slice();
    this.draftText = '';
    this.pendingMedia = [];
    this.onSendMessage(textToSend, mediaToSend);
  }

  private handleOptionSend(text: string, media: MediaAttachment[]): void {
    if (this.streaming) {
      return;
    }
    this.isAtBottom = true;
    this.onSendMessage(text, media);
  }

  private removePendingMedia(index: number): void {
    triggerLightTap();
    const next: MediaAttachment[] = [];
    for (let i: number = 0; i < this.pendingMedia.length; i++) {
      if (i !== index) {
        next.push(this.pendingMedia[i]);
      }
    }
    this.pendingMedia = next;
  }

  private confirmAddAttachment(): void {
    if (this.attachUploading) {
      return;
    }
    const body: string = this.attachBodyInput.trim();
    if (body.length === 0) {
      promptAction.showToast({ message: '请输入需要参考的内容或链接', duration: 1500 });
      return;
    }
    triggerConfirmTap();
    if (this.attachMode === 1) {
      const att: MediaAttachment = new MediaAttachment();
      att.kind = 'file';
      att.filename = this.attachTitleInput.trim().length > 0 ? this.attachTitleInput.trim() : body;
      att.url = body;
      att.mimeType = 'text/plain';
      att.size = body.length;
      const next: MediaAttachment[] = this.pendingMedia.slice();
      next.push(att);
      this.pendingMedia = next;
      this.closeActiveSheet();
      return;
    }

    const rawName: string = this.attachTitleInput.trim().length > 0
      ? this.attachTitleInput.trim()
      : '参考资料-' + (Date.now() % 10000).toString() + '.md';
    const filename: string = rawName.indexOf('.') >= 0 ? rawName : rawName + '.md';
    const buf: ArrayBuffer = encodeUtf8Bytes(body);
    this.attachUploading = true;

    this.api.uploadFile(filename, 'text/markdown', buf).then((res: ApiResult<MediaAttachment>) => {
      this.attachUploading = false;
      if (res.ok && res.data !== null) {
        const next: MediaAttachment[] = this.pendingMedia.slice();
        next.push(res.data);
        this.pendingMedia = next;
        this.closeActiveSheet();
        promptAction.showToast({ message: '资料已添加', duration: 1500 });
      } else {
        this.fallbackAttachNote(filename, body);
      }
    }).catch(() => {
      this.attachUploading = false;
      this.fallbackAttachNote(filename, body);
    });
  }

  private fallbackAttachNote(filename: string, body: string): void {
    const snippet: string = '[' + filename + ']\n' + body;
    this.draftText = this.draftText.trim().length > 0
      ? this.draftText.trim() + '\n\n' + snippet
      : snippet;
    this.closeActiveSheet();
    promptAction.showToast({ message: '已插入到输入框', duration: 1500 });
  }

  @Builder
  EmptyWelcomeBuilder() {
    Scroll() {
      Column({ space: 18 }) {
        Column({ space: 10 }) {
          Stack({ alignContent: Alignment.Center }) {
            Column()
              .width(46)
              .height(46)
              .borderRadius(13)
              .linearGradient({
                angle: 135,
                colors: [
                  ['#7EC2FF', 0.0],
                  ['#2C84EC', 1.0]
                ]
              })
            Text('C')
              .fontSize(23)
              .fontWeight(FontWeight.Bold)
              .fontColor('#F7F8FA')
          }
          .width(46)
          .height(46)

          Text('你好，今天想推进什么？')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          Text('让复杂，从简。')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .margin({ top: 36, bottom: 8 })

        Column({ space: 10 }) {
          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[0])
            this.QuickPromptCardBuilder(this.quickPrompts[1])
          }
          .width('100%')

          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[2])
            this.QuickPromptCardBuilder(this.quickPrompts[3])
          }
          .width('100%')
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      }
      .width('100%')
      .padding({ bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  QuickPromptCardBuilder(card: QuickPromptCard) {
    Column({ space: 6 }) {
      Text(card.tag)
        .fontSize(11)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.accent)
        .padding({ left: 7, right: 7, top: 2, bottom: 2 })
        .borderRadius(4)
        .backgroundColor(this.colors.accentSoft)

      Text(card.title)
        .fontSize(13.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })

      Text(card.desc)
        .fontSize(12)
        .fontColor(this.colors.faint)
        .lineHeight(17)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .layoutWeight(1)
    .alignItems(HorizontalAlign.Start)
    .padding(12)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      triggerLightTap();
      this.draftText = card.prompt;
    })
  }

  @Builder
  ModelPickerSheetBuilder() {
    Column({ space: 14 }) {
      Row() {
        Text('模型与思考深度')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('完成')
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.accent)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerConfirmTap();
            this.closeActiveSheet();
            this.onSelectModel(this.pickerModelId, this.pickerEffort);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Scroll() {
        Column({ space: 8 }) {
          if (this.models.length === 0) {
            Text('当前将使用默认智能模型为你服务。')
              .fontSize(13)
              .fontColor(this.colors.faint)
              .padding({ top: 12, bottom: 12 })
          } else {
            ForEach(this.models, (m: ModelInfo) => {
              Row({ space: 10 }) {
                Column({ space: 4 }) {
                  Row({ space: 6 }) {
                    Text(m.displayName.length > 0 ? m.displayName : m.id)
                      .fontSize(14.5)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(m.locked ? this.colors.faint : this.colors.fg)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    if (m.promoLabel.length > 0) {
                      Text(m.promoLabel)
                        .fontSize(10.5)
                        .fontColor(this.colors.accent)
                        .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        .backgroundColor(this.colors.accentSoft)
                        .borderRadius(4)
                    }
                    if (m.degraded) {
                      Text('当前较繁忙')
                        .fontSize(10.5)
                        .fontColor(this.colors.warning)
                        .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        .backgroundColor(this.colors.warningSoft)
                        .borderRadius(4)
                    }
                  }
                  .alignItems(VerticalAlign.Center)

                  if (this.getModelFeatureHint(m).length > 0) {
                    Text(this.getModelFeatureHint(m))
                      .fontSize(11.5)
                      .fontColor(this.colors.faint)
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                if (this.pickerModelId === m.id) {
                  Text('✓')
                    .fontSize(16)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.colors.accent)
                } else if (m.locked) {
                  Text(m.minPlanName.length > 0 ? m.minPlanName : '未解锁')
                    .fontSize(11)
                    .fontColor(this.colors.faint)
                }
              }
              .width('100%')
              .padding({ left: 12, right: 12, top: 11, bottom: 11 })
              .borderRadius(12)
              .backgroundColor(this.pickerModelId === m.id ? this.colors.accentSoft : this.colors.bg)
              .border({
                width: 1,
                color: this.pickerModelId === m.id ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                if (!m.locked) {
                  triggerLightTap();
                  this.pickerModelId = m.id;
                }
              })
            }, (m: ModelInfo) => m.id)
          }
        }
        .width('100%')
      }
      .width('100%')
      .constraintSize({ maxHeight: 260 })
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)

      Column({ space: 8 }) {
        Text('思考深度')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .width('100%')

        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.getPickerSupportedEfforts(), (eff: string) => {
              Text(this.formatEffortFull(eff))
                .fontSize(12.5)
                .fontWeight(this.pickerEffort === eff ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.pickerEffort === eff ? this.colors.accent : this.colors.muted)
                .padding({ left: 13, right: 13, top: 8, bottom: 8 })
                .borderRadius(999)
                .backgroundColor(this.pickerEffort === eff ? this.colors.accentSoft : this.colors.bg)
                .border({
                  width: 1,
                  color: this.pickerEffort === eff ? this.colors.accent : this.colors.border
                })
                .onClick(() => {
                  triggerLightTap();
                  this.pickerEffort = eff;
                })
            }, (eff: string) => 'eff_' + eff)
          }
        }
        .width('100%')
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  AttachmentSheetBuilder() {
    Column({ space: 12 }) {
      Row() {
        Text('添加资料')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('关闭')
          .fontSize(13.5)
          .fontColor(this.colors.muted)
          .onClick(() => {
            if (!this.attachUploading) {
              triggerLightTap();
              this.closeActiveSheet();
            }
          })
      }
      .width('100%')

      Row({ space: 6 }) {
        Text('粘贴文字或笔记')
          .layoutWeight(1)
          .height(36)
          .textAlign(TextAlign.Center)
          .fontSize(13)
          .fontWeight(this.attachMode === 0 ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(this.attachMode === 0 ? this.colors.fg : this.colors.muted)
          .backgroundColor(this.attachMode === 0 ? this.colors.surface : Color.Transparent)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.attachMode = 0;
          })

        Text('添加链接')
          .layoutWeight(1)
          .height(36)
          .textAlign(TextAlign.Center)
          .fontSize(13)
          .fontWeight(this.attachMode === 1 ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(this.attachMode === 1 ? this.colors.fg : this.colors.muted)
          .backgroundColor(this.attachMode === 1 ? this.colors.surface : Color.Transparent)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.attachMode = 1;
          })
      }
      .width('100%')
      .padding(3)
      .backgroundColor(this.colors.sidebar)
      .borderRadius(10)

      TextInput({
        text: this.attachTitleInput,
        placeholder: '标题（可选）'
      })
        .width('100%')
        .height(44)
        .fontSize(14)
        .fontColor(this.colors.fg)
        .placeholderColor(this.colors.faint)
        .backgroundColor(this.colors.bg)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .padding({ left: 12, right: 12 })
        .onChange((val: string) => {
          this.attachTitleInput = val;
        })

      TextArea({
        text: this.attachBodyInput,
        placeholder: this.attachMode === 0 ? '粘贴需要参考的内容...' : '输入网页链接...'
      })
        .width('100%')
        .height(104)
        .fontSize(14)
        .fontColor(this.colors.fg)
        .placeholderColor(this.colors.faint)
        .backgroundColor(this.colors.bg)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .padding(12)
        .onChange((val: string) => {
          this.attachBodyInput = val;
        })

      Row({ space: 8 }) {
        if (this.attachUploading) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.colors.primaryFg)
        }
        Text(this.attachUploading ? '正在添加...' : '添加到对话')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.primaryFg)
      }
      .width('100%')
      .height(46)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.primary)
      .borderRadius(12)
      .onClick(() => {
        this.confirmAddAttachment();
      })
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  ActiveSheetBuilder() {
    if (this.activeSheet === 'model') {
      this.ModelPickerSheetBuilder()
    } else if (this.activeSheet === 'attach') {
      this.AttachmentSheetBuilder()
    }
  }

  build() {
    Column({ space: 0 }) {
      // Message List or Empty Welcome State + Floating Scroll-to-Bottom Pill
      if (this.messages.length === 0) {
        this.EmptyWelcomeBuilder()
      } else {
        Stack({ alignContent: Alignment.BottomEnd }) {
          List({ space: 18, scroller: this.listScroller }) {
            ForEach(this.messages, (msg: ChatMessage) => {
              ListItem() {
                ChatMessageItem({
                  msgId: msg.id,
                  initialMsg: msg,
                  getMessageById: (id: string): ChatMessage | null => {
                    return this.findMessageById(id);
                  },
                  onSendMessage: (text: string, media: MediaAttachment[]) => {
                    this.handleOptionSend(text, media);
                  },
                  onRespondPermission: (
                    requestId: string,
                    allow: boolean,
                    message: string,
                    answers: Map<string, string>
                  ) => {
                    this.onRespondPermission(requestId, allow, message, answers);
                  }
                })
              }
            }, (msg: ChatMessage) => msg.id)
          }
          .width('100%')
          .height('100%')
          .padding({ top: 14, bottom: 10 })
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
          .onScrollIndex((start: number, end: number) => {
            this.handleListScrollIndex(start, end);
          })
          .onReachEnd(() => {
            this.isAtBottom = true;
          })

          if (!this.isAtBottom) {
            Text('回到底部 ↓')
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .padding({ left: 12, right: 12, top: 7, bottom: 7 })
              .backgroundColor(this.colors.elevated)
              .borderRadius(999)
              .border({ width: 1, color: this.colors.borderStrong })
              .shadow({
                radius: 10,
                color: this.colors.shadowPop,
                offsetX: 0,
                offsetY: 2
              })
              .margin({ right: 14, bottom: 10 })
              .onClick(() => {
                this.scrollToBottomNow();
              })
          }
        }
        .width('100%')
        .layoutWeight(1)
      }

      // Live Phase Status Bar
      if (this.shouldShowStatusStrip()) {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(13)
            .height(13)
            .color(this.colors.accent)
          Text(this.getPhaseStatusLabel())
            .fontSize(12)
            .fontColor(this.colors.muted)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
        }
        .width('100%')
        .padding({ left: 18, right: 18, top: 4, bottom: 6 })
        .alignItems(VerticalAlign.Center)
      }

      // Cached Next Prediction Chips (computed once per non-streaming update)
      if (this.nextSuggestions.length > 0) {
        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.nextSuggestions, (chip: string, chipIdx: number) => {
              Text(chip)
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 260 })
                .padding({ left: 12, right: 12, top: 7, bottom: 7 })
                .backgroundColor(this.colors.surface)
                .borderRadius(999)
                .border({ width: 1, color: this.colors.border })
                .onClick(() => {
                  triggerLightTap();
                  this.draftText = chip;
                })
            }, (chip: string, chipIdx: number) => 'next_' + chipIdx.toString() + '_' + chip)
          }
          .padding({ left: 14, right: 14 })
        }
        .width('100%')
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .margin({ bottom: 8 })
      }

      // Floating Composite Input Box
      Column() {
        Column({ space: 4 }) {
          if (this.pendingMedia.length > 0) {
            Scroll() {
              Row({ space: 8 }) {
                ForEach(this.pendingMedia, (att: MediaAttachment, idx: number) => {
                  Row({ space: 6 }) {
                    Text(att.filename.length > 0 ? att.filename : '资料')
                      .fontSize(12)
                      .fontColor(this.colors.fg)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                      .constraintSize({ maxWidth: 140 })
                    Text('×')
                      .fontSize(14)
                      .fontColor(this.colors.faint)
                      .padding({ left: 2, right: 2 })
                      .onClick(() => {
                        this.removePendingMedia(idx);
                      })
                  }
                  .padding({ left: 10, right: 8, top: 5, bottom: 5 })
                  .backgroundColor(this.colors.bg)
                  .borderRadius(8)
                  .border({ width: 1, color: this.colors.border })
                }, (att: MediaAttachment, idx: number) => 'pm_' + idx.toString() + '_' + att.filename)
              }
              .padding({ left: 12, right: 12, top: 10, bottom: 2 })
            }
            .width('100%')
            .scrollable(ScrollDirection.Horizontal)
            .scrollBar(BarState.Off)
          }

          TextArea({ text: this.draftText, placeholder: '发消息给从简...' })
            .width('100%')
            .constraintSize({ minHeight: 44, maxHeight: 118 })
            .fontSize(15)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(Color.Transparent)
            .padding({ left: 14, right: 14, top: 10, bottom: 4 })
            .onChange((val: string) => {
              this.draftText = val;
            })

          Row({ space: 8 }) {
            Stack({ alignContent: Alignment.Center }) {
              Text('+')
                .fontSize(20)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.muted)
            }
            .width(36)
            .height(36)
            .borderRadius(999)
            .backgroundColor(this.colors.hover)
            .onClick(() => {
              this.openAttachSheet();
            })

            Row({ space: 4 }) {
              Text(this.getModelDisplayLabel())
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.muted)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 180 })
              Text('▾')
                .fontSize(10.5)
                .fontColor(this.colors.faint)
            }
            .height(32)
            .padding({ left: 11, right: 10 })
            .borderRadius(999)
            .backgroundColor(this.colors.hover)
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.openModelPicker();
            })

            Blank()

            Stack({ alignContent: Alignment.Center }) {
              if (this.streaming) {
                Column()
                  .width(10)
                  .height(10)
                  .borderRadius(2.5)
                  .backgroundColor(this.colors.primaryFg)
              } else {
                Text('↑')
                  .fontSize(17)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.canSendNow() ? this.colors.primaryFg : this.colors.faint)
              }
            }
            .width(34)
            .height(34)
            .borderRadius(999)
            .backgroundColor(this.streaming || this.canSendNow() ? this.colors.primary : this.colors.skeleton)
            .onClick(() => {
              this.handlePrimaryAction();
            })
          }
          .width('100%')
          .height(44)
          .padding({ left: 10, right: 10, bottom: 6 })
          .alignItems(VerticalAlign.Center)
        }
        .width('100%')
        .backgroundColor(this.colors.surface)
        .borderRadius(16)
        .border({ width: 1, color: this.colors.borderStrong })
        .shadow({
          radius: 14,
          color: this.colors.shadowPop,
          offsetX: 0,
          offsetY: 3
        })
      }
      .width('100%')
      .padding({ left: 12, right: 12, bottom: 8 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .bindSheet(this.sheetVisible, this.ActiveSheetBuilder(), this.buildSheetOptions())
  }
}
