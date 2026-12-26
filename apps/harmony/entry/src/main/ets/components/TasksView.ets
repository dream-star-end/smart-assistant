import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  CronJob,
  PendingDecision
} from '../model/Models';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import {
  formatChineseRelativeTime,
  formatScheduleHuman,
  humanizeDecisionSource,
  humanizeError
} from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class FreqOption {
  value: string = '';
  label: string = '';

  constructor(value: string, label: string) {
    this.value = value;
    this.label = label;
  }
}

class WeekdayOption {
  day: number = 1;
  label: string = '';

  constructor(day: number, label: string) {
    this.day = day;
    this.label = label;
  }
}

@Component
export struct TasksView {
  api: ClarvyApiClient = getSharedApiClient();
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop @Watch('onRefreshTickChange') refreshTick: number = 0;
  @Prop @Watch('onInitialTabChange') initialTab: number = 0;
  onBack: () => void = () => {};
  onPendingCountChange: (count: number) => void = () => {};

  @State activeTab: number = 0; // 0: 待确认, 1: 日程提醒
  @State loadingPending: boolean = false;
  @State loadingCron: boolean = false;
  @State isRefreshing: boolean = false;
  @State sheetVisible: boolean = false;

  // Pending decisions state
  @State pendingDecisions: PendingDecision[] = [];
  @State pendingError: string = '';
  @State busyDecisionId: string = '';

  // Schedule reminders state
  @State cronJobs: CronJob[] = [];
  @State cronError: string = '';
  @State busyCronId: string = '';
  @State runningCronId: string = '';
  @State confirmDeleteCronId: string = '';

  // Create reminder sheet state (3 fields only: content, frequency, time)
  @State reminderContent: string = '';
  @State reminderFreq: string = 'weekdays'; // 'once' | 'daily' | 'weekdays' | 'weekly'
  @State weeklyDaysMask: number = 2; // bit 1 = Monday
  @State onceQuickMode: string = 'today'; // 'today' | 'tomorrow' | 'custom'
  @State showOnceDatePicker: boolean = false;
  @State onceYear: number = 2026;
  @State onceMonth: number = 1;
  @State onceDay: number = 1;
  @State onceDate: Date = new Date();
  @State reminderHour: number = 9;
  @State reminderMinute: number = 0;
  @State reminderTime: Date = new Date(2026, 0, 1, 9, 0, 0);
  @State creatingReminder: boolean = false;

  private minOnceDate: Date = new Date(2025, 0, 1);
  private maxOnceDate: Date = new Date(2030, 11, 31);

  private readonly frequencyOptions: FreqOption[] = [
    new FreqOption('once', '仅一次'),
    new FreqOption('daily', '每天'),
    new FreqOption('weekdays', '工作日'),
    new FreqOption('weekly', '每周')
  ];

  private readonly weekdayOptions: WeekdayOption[] = [
    new WeekdayOption(1, '一'),
    new WeekdayOption(2, '二'),
    new WeekdayOption(3, '三'),
    new WeekdayOption(4, '四'),
    new WeekdayOption(5, '五'),
    new WeekdayOption(6, '六'),
    new WeekdayOption(0, '日')
  ];

  aboutToAppear(): void {
    this.activeTab = this.initialTab === 1 ? 1 : 0;
    this.initOnceDateToToday();
    this.refreshAll();
  }

  onInitialTabChange(): void {
    this.activeTab = this.initialTab === 1 ? 1 : 0;
  }

  onRefreshTickChange(): void {
    this.activeTab = this.initialTab === 1 ? 1 : 0;
    this.refreshAll();
  }

  private initOnceDateToToday(): void {
    const now: Date = new Date();
    this.minOnceDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    this.maxOnceDate = new Date(now.getFullYear() + 2, 11, 31);
    this.onceYear = now.getFullYear();
    this.onceMonth = now.getMonth() + 1;
    this.onceDay = now.getDate();
    this.onceDate = new Date(this.onceYear, this.onceMonth - 1, this.onceDay);
    this.onceQuickMode = 'today';
    this.showOnceDatePicker = false;
  }

  private setOnceDateOffset(daysFromToday: number): void {
    triggerLightTap();
    const now: Date = new Date();
    const target: Date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysFromToday);
    this.onceYear = target.getFullYear();
    this.onceMonth = target.getMonth() + 1;
    this.onceDay = target.getDate();
    this.onceDate = target;
    this.onceQuickMode = daysFromToday === 0 ? 'today' : 'tomorrow';
    this.showOnceDatePicker = false;
  }

  private openCustomDatePicker(): void {
    triggerLightTap();
    this.onceQuickMode = 'custom';
    this.showOnceDatePicker = !this.showOnceDatePicker;
  }

  private handleOnceDateChange(val: Date): void {
    this.onceYear = val.getFullYear();
    this.onceMonth = val.getMonth() + 1;
    this.onceDay = val.getDate();
    this.onceDate = new Date(this.onceYear, this.onceMonth - 1, this.onceDay);
    const now: Date = new Date();
    const tomorrow: Date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (
      this.onceYear === now.getFullYear() &&
      this.onceMonth === now.getMonth() + 1 &&
      this.onceDay === now.getDate()
    ) {
      this.onceQuickMode = 'today';
    } else if (
      this.onceYear === tomorrow.getFullYear() &&
      this.onceMonth === tomorrow.getMonth() + 1 &&
      this.onceDay === tomorrow.getDate()
    ) {
      this.onceQuickMode = 'tomorrow';
    } else {
      this.onceQuickMode = 'custom';
    }
    triggerLightTap();
  }

  private openCreateReminderSheet(): void {
    triggerLightTap();
    this.initOnceDateToToday();
    this.reminderTime = new Date(2026, 0, 1, this.reminderHour, this.reminderMinute, 0);
    this.sheetVisible = true;
  }

  private closeSheet(): void {
    this.sheetVisible = false;
  }

  private getSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.sheetVisible = false;
      }
    };
    return opts;
  }

  private showToastSafe(message: string): void {
    try {
      const opts: promptAction.ShowToastOptions = {
        message: message,
        duration: 2000
      };
      promptAction.showToast(opts);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Ignore toast errors
      }
    }
  }

  private refreshAll(): void {
    this.loadPendingDecisions();
    this.loadCronJobs();
  }

  private async handleManualRefresh(): Promise<void> {
    if (this.isRefreshing) {
      return;
    }
    triggerLightTap();
    this.isRefreshing = true;
    try {
      await this.loadPendingDecisions();
      await this.loadCronJobs();
      this.showToastSafe('已刷新');
    } finally {
      this.isRefreshing = false;
    }
  }

  private async handlePullRefresh(): Promise<void> {
    this.isRefreshing = true;
    try {
      if (this.activeTab === 0) {
        await this.loadPendingDecisions();
      } else {
        await this.loadCronJobs();
      }
    } finally {
      this.isRefreshing = false;
    }
  }

  private async loadPendingDecisions(): Promise<void> {
    this.loadingPending = true;
    this.pendingError = '';
    try {
      const res: ApiResult<PendingDecision[]> = await this.api.listPendingDecisions();
      if (res.ok && res.data !== null) {
        const list: PendingDecision[] = res.data.slice();
        this.pendingDecisions = list;
        this.onPendingCountChange(list.length);
      } else {
        this.pendingError = humanizeError(res.statusCode, res.errorCode, res.errorMessage);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.pendingError = humanizeError(0, '', raw);
    } finally {
      this.loadingPending = false;
    }
  }

  private async handleResolveDecision(item: PendingDecision, approve: boolean): Promise<void> {
    if (this.busyDecisionId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.busyDecisionId = item.id;
    try {
      const res: ApiResult<boolean> = await this.api.resolvePendingDecision(item.id, approve, '');
      if (res.ok) {
        const nextList: PendingDecision[] = [];
        for (let i: number = 0; i < this.pendingDecisions.length; i++) {
          if (this.pendingDecisions[i].id !== item.id) {
            nextList.push(this.pendingDecisions[i]);
          }
        }
        this.pendingDecisions = nextList;
        this.onPendingCountChange(nextList.length);
        this.showToastSafe(approve ? '已同意' : '已拒绝');
      } else {
        this.showToastSafe(humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.showToastSafe(humanizeError(0, '', raw));
    } finally {
      this.busyDecisionId = '';
    }
  }

  private async loadCronJobs(): Promise<void> {
    this.loadingCron = true;
    this.cronError = '';
    try {
      const res: ApiResult<CronJob[]> = await this.api.listCronJobs();
      if (res.ok && res.data !== null) {
        this.cronJobs = res.data.slice();
      } else {
        this.cronError = humanizeError(res.statusCode, res.errorCode, res.errorMessage);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.cronError = humanizeError(0, '', raw);
    } finally {
      this.loadingCron = false;
    }
  }

  private isWeekdaySelected(day: number): boolean {
    const bit: number = 1 << day;
    return (this.weeklyDaysMask & bit) !== 0;
  }

  private toggleWeekday(day: number): void {
    triggerLightTap();
    const bit: number = 1 << day;
    const nextMask: number = this.weeklyDaysMask ^ bit;
    if (nextMask === 0) {
      this.showToastSafe('请至少选择一天');
      return;
    }
    this.weeklyDaysMask = nextMask;
  }

  private handleTimePickerChange(val: TimePickerResult): void {
    this.reminderHour = val.hour;
    this.reminderMinute = val.minute;
    triggerLightTap();
  }

  private padTwo(n: number): string {
    return n < 10 ? '0' + n.toString() : n.toString();
  }

  private formatSelectedClock(): string {
    return this.padTwo(this.reminderHour) + ':' + this.padTwo(this.reminderMinute);
  }

  private formatSelectedOnceDateLabel(): string {
    return this.onceMonth.toString() + '月' + this.onceDay.toString() + '日';
  }

  private buildSelectedWeekdayLabels(): string {
    const labels: string[] = [];
    for (let i: number = 0; i < this.weekdayOptions.length; i++) {
      const opt: WeekdayOption = this.weekdayOptions[i];
      if (this.isWeekdaySelected(opt.day)) {
        labels.push(opt.label);
      }
    }
    if (labels.length === 0) {
      return '一';
    }
    return labels.join('、');
  }

  private buildSelectedWeekdayCronPart(): string {
    const nums: string[] = [];
    for (let i: number = 0; i < this.weekdayOptions.length; i++) {
      const opt: WeekdayOption = this.weekdayOptions[i];
      if (this.isWeekdaySelected(opt.day)) {
        nums.push(opt.day.toString());
      }
    }
    if (nums.length === 0) {
      return '1';
    }
    return nums.join(',');
  }

  private buildSynthesizedCron(): string {
    const minStr: string = this.reminderMinute.toString();
    const hourStr: string = this.reminderHour.toString();
    if (this.reminderFreq === 'once') {
      return minStr + ' ' + hourStr + ' ' + this.onceDay.toString() + ' ' + this.onceMonth.toString() + ' *';
    }
    if (this.reminderFreq === 'weekdays') {
      return minStr + ' ' + hourStr + ' * * 1-5';
    }
    if (this.reminderFreq === 'weekly') {
      return minStr + ' ' + hourStr + ' * * ' + this.buildSelectedWeekdayCronPart();
    }
    return minStr + ' ' + hourStr + ' * * *';
  }

  private buildSchedulePreviewText(): string {
    const clock: string = this.formatSelectedClock();
    if (this.reminderFreq === 'once') {
      if (this.onceQuickMode === 'today') {
        return '今天 ' + clock + ' 提醒（仅一次）';
      }
      if (this.onceQuickMode === 'tomorrow') {
        return '明天 ' + clock + ' 提醒（仅一次）';
      }
      return this.formatSelectedOnceDateLabel() + ' ' + clock + ' 提醒（仅一次）';
    }
    if (this.reminderFreq === 'daily') {
      return '每天 ' + clock + ' 提醒';
    }
    if (this.reminderFreq === 'weekdays') {
      return '工作日 ' + clock + ' 提醒';
    }
    return '每周' + this.buildSelectedWeekdayLabels() + ' ' + clock + ' 提醒';
  }

  private deriveReminderLabel(content: string): string {
    const trimmed: string = content.trim();
    if (trimmed.length === 0) {
      return '日程提醒';
    }
    let firstLine: string = trimmed;
    const nlIdx: number = trimmed.indexOf('\n');
    if (nlIdx >= 0) {
      firstLine = trimmed.substring(0, nlIdx).trim();
    }
    if (firstLine.length === 0) {
      return '日程提醒';
    }
    if (firstLine.length <= 24) {
      return firstLine;
    }
    return firstLine.substring(0, 24) + '…';
  }

  private async handleCreateReminder(): Promise<void> {
    const content: string = this.reminderContent.trim();
    if (content.length === 0) {
      this.showToastSafe('请输入提醒内容');
      return;
    }
    if (this.creatingReminder) {
      return;
    }
    triggerConfirmTap();
    this.creatingReminder = true;
    const schedule: string = this.buildSynthesizedCron();
    const isOneshot: boolean = this.reminderFreq === 'once';
    const derivedLabel: string = this.deriveReminderLabel(content);
    try {
      const res: ApiResult<CronJob> = await this.api.createCronJob(
        derivedLabel,
        schedule,
        content,
        isOneshot
      );
      if (res.ok) {
        this.reminderContent = '';
        this.reminderFreq = 'weekdays';
        this.showOnceDatePicker = false;
        this.closeSheet();
        this.activeTab = 1;
        this.showToastSafe('已保存提醒');
        await this.loadCronJobs();
      } else {
        this.showToastSafe(humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.showToastSafe(humanizeError(0, '', raw));
    } finally {
      this.creatingReminder = false;
    }
  }

  private async handleToggleCron(job: CronJob, enabled: boolean): Promise<void> {
    if (enabled === job.enabled || this.busyCronId.length > 0) {
      return;
    }
    triggerLightTap();
    this.busyCronId = job.id;
    try {
      const res: ApiResult<CronJob> = await this.api.toggleCronJob(job.id, enabled);
      if (res.ok) {
        const nextJobs: CronJob[] = [];
        for (let i: number = 0; i < this.cronJobs.length; i++) {
          const cur: CronJob = this.cronJobs[i];
          if (cur.id === job.id) {
            if (res.data !== null) {
              nextJobs.push(res.data);
            } else {
              nextJobs.push(this.cloneCronWithEnabled(cur, enabled));
            }
          } else {
            nextJobs.push(cur);
          }
        }
        this.cronJobs = nextJobs;
        this.showToastSafe(enabled ? '已开启提醒' : '已暂停提醒');
      } else {
        this.showToastSafe(humanizeError(res.statusCode, res.errorCode, res.errorMessage));
        await this.loadCronJobs();
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.showToastSafe(humanizeError(0, '', raw));
    } finally {
      this.busyCronId = '';
    }
  }

  private cloneCronWithEnabled(src: CronJob, enabled: boolean): CronJob {
    const copy: CronJob = new CronJob();
    copy.id = src.id;
    copy.label = src.label;
    copy.schedule = src.schedule;
    copy.prompt = src.prompt;
    copy.agent = src.agent;
    copy.deliver = src.deliver;
    copy.model = src.model;
    copy.effort = src.effort;
    copy.enabled = enabled;
    copy.oneshot = src.oneshot;
    copy.nextRunAt = src.nextRunAt;
    copy.lastRunAt = src.lastRunAt;
    copy.lastStatus = src.lastStatus;
    return copy;
  }

  private async handleDeleteCron(job: CronJob): Promise<void> {
    if (this.busyCronId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.busyCronId = job.id;
    this.confirmDeleteCronId = '';
    try {
      const res: ApiResult<boolean> = await this.api.deleteCronJob(job.id);
      if (res.ok) {
        const nextJobs: CronJob[] = [];
        for (let i: number = 0; i < this.cronJobs.length; i++) {
          if (this.cronJobs[i].id !== job.id) {
            nextJobs.push(this.cronJobs[i]);
          }
        }
        this.cronJobs = nextJobs;
        this.showToastSafe('已删除提醒');
      } else {
        this.showToastSafe(humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.showToastSafe(humanizeError(0, '', raw));
    } finally {
      this.busyCronId = '';
    }
  }

  private async handleRunCronNow(job: CronJob): Promise<void> {
    if (this.runningCronId.length > 0 || this.busyCronId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.runningCronId = job.id;
    try {
      const res: ApiResult<boolean> = await this.api.runCronJobNow(job.id);
      if (res.ok) {
        this.showToastSafe('已触发试运行，稍后可在对话查看结果');
        this.loadCronJobs();
      } else {
        this.showToastSafe(humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.showToastSafe(humanizeError(0, '', raw));
    } finally {
      this.runningCronId = '';
    }
  }

  private isLastRunOk(job: CronJob): boolean {
    const s: string = job.lastStatus.trim().toLowerCase();
    return s === 'ok' || s === 'success' || s === 'succeeded' || s === 'completed' || s === 'done';
  }

  private isLastRunError(job: CronJob): boolean {
    const s: string = job.lastStatus.trim().toLowerCase();
    return s === 'error' || s === 'failed' || s === 'fail' || s === 'timeout';
  }

  private getLastRunStatusLabel(job: CronJob): string {
    if (this.isLastRunOk(job)) {
      return '上次成功';
    }
    if (this.isLastRunError(job)) {
      return '上次失败';
    }
    const raw: string = job.lastStatus.trim().toLowerCase();
    if (raw === 'running') {
      return '执行中';
    }
    if (job.lastRunAt > 0) {
      return '已执行';
    }
    return '尚未执行';
  }

  private getLastRunDotColor(job: CronJob): string {
    if (this.isLastRunOk(job)) {
      return this.colors.success;
    }
    if (this.isLastRunError(job)) {
      return this.colors.danger;
    }
    return this.colors.faint;
  }

  private formatReminderFooterMeta(job: CronJob): string {
    const parts: string[] = [];
    if (job.nextRunAt > 0 && job.enabled) {
      const nextStr: string = this.formatNextRunChinese(job.nextRunAt);
      if (nextStr.length > 0) {
        parts.push('下次 ' + nextStr);
      }
    }
    if (job.lastRunAt > 0) {
      const rel: string = formatChineseRelativeTime(job.lastRunAt);
      if (rel.length > 0) {
        parts.push('上次 ' + rel);
      }
    }
    return parts.join(' · ');
  }

  private getReminderTitle(job: CronJob): string {
    const lbl: string = job.label.trim();
    if (lbl.length > 0) {
      return lbl;
    }
    return this.deriveReminderLabel(job.prompt);
  }

  private formatNextRunChinese(ts: number): string {
    if (ts <= 0) {
      return '';
    }
    const ms: number = ts < 10000000000 ? ts * 1000 : ts;
    const d: Date = new Date(ms);
    const now: Date = new Date();
    const hh: string = this.padTwo(d.getHours());
    const mm: string = this.padTwo(d.getMinutes());
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return '今天 ' + hh + ':' + mm;
    }
    const tomorrow: Date = new Date(now.getTime() + 86400000);
    if (
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate()
    ) {
      return '明天 ' + hh + ':' + mm;
    }
    const month: number = d.getMonth() + 1;
    const day: number = d.getDate();
    return month.toString() + '月' + day.toString() + '日 ' + hh + ':' + mm;
  }

  private formatReminderTimeDisplay(job: CronJob): string {
    const human: string = formatScheduleHuman(job.schedule);
    if (job.oneshot && human.startsWith('每天 ') && job.nextRunAt > 0) {
      return this.formatNextRunChinese(job.nextRunAt);
    }
    if (human.startsWith('每个工作日 ')) {
      return '工作日 ' + human.substring(6);
    }
    return human;
  }

  private getReminderDisplayBody(job: CronJob): string {
    const promptText: string = job.prompt.trim();
    if (promptText.length > 0) {
      return promptText;
    }
    const labelText: string = job.label.trim();
    return labelText.length > 0 ? labelText : '日程提醒';
  }

  private getDecisionDescription(item: PendingDecision): string {
    const summary: string = item.summary.trim();
    if (summary.length > 0) {
      return summary;
    }
    const detail: string = item.detail.trim();
    if (detail.length > 0 && !detail.startsWith('{') && !detail.startsWith('[')) {
      return detail;
    }
    return '该操作需要你的确认后才会继续执行。';
  }

  @Builder
  private buildNavBar() {
    Column() {
      Row({ space: 6 }) {
        Row() {
          Image($r('app.media.ic_nav_back'))
            .width(20)
            .height(20)
            .fillColor(this.colors.fg)
        }
        .width(38)
        .height(38)
        .borderRadius(10)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          triggerLightTap();
          this.onBack();
        })

        Text('待确认与提醒')
          .fontSize(15.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        // Manual refresh icon button (bypasses auto throttle)
        Row() {
          if (this.isRefreshing) {
            LoadingProgress()
              .width(16)
              .height(16)
              .color(this.colors.accent)
          } else {
            Image($r('app.media.ic_nav_refresh'))
              .width(17)
              .height(17)
              .fillColor(this.colors.muted)
          }
        }
        .width(34)
        .height(34)
        .borderRadius(9)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.surface)
        .border({ width: 1, color: this.colors.border })
        .onClick(() => {
          this.handleManualRefresh();
        })

        // Clear primary "+ 新建提醒" button
        Row({ space: 4 }) {
          Image($r('app.media.ic_nav_plus'))
            .width(13)
            .height(13)
            .fillColor(this.colors.primaryFg)
          Text('新建提醒')
            .fontSize(12.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
            .maxLines(1)
        }
        .height(34)
        .padding({ left: 11, right: 12 })
        .borderRadius(9)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.primary)
        .onClick(() => {
          this.openCreateReminderSheet();
        })
      }
      .width('100%')
      .height(52)
      .padding({ left: 10, right: 12 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.topInsetVp })
    .backgroundColor(this.colors.bg)
    .border({
      width: { bottom: 0.5 },
      color: { bottom: this.colors.border }
    })
  }

  @Builder
  private buildSegmentItem(index: number, label: string, badgeCount: number) {
    Row({ space: 5 }) {
      Text(label)
        .fontSize(13.5)
        .fontWeight(this.activeTab === index ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.activeTab === index ? this.colors.fg : this.colors.muted)
        .maxLines(1)
      if (badgeCount > 0) {
        Text(badgeCount > 99 ? '99+' : badgeCount.toString())
          .fontSize(10.5)
          .fontWeight(FontWeight.Medium)
          .fontColor('#FFFFFF')
          .backgroundColor(this.colors.warning)
          .borderRadius(999)
          .padding({ left: 6, right: 6, top: 1, bottom: 1 })
      }
    }
    .layoutWeight(1)
    .height(36)
    .justifyContent(FlexAlign.Center)
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.activeTab === index ? this.colors.surface : Color.Transparent)
    .borderRadius(8)
    .border({
      width: this.activeTab === index ? 1 : 0,
      color: this.activeTab === index ? this.colors.border : Color.Transparent
    })
    .onClick(() => {
      if (this.activeTab !== index) {
        triggerLightTap();
        this.activeTab = index;
      }
    })
  }

  @Builder
  private buildSegmentBar() {
    Column() {
      Row({ space: 3 }) {
        this.buildSegmentItem(0, '待确认', this.pendingDecisions.length)
        this.buildSegmentItem(1, '日程提醒', 0)
      }
      .width('100%')
      .constraintSize({ maxWidth: 768 })
      .padding(3)
      .backgroundColor(this.colors.segBg)
      .borderRadius(10)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ left: 16, right: 16, top: 12, bottom: 10 })
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildPendingDecisionCard(item: PendingDecision) {
    Column({ space: 10 }) {
      Row({ space: 8 }) {
        Text(humanizeDecisionSource(item.source))
          .fontSize(11.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.warning)
          .backgroundColor(this.colors.warningSoft)
          .borderRadius(6)
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })

        Blank()

        if (item.createdAt > 0) {
          Text(formatChineseRelativeTime(item.createdAt))
            .fontSize(12)
            .fontColor(this.colors.faint)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(item.title.length > 0 ? item.title : '需要你的确认')
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      Text(this.getDecisionDescription(item))
        .fontSize(13.5)
        .lineHeight(21)
        .fontColor(this.colors.muted)
        .width('100%')

      Row({ space: 10 }) {
        Row() {
          Text(this.busyDecisionId === item.id ? '处理中…' : '拒绝')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(42)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .opacity(this.busyDecisionId === item.id ? 0.55 : 1)
        .onClick(() => {
          this.handleResolveDecision(item, false);
        })

        Row() {
          Text(this.busyDecisionId === item.id ? '处理中…' : '同意')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .layoutWeight(1)
        .height(42)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(10)
        .opacity(this.busyDecisionId === item.id ? 0.55 : 1)
        .onClick(() => {
          this.handleResolveDecision(item, true);
        })
      }
      .width('100%')
      .margin({ top: 2 })
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildPendingTab() {
    Column({ space: 12 }) {
      if (this.pendingError.length > 0) {
        Column({ space: 10 }) {
          Text('暂时无法获取待确认事项')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text(this.pendingError)
            .fontSize(13)
            .fontColor(this.colors.muted)
          Row() {
            Text('重试')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
          }
          .height(36)
          .padding({ left: 14, right: 14 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.accentSoft)
          .borderRadius(9)
          .onClick(() => {
            triggerLightTap();
            this.loadPendingDecisions();
          })
        }
        .width('100%')
        .padding(16)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.surface)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
      }

      if (this.loadingPending && this.pendingDecisions.length === 0 && this.pendingError.length === 0) {
        Column({ space: 10 }) {
          LoadingProgress()
            .width(24)
            .height(24)
            .color(this.colors.accent)
          Text('正在加载…')
            .fontSize(13)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .padding({ top: 56, bottom: 56 })
        .alignItems(HorizontalAlign.Center)
      }

      if (this.pendingDecisions.length === 0 && !this.loadingPending && this.pendingError.length === 0) {
        Column({ space: 10 }) {
          Row() {
            Image($r('app.media.ic_nav_bell'))
              .width(22)
              .height(22)
              .fillColor(this.colors.faint)
          }
          .width(48)
          .height(48)
          .borderRadius(24)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.sidebar)

          Text('暂无待确认事项')
            .fontSize(15.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .margin({ top: 2 })

          Text('需要你确认的操作会出现在这里')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)
        }
        .width('100%')
        .padding({ left: 24, right: 24, top: 48, bottom: 48 })
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
      }

      ForEach(this.pendingDecisions, (item: PendingDecision) => {
        this.buildPendingDecisionCard(item)
      }, (item: PendingDecision) => item.id + '_' + item.status)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 4, bottom: this.bottomInsetVp + 28 })
  }

  @Builder
  private buildReminderCard(job: CronJob) {
    Column({ space: 10 }) {
      Row({ space: 10 }) {
        Stack({ alignContent: Alignment.Center }) {
          Image($r('app.media.ic_nav_bell'))
            .width(16)
            .height(16)
            .fillColor(job.enabled ? this.colors.accent : this.colors.faint)
        }
        .width(34)
        .height(34)
        .borderRadius(10)
        .backgroundColor(job.enabled ? this.colors.accentSoft : this.colors.hover)

        Column({ space: 5 }) {
          Row({ space: 6 }) {
            Text(this.getReminderTitle(job))
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(job.enabled ? this.colors.fg : this.colors.faint)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)

            Row({ space: 4 }) {
              Circle()
                .width(5.5)
                .height(5.5)
                .fill(job.enabled ? this.colors.success : this.colors.faint)
              Text(job.enabled ? '运行中' : '已暂停')
                .fontSize(10.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.muted)
            }
            .padding({ left: 7, right: 7, top: 2, bottom: 2 })
            .borderRadius(999)
            .backgroundColor(this.colors.hover)
            .alignItems(VerticalAlign.Center)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)

          Row({ space: 6 }) {
            Text(this.formatReminderTimeDisplay(job))
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(job.enabled ? this.colors.accent : this.colors.faint)
              .backgroundColor(job.enabled ? this.colors.accentSoft : this.colors.hover)
              .borderRadius(6)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })

            if (job.oneshot) {
              Text('一次性')
                .fontSize(11)
                .fontColor(this.colors.muted)
                .backgroundColor(this.colors.hover)
                .borderRadius(6)
                .padding({ left: 7, right: 7, top: 2, bottom: 2 })
            }
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Toggle({ type: ToggleType.Switch, isOn: job.enabled })
          .selectedColor(this.colors.accent)
          .onChange((isOn: boolean) => {
            this.handleToggleCron(job, isOn);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      if (this.getReminderDisplayBody(job) !== this.getReminderTitle(job)) {
        Text(this.getReminderDisplayBody(job))
          .fontSize(13)
          .lineHeight(20)
          .fontColor(job.enabled ? this.colors.muted : this.colors.faint)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }

      // Footer metadata: last run status + lightweight 试运行 + delete
      Row({ space: 8 }) {
        Row({ space: 6 }) {
          Row({ space: 4 }) {
            Circle()
              .width(5.5)
              .height(5.5)
              .fill(this.getLastRunDotColor(job))
            Text(this.getLastRunStatusLabel(job))
              .fontSize(11)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
          }
          .padding({ left: 7, right: 7, top: 2, bottom: 2 })
          .borderRadius(6)
          .backgroundColor(this.colors.hover)
          .alignItems(VerticalAlign.Center)

          if (this.formatReminderFooterMeta(job).length > 0) {
            Text(this.formatReminderFooterMeta(job))
              .fontSize(11)
              .fontColor(this.colors.faint)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
          }
        }
        .layoutWeight(1)
        .alignItems(VerticalAlign.Center)

        if (this.confirmDeleteCronId === job.id) {
          Text('取消')
            .fontSize(12)
            .fontColor(this.colors.muted)
            .padding({ left: 8, right: 8, top: 5, bottom: 5 })
            .onClick(() => {
              triggerLightTap();
              this.confirmDeleteCronId = '';
            })

          Row() {
            Text('确认删除')
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FFFFFF')
          }
          .height(28)
          .padding({ left: 10, right: 10 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.danger)
          .borderRadius(8)
          .onClick(() => {
            this.handleDeleteCron(job);
          })
        } else {
          // Lightweight 试运行 button
          Row({ space: 4 }) {
            if (this.runningCronId === job.id) {
              LoadingProgress()
                .width(12)
                .height(12)
                .color(this.colors.accent)
            }
            Text(this.runningCronId === job.id ? '触发中' : '试运行')
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
          }
          .height(28)
          .padding({ left: 9, right: 9 })
          .borderRadius(8)
          .backgroundColor(this.colors.surface)
          .border({ width: 1, color: this.colors.borderStrong })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.handleRunCronNow(job);
          })

          Text('删除')
            .fontSize(11.5)
            .fontColor(this.colors.faint)
            .padding({ left: 6, right: 2, top: 5, bottom: 5 })
            .onClick(() => {
              triggerLightTap();
              this.confirmDeleteCronId = job.id;
            })
        }
      }
      .width('100%')
      .padding({ top: 9 })
      .border({ width: { top: 0.5 }, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
    .shadow({
      radius: this.colors.dark ? 0 : 8,
      color: this.colors.shadowSoft,
      offsetX: 0,
      offsetY: this.colors.dark ? 0 : 1
    })
  }

  @Builder
  private buildRemindersTab() {
    Column({ space: 12 }) {
      if (this.cronError.length > 0) {
        Column({ space: 10 }) {
          Text('暂时无法获取日程提醒')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text(this.cronError)
            .fontSize(13)
            .fontColor(this.colors.muted)
          Row() {
            Text('重试')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
          }
          .height(36)
          .padding({ left: 14, right: 14 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.accentSoft)
          .borderRadius(9)
          .onClick(() => {
            triggerLightTap();
            this.loadCronJobs();
          })
        }
        .width('100%')
        .padding(16)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.surface)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
      }

      if (this.loadingCron && this.cronJobs.length === 0 && this.cronError.length === 0) {
        Column({ space: 10 }) {
          LoadingProgress()
            .width(24)
            .height(24)
            .color(this.colors.accent)
          Text('正在加载…')
            .fontSize(13)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .padding({ top: 56, bottom: 56 })
        .alignItems(HorizontalAlign.Center)
      }

      if (this.cronJobs.length === 0 && !this.loadingCron && this.cronError.length === 0) {
        Column({ space: 10 }) {
          Row() {
            Image($r('app.media.ic_nav_bell'))
              .width(22)
              .height(22)
              .fillColor(this.colors.faint)
          }
          .width(48)
          .height(48)
          .borderRadius(24)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.sidebar)

          Text('暂无日程提醒')
            .fontSize(15.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .margin({ top: 2 })

          Text('设定时间，让从简按时提醒你处理重要事项')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)

          Row({ space: 6 }) {
            Image($r('app.media.ic_nav_plus'))
              .width(15)
              .height(15)
              .fillColor(this.colors.primaryFg)
            Text('新建提醒')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
          }
          .height(40)
          .padding({ left: 18, right: 18 })
          .margin({ top: 6 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.primary)
          .borderRadius(10)
          .onClick(() => {
            this.openCreateReminderSheet();
          })
        }
        .width('100%')
        .padding({ left: 24, right: 24, top: 44, bottom: 44 })
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
      }

      ForEach(this.cronJobs, (job: CronJob) => {
        this.buildReminderCard(job)
      }, (job: CronJob) => job.id + '_' + (job.enabled ? '1' : '0') + '_' + job.schedule)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 4, bottom: this.bottomInsetVp + 28 })
  }

  @Builder
  private buildCreateReminderSheet() {
    Scroll() {
      Column({ space: 16 }) {
        Row() {
          Text('新建提醒')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Blank()
          Text('取消')
            .fontSize(14)
            .fontColor(this.colors.faint)
            .padding({ left: 8, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.closeSheet();
            })
        }
        .width('100%')

        // 1. 提醒内容
        Column({ space: 8 }) {
          Text('提醒内容')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .width('100%')

          TextArea({ text: this.reminderContent, placeholder: '例如：帮我整理今日工作重点' })
            .height(92)
            .fontSize(14.5)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(this.colors.bg)
            .borderRadius(12)
            .border({ width: 1, color: this.colors.borderStrong })
            .padding(12)
            .onChange((val: string) => {
              this.reminderContent = val;
            })
        }
        .width('100%')

        // 2. 重复频率
        Column({ space: 8 }) {
          Text('重复频率')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .width('100%')

          Row({ space: 8 }) {
            ForEach(this.frequencyOptions, (opt: FreqOption) => {
              Row() {
                Text(opt.label)
                  .fontSize(13)
                  .fontWeight(this.reminderFreq === opt.value ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.reminderFreq === opt.value ? this.colors.accent : this.colors.muted)
                  .maxLines(1)
              }
              .layoutWeight(1)
              .height(38)
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .backgroundColor(this.reminderFreq === opt.value ? this.colors.accentSoft : this.colors.bg)
              .borderRadius(10)
              .border({
                width: 1,
                color: this.reminderFreq === opt.value ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                triggerLightTap();
                this.reminderFreq = opt.value;
              })
            }, (opt: FreqOption) => 'freq_' + opt.value)
          }
          .width('100%')
        }
        .width('100%')

        // 仅一次 -> 日期选择（今天 / 明天 / 自选日期 + DatePicker）
        if (this.reminderFreq === 'once') {
          Column({ space: 10 }) {
            Row() {
              Text('提醒日期')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.muted)
              Blank()
              Text(this.formatSelectedOnceDateLabel())
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
            }
            .width('100%')

            Row({ space: 8 }) {
              Row() {
                Text('今天')
                  .fontSize(13)
                  .fontWeight(this.onceQuickMode === 'today' ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.onceQuickMode === 'today' ? this.colors.accent : this.colors.muted)
              }
              .layoutWeight(1)
              .height(36)
              .justifyContent(FlexAlign.Center)
              .backgroundColor(this.onceQuickMode === 'today' ? this.colors.accentSoft : this.colors.bg)
              .borderRadius(9)
              .border({
                width: 1,
                color: this.onceQuickMode === 'today' ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                this.setOnceDateOffset(0);
              })

              Row() {
                Text('明天')
                  .fontSize(13)
                  .fontWeight(this.onceQuickMode === 'tomorrow' ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.onceQuickMode === 'tomorrow' ? this.colors.accent : this.colors.muted)
              }
              .layoutWeight(1)
              .height(36)
              .justifyContent(FlexAlign.Center)
              .backgroundColor(this.onceQuickMode === 'tomorrow' ? this.colors.accentSoft : this.colors.bg)
              .borderRadius(9)
              .border({
                width: 1,
                color: this.onceQuickMode === 'tomorrow' ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                this.setOnceDateOffset(1);
              })

              Row({ space: 4 }) {
                Text('自选日期')
                  .fontSize(13)
                  .fontWeight(this.onceQuickMode === 'custom' || this.showOnceDatePicker ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.onceQuickMode === 'custom' || this.showOnceDatePicker ? this.colors.accent : this.colors.muted)
                Image($r('app.media.ic_nav_chevron_down'))
                  .width(14)
                  .height(14)
                  .fillColor(this.onceQuickMode === 'custom' || this.showOnceDatePicker ? this.colors.accent : this.colors.faint)
              }
              .layoutWeight(1.2)
              .height(36)
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .backgroundColor(this.onceQuickMode === 'custom' || this.showOnceDatePicker ? this.colors.accentSoft : this.colors.bg)
              .borderRadius(9)
              .border({
                width: 1,
                color: this.onceQuickMode === 'custom' || this.showOnceDatePicker ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                this.openCustomDatePicker();
              })
            }
            .width('100%')

            if (this.showOnceDatePicker) {
              DatePicker({
                start: this.minOnceDate,
                end: this.maxOnceDate,
                selected: this.onceDate
              })
                .lunar(false)
                .width('100%')
                .height(132)
                .backgroundColor(this.colors.bg)
                .borderRadius(12)
                .border({ width: 1, color: this.colors.border })
                .onDateChange((val: Date) => {
                  this.handleOnceDateChange(val);
                })
            }
          }
          .width('100%')
        }

        // 每周 -> 星期复选
        if (this.reminderFreq === 'weekly') {
          Column({ space: 8 }) {
            Text('选择星期')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
              .width('100%')

            Row({ space: 6 }) {
              ForEach(this.weekdayOptions, (opt: WeekdayOption) => {
                Row() {
                  Text(opt.label)
                    .fontSize(13)
                    .fontWeight(this.isWeekdaySelected(opt.day) ? FontWeight.Medium : FontWeight.Regular)
                    .fontColor(this.isWeekdaySelected(opt.day) ? this.colors.accentFg : this.colors.muted)
                }
                .layoutWeight(1)
                .height(36)
                .justifyContent(FlexAlign.Center)
                .alignItems(VerticalAlign.Center)
                .backgroundColor(this.isWeekdaySelected(opt.day) ? this.colors.accent : this.colors.bg)
                .borderRadius(999)
                .border({
                  width: 1,
                  color: this.isWeekdaySelected(opt.day) ? this.colors.accent : this.colors.border
                })
                .onClick(() => {
                  this.toggleWeekday(opt.day);
                })
              }, (opt: WeekdayOption) => 'wk_' + opt.day.toString())
            }
            .width('100%')
          }
          .width('100%')
        }

        // 3. 提醒时间
        Column({ space: 8 }) {
          Row() {
            Text('提醒时间')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
            Blank()
            Text(this.formatSelectedClock())
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
          }
          .width('100%')

          TimePicker({ selected: this.reminderTime })
            .useMilitaryTime(true)
            .width('100%')
            .height(132)
            .backgroundColor(this.colors.bg)
            .borderRadius(12)
            .border({ width: 1, color: this.colors.border })
            .onChange((val: TimePickerResult) => {
              this.handleTimePickerChange(val);
            })
        }
        .width('100%')

        // 实时中文预览
        Row({ space: 8 }) {
          Image($r('app.media.ic_nav_bell'))
            .width(16)
            .height(16)
            .fillColor(this.colors.accent)
          Text(this.buildSchedulePreviewText())
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .layoutWeight(1)
            .maxLines(2)
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(10)

        Row() {
          Text(this.creatingReminder ? '保存中…' : '保存提醒')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .width('100%')
        .height(46)
        .margin({ top: 2 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(12)
        .opacity(this.creatingReminder ? 0.6 : 1)
        .onClick(() => {
          this.handleCreateReminder();
        })
      }
      .width('100%')
      .padding({ left: 20, right: 20, top: 8, bottom: this.bottomInsetVp + 28 })
    }
    .width('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  build() {
    Column() {
      this.buildNavBar()
      this.buildSegmentBar()

      Refresh({ refreshing: this.isRefreshing }) {
        Scroll() {
          Column() {
            Column() {
              if (this.activeTab === 0) {
                this.buildPendingTab()
              } else {
                this.buildRemindersTab()
              }
            }
            .width('100%')
            .constraintSize({ maxWidth: 768 })
          }
          .width('100%')
          .alignItems(HorizontalAlign.Center)
        }
        .width('100%')
        .height('100%')
        .scrollable(ScrollDirection.Vertical)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
        .align(Alignment.Top)
      }
      .layoutWeight(1)
      .width('100%')
      .onRefreshing(() => {
        this.handlePullRefresh();
      })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .bindSheet(this.sheetVisible, this.buildCreateReminderSheet(), this.getSheetOptions())
  }
}
