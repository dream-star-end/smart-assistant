import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  BoardProject,
  BoardTicket,
  CronJob,
  PendingDecision
} from '../model/Models';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { ClarvyStore } from '../storage/ClarvyStore';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import {
  formatChineseRelativeTime,
  formatScheduleHuman,
  humanizeCronStatus,
  humanizeDecisionSource,
  humanizeError,
  humanizeTaskStatus,
  humanizeTaskType
} from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class FilterOption {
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
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop @Watch('onRefreshTickChange') refreshTick: number = 0;
  onPendingCountChange: (count: number) => void = () => {};
  onOpenInWorkbench: (path: string) => void = () => {};

  @State activeTab: number = 0;
  @State loadingPending: boolean = false;
  @State loadingBoard: boolean = false;
  @State loadingCron: boolean = false;
  @State bannerMessage: string = '';
  @State bannerKind: string = 'info';

  // Single native bindSheet dispatcher: '' | 'ticket' | 'reminder'
  @State activeSheet: string = '';
  @State sheetVisible: boolean = false;

  // Pending decisions state
  @State pendingDecisions: PendingDecision[] = [];
  @State pendingError: string = '';
  @State busyDecisionId: string = '';

  // Task board state
  @State boardProjects: BoardProject[] = [];
  @State boardTickets: BoardTicket[] = [];
  @State boardError: string = '';
  @State selectedProjectId: string = '';
  @State selectedStatus: string = '';
  @State busyTicketId: string = '';
  @State createTicketProjectId: string = '';
  @State createTicketType: string = 'task';
  @State createTicketPriority: string = 'medium';
  @State createTicketTitle: string = '';
  @State createTicketBody: string = '';
  @State creatingTicket: boolean = false;

  // Reminders state (natural schedule builder)
  @State cronJobs: CronJob[] = [];
  @State cronError: string = '';
  @State busyCronId: string = '';
  @State confirmDeleteCronId: string = '';
  @State createCronLabel: string = '';
  @State createCronPrompt: string = '';
  @State reminderFreq: string = 'weekdays'; // 'daily' | 'weekdays' | 'weekly' | 'hourly' | 'once'
  @State reminderHour: number = 9;
  @State reminderMinute: number = 0;
  @State reminderTime: Date = new Date(2026, 0, 1, 9, 0, 0);
  @State weeklyDaysMask: number = 2; // bit 1 = Monday
  @State showAdvancedCron: boolean = false;
  @State advancedCronInput: string = '';
  @State creatingCron: boolean = false;

  private readonly statusOptions: FilterOption[] = [
    new FilterOption('', '全部状态'),
    new FilterOption('open', '待开始'),
    new FilterOption('in_progress', '进行中'),
    new FilterOption('pending_approval', '待你确认'),
    new FilterOption('done', '已完成')
  ];

  private readonly ticketTypeOptions: FilterOption[] = [
    new FilterOption('task', '任务'),
    new FilterOption('feature', '需求'),
    new FilterOption('bug', '问题修复')
  ];

  private readonly priorityOptions: FilterOption[] = [
    new FilterOption('low', '低'),
    new FilterOption('medium', '中'),
    new FilterOption('high', '高'),
    new FilterOption('urgent', '紧急')
  ];

  private readonly frequencyOptions: FilterOption[] = [
    new FilterOption('daily', '每天'),
    new FilterOption('weekdays', '工作日'),
    new FilterOption('weekly', '每周'),
    new FilterOption('hourly', '每小时'),
    new FilterOption('once', '仅一次')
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
    this.refreshAll();
  }

  onRefreshTickChange(): void {
    this.refreshAll();
  }

  private openSheet(sheetName: string): void {
    triggerLightTap();
    if (sheetName === 'reminder') {
      this.reminderTime = new Date(2026, 0, 1, this.reminderHour, this.reminderMinute, 0);
    }
    this.activeSheet = sheetName;
    this.sheetVisible = true;
  }

  private closeSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
  }

  private getSheetOptions(): SheetOptions {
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

  private showToastSafe(message: string): void {
    try {
      promptAction.showToast({
        message: message,
        duration: 2000
      });
    } catch (err) {
      const e = err as BusinessError;
      this.bannerMessage = message.length > 0 ? message : e.message;
      this.bannerKind = 'info';
    }
  }

  private setBanner(kind: string, message: string): void {
    this.bannerKind = kind;
    this.bannerMessage = message;
  }

  private isAnyLoading(): boolean {
    return this.loadingPending || this.loadingBoard || this.loadingCron;
  }

  private refreshAll(): void {
    this.loadPendingDecisions();
    this.loadBoardProjectsAndTickets();
    this.loadCronJobs();
  }

  private refreshCurrentTab(): void {
    triggerLightTap();
    this.bannerMessage = '';
    if (this.activeTab === 0) {
      this.loadPendingDecisions();
    } else if (this.activeTab === 1) {
      this.loadBoardProjectsAndTickets();
    } else {
      this.loadCronJobs();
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
      const e = err as BusinessError;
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
    this.bannerMessage = '';
    try {
      const res: ApiResult<boolean> = await this.api.resolvePendingDecision(item.id, approve, '');
      if (res.ok) {
        const nextList: PendingDecision[] = [];
        for (let i = 0; i < this.pendingDecisions.length; i++) {
          if (this.pendingDecisions[i].id !== item.id) {
            nextList.push(this.pendingDecisions[i]);
          }
        }
        this.pendingDecisions = nextList;
        this.onPendingCountChange(nextList.length);
        const msg: string = approve ? '已同意该事项' : '已拒绝该事项';
        this.setBanner('success', msg);
        this.showToastSafe(msg);
      } else {
        this.setBanner('warning', humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.setBanner('warning', humanizeError(0, '', raw));
    } finally {
      this.busyDecisionId = '';
    }
  }

  private async loadBoardProjectsAndTickets(): Promise<void> {
    this.loadingBoard = true;
    this.boardError = '';
    try {
      const projRes: ApiResult<BoardProject[]> = await this.api.listBoardProjects();
      if (projRes.ok && projRes.data !== null) {
        const projects: BoardProject[] = projRes.data.slice();
        this.boardProjects = projects;
        if (this.createTicketProjectId.length === 0 && projects.length > 0) {
          this.createTicketProjectId = projects[0].id;
        }
      }
      await this.fetchTicketsOnly();
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.boardError = humanizeError(0, '', raw);
    } finally {
      this.loadingBoard = false;
    }
  }

  private async fetchTicketsOnly(): Promise<void> {
    this.loadingBoard = true;
    this.boardError = '';
    try {
      const res: ApiResult<BoardTicket[]> = await this.api.listBoardTickets(
        this.selectedProjectId,
        this.selectedStatus
      );
      if (res.ok && res.data !== null) {
        this.boardTickets = res.data.slice();
      } else {
        this.boardError = humanizeError(res.statusCode, res.errorCode, res.errorMessage);
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.boardError = humanizeError(0, '', raw);
    } finally {
      this.loadingBoard = false;
    }
  }

  private async handleCreateTicket(): Promise<void> {
    const trimmedTitle: string = this.createTicketTitle.trim();
    if (trimmedTitle.length === 0) {
      this.showToastSafe('请填写任务标题');
      return;
    }
    let targetProjectId: string = this.createTicketProjectId;
    if (targetProjectId.length === 0 && this.selectedProjectId.length > 0) {
      targetProjectId = this.selectedProjectId;
    }
    if (targetProjectId.length === 0 && this.boardProjects.length > 0) {
      targetProjectId = this.boardProjects[0].id;
    }
    if (targetProjectId.length === 0) {
      this.showToastSafe('暂无可用项目，请先在工作台创建项目');
      return;
    }
    if (this.creatingTicket) {
      return;
    }
    triggerConfirmTap();
    this.creatingTicket = true;
    this.bannerMessage = '';
    try {
      const res: ApiResult<BoardTicket> = await this.api.createBoardTicket(
        targetProjectId,
        this.createTicketType,
        trimmedTitle,
        this.createTicketBody.trim(),
        this.createTicketPriority
      );
      if (res.ok) {
        this.createTicketTitle = '';
        this.createTicketBody = '';
        this.closeSheet();
        this.setBanner('success', '已创建新任务');
        this.showToastSafe('已创建新任务');
        await this.fetchTicketsOnly();
      } else {
        const errMsg: string = humanizeError(res.statusCode, res.errorCode, res.errorMessage);
        this.setBanner('warning', errMsg);
        this.showToastSafe(errMsg);
      }
    } catch (err) {
      const e = err as BusinessError;
      const errMsg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.setBanner('warning', errMsg);
      this.showToastSafe(errMsg);
    } finally {
      this.creatingTicket = false;
    }
  }

  private async handleApproveTicket(ticket: BoardTicket): Promise<void> {
    if (this.busyTicketId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.busyTicketId = ticket.id;
    this.bannerMessage = '';
    try {
      const res: ApiResult<BoardTicket> = await this.api.approveBoardTicket(ticket.id, ticket.version);
      if (res.ok) {
        const updated: BoardTicket | null = res.data;
        if (updated !== null) {
          const nextTickets: BoardTicket[] = [];
          for (let i = 0; i < this.boardTickets.length; i++) {
            if (this.boardTickets[i].id === ticket.id) {
              nextTickets.push(updated);
            } else {
              nextTickets.push(this.boardTickets[i]);
            }
          }
          this.boardTickets = nextTickets;
        } else {
          await this.fetchTicketsOnly();
        }
        this.setBanner('success', '任务确认已通过');
        this.showToastSafe('任务确认已通过');
        this.loadPendingDecisions();
      } else {
        this.setBanner('warning', humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.setBanner('warning', humanizeError(0, '', raw));
    } finally {
      this.busyTicketId = '';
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
      const e = err as BusinessError;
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

  private buildSelectedWeekdayLabels(): string {
    const labels: string[] = [];
    for (let i = 0; i < this.weekdayOptions.length; i++) {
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
    for (let i = 0; i < this.weekdayOptions.length; i++) {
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
    const customTrimmed: string = this.advancedCronInput.trim();
    if (this.showAdvancedCron && customTrimmed.length > 0) {
      return customTrimmed;
    }
    const minStr: string = this.reminderMinute.toString();
    const hourStr: string = this.reminderHour.toString();
    if (this.reminderFreq === 'hourly') {
      return '0 * * * *';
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
    const customTrimmed: string = this.advancedCronInput.trim();
    if (this.showAdvancedCron && customTrimmed.length > 0) {
      return formatScheduleHuman(customTrimmed) + ' 提醒';
    }
    const clock: string = this.formatSelectedClock();
    if (this.reminderFreq === 'hourly') {
      return '每小时整点提醒';
    }
    if (this.reminderFreq === 'daily') {
      return '每天 ' + clock + ' 提醒';
    }
    if (this.reminderFreq === 'weekdays') {
      return '每个工作日 ' + clock + ' 提醒';
    }
    if (this.reminderFreq === 'weekly') {
      return '每周' + this.buildSelectedWeekdayLabels() + ' ' + clock + ' 提醒';
    }
    return '仅提醒一次 · ' + clock;
  }

  private async handleCreateCron(): Promise<void> {
    const label: string = this.createCronLabel.trim();
    const schedule: string = this.buildSynthesizedCron();
    const promptText: string = this.createCronPrompt.trim();
    if (promptText.length === 0) {
      this.showToastSafe('请填写到时间后希望从简帮你做什么');
      return;
    }
    if (this.creatingCron) {
      return;
    }
    triggerConfirmTap();
    this.creatingCron = true;
    this.bannerMessage = '';
    const isOneshot: boolean = this.reminderFreq === 'once';
    try {
      const finalLabel: string = label.length > 0 ? label : '定时提醒';
      const res: ApiResult<CronJob> = await this.api.createCronJob(
        finalLabel,
        schedule,
        promptText,
        isOneshot
      );
      if (res.ok) {
        this.createCronLabel = '';
        this.createCronPrompt = '';
        this.advancedCronInput = '';
        this.showAdvancedCron = false;
        this.reminderFreq = 'weekdays';
        this.closeSheet();
        this.setBanner('success', '已创建定时提醒');
        this.showToastSafe('已创建定时提醒');
        await this.loadCronJobs();
      } else {
        const errMsg: string = humanizeError(res.statusCode, res.errorCode, res.errorMessage);
        this.setBanner('warning', errMsg);
        this.showToastSafe(errMsg);
      }
    } catch (err) {
      const e = err as BusinessError;
      const errMsg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.setBanner('warning', errMsg);
      this.showToastSafe(errMsg);
    } finally {
      this.creatingCron = false;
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
        for (let i = 0; i < this.cronJobs.length; i++) {
          const cur: CronJob = this.cronJobs[i];
          if (cur.id === job.id) {
            if (res.data !== null) {
              nextJobs.push(res.data);
            } else {
              const copy: CronJob = this.cloneCronWithEnabled(cur, enabled);
              nextJobs.push(copy);
            }
          } else {
            nextJobs.push(cur);
          }
        }
        this.cronJobs = nextJobs;
        this.showToastSafe(enabled ? '已开启提醒' : '已暂停提醒');
      } else {
        this.setBanner('warning', humanizeError(res.statusCode, res.errorCode, res.errorMessage));
        await this.loadCronJobs();
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.setBanner('warning', humanizeError(0, '', raw));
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

  private async handleRunCronNow(job: CronJob): Promise<void> {
    if (this.busyCronId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.busyCronId = job.id;
    this.bannerMessage = '';
    try {
      const res: ApiResult<boolean> = await this.api.runCronJobNow(job.id);
      if (res.ok) {
        this.setBanner('success', '已立即执行该提醒');
        this.showToastSafe('已开始执行');
      } else {
        this.setBanner('warning', humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.setBanner('warning', humanizeError(0, '', raw));
    } finally {
      this.busyCronId = '';
    }
  }

  private async handleDeleteCron(job: CronJob): Promise<void> {
    if (this.busyCronId.length > 0) {
      return;
    }
    triggerConfirmTap();
    this.busyCronId = job.id;
    this.confirmDeleteCronId = '';
    this.bannerMessage = '';
    try {
      const res: ApiResult<boolean> = await this.api.deleteCronJob(job.id);
      if (res.ok) {
        const nextJobs: CronJob[] = [];
        for (let i = 0; i < this.cronJobs.length; i++) {
          if (this.cronJobs[i].id !== job.id) {
            nextJobs.push(this.cronJobs[i]);
          }
        }
        this.cronJobs = nextJobs;
        this.setBanner('success', '已删除定时提醒');
        this.showToastSafe('已删除');
      } else {
        this.setBanner('warning', humanizeError(res.statusCode, res.errorCode, res.errorMessage));
      }
    } catch (err) {
      const e = err as BusinessError;
      const raw: string = e.message !== undefined ? e.message : '';
      this.setBanner('warning', humanizeError(0, '', raw));
    } finally {
      this.busyCronId = '';
    }
  }

  private getTicketStatusColor(status: string): string {
    if (status === 'pending_approval') {
      return this.colors.warning;
    }
    if (status === 'in_progress') {
      return this.colors.accent;
    }
    if (status === 'done' || status === 'completed' || status === 'closed') {
      return this.colors.success;
    }
    return this.colors.muted;
  }

  private getTicketStatusBg(status: string): string {
    if (status === 'pending_approval') {
      return this.colors.warningSoft;
    }
    if (status === 'in_progress') {
      return this.colors.accentSoft;
    }
    if (status === 'done' || status === 'completed' || status === 'closed') {
      return this.colors.successSoft;
    }
    return this.colors.code;
  }

  private isCronSuccessStatus(status: string): boolean {
    const lower: string = status.toLowerCase();
    return lower === 'ok' || lower === 'success' || lower === 'completed' || lower === 'done';
  }

  private formatPriorityLabel(priority: string): string {
    if (priority === 'urgent') {
      return '紧急';
    }
    if (priority === 'high') {
      return '高';
    }
    if (priority === 'medium') {
      return '中';
    }
    if (priority === 'low') {
      return '低';
    }
    return '普通';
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

  @Builder
  private buildSegmentItem(index: number, label: string, badgeCount: number) {
    Row({ space: 4 }) {
      Text(label)
        .fontSize(13)
        .fontWeight(this.activeTab === index ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.activeTab === index ? this.colors.fg : this.colors.muted)
        .maxLines(1)
      if (badgeCount > 0) {
        Text(badgeCount > 99 ? '99+' : badgeCount.toString())
          .fontSize(10)
          .fontWeight(FontWeight.Medium)
          .fontColor('#FFFFFF')
          .backgroundColor(this.colors.warning)
          .borderRadius(999)
          .padding({ left: 5, right: 5, top: 1, bottom: 1 })
      }
    }
    .layoutWeight(1)
    .height(34)
    .justifyContent(FlexAlign.Center)
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.activeTab === index ? this.colors.surface : Color.Transparent)
    .borderRadius(7)
    .border({
      width: this.activeTab === index ? 1 : 0,
      color: this.activeTab === index ? this.colors.border : Color.Transparent
    })
    .onClick(() => {
      if (this.activeTab !== index) {
        triggerLightTap();
        this.activeTab = index;
        this.bannerMessage = '';
      }
    })
  }

  @Builder
  private buildTopBar() {
    Row({ space: 10 }) {
      Row({ space: 2 }) {
        this.buildSegmentItem(0, '待确认', this.pendingDecisions.length)
        this.buildSegmentItem(1, '任务看板', 0)
        this.buildSegmentItem(2, '定时提醒', 0)
      }
      .layoutWeight(1)
      .padding(3)
      .backgroundColor(this.colors.sidebar)
      .borderRadius(9)
      .border({ width: 1, color: this.colors.border })

      Row() {
        if (this.isAnyLoading()) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.colors.accent)
        } else {
          Text('刷新')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
        }
      }
      .width(48)
      .height(40)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.surface)
      .borderRadius(9)
      .border({ width: 1, color: this.colors.border })
      .onClick(() => {
        this.refreshCurrentTab();
      })
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 12, bottom: 10 })
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildBanner() {
    if (this.bannerMessage.length > 0) {
      Column() {
        Row({ space: 8 }) {
          Text(this.bannerMessage)
            .fontSize(12.5)
            .fontColor(this.bannerKind === 'success' ? this.colors.success : this.colors.warning)
            .layoutWeight(1)
            .maxLines(2)
          Text('关闭')
            .fontSize(12)
            .fontColor(this.colors.faint)
            .padding({ left: 6, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.bannerMessage = '';
            })
        }
        .width('100%')
        .padding({ left: 12, right: 10, top: 8, bottom: 8 })
        .backgroundColor(this.bannerKind === 'success' ? this.colors.successSoft : this.colors.warningSoft)
        .borderRadius(10)
        .border({
          width: 1,
          color: this.bannerKind === 'success' ? this.colors.success : this.colors.warning
        })
      }
      .width('100%')
      .padding({ left: 16, right: 16, bottom: 10 })
    }
  }

  @Builder
  private buildPendingDecisionCard(item: PendingDecision) {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text(humanizeDecisionSource(item.source))
          .fontSize(11)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.warning)
          .backgroundColor(this.colors.warningSoft)
          .borderRadius(6)
          .padding({ left: 7, right: 7, top: 2, bottom: 2 })

        Blank()

        if (item.createdAt > 0) {
          Text(formatChineseRelativeTime(item.createdAt))
            .fontSize(11.5)
            .fontColor(this.colors.faint)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(item.title.length > 0 ? item.title : '需要你的确认')
        .fontSize(14.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      if (item.summary.length > 0) {
        Text(item.summary)
          .fontSize(13)
          .lineHeight(20)
          .fontColor(this.colors.muted)
          .width('100%')
      }

      if (item.detail.length > 0 && item.detail !== item.summary) {
        Text(item.detail)
          .fontSize(12.5)
          .lineHeight(19)
          .fontColor(this.colors.muted)
          .width('100%')
          .maxLines(4)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .padding({ left: 10, right: 10, top: 8, bottom: 8 })
          .backgroundColor(this.colors.code)
          .borderRadius(8)
          .border({ width: 1, color: this.colors.border })
      }

      Row({ space: 10 }) {
        Row() {
          Text(this.busyDecisionId === item.id ? '处理中...' : '拒绝')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(42)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(9)
        .border({ width: 1, color: this.colors.borderStrong })
        .opacity(this.busyDecisionId === item.id ? 0.55 : 1)
        .onClick(() => {
          this.handleResolveDecision(item, false);
        })

        Row() {
          Text(this.busyDecisionId === item.id ? '提交中...' : '批准')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .layoutWeight(1)
        .height(42)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(9)
        .opacity(this.busyDecisionId === item.id ? 0.55 : 1)
        .onClick(() => {
          this.handleResolveDecision(item, true);
        })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .padding({ left: 14, right: 14, top: 14, bottom: 14 })
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({
      width: { left: 3, top: 1, right: 1, bottom: 1 },
      color: {
        left: this.colors.warning,
        top: this.colors.border,
        right: this.colors.border,
        bottom: this.colors.border
      }
    })
  }

  @Builder
  private buildPendingTab() {
    Column({ space: 12 }) {
      if (this.pendingError.length > 0) {
        Column({ space: 8 }) {
          Text('暂时无法获取待确认事项')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text(this.pendingError)
            .fontSize(12.5)
            .fontColor(this.colors.muted)
          Text('重新加载')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ top: 6, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.loadPendingDecisions();
            })
        }
        .width('100%')
        .padding(16)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      if (this.pendingDecisions.length === 0 && !this.loadingPending && this.pendingError.length === 0) {
        Column({ space: 8 }) {
          Text('暂无待确认事项')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text('所有需要你确认的事项都已处理完成。')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)
          Row() {
            Text('重新检查')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
          }
          .height(38)
          .padding({ left: 16, right: 16 })
          .margin({ top: 6 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.surface)
          .borderRadius(9)
          .border({ width: 1, color: this.colors.borderStrong })
          .onClick(() => {
            triggerLightTap();
            this.loadPendingDecisions();
          })
        }
        .width('100%')
        .padding({ left: 24, right: 24, top: 44, bottom: 44 })
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      ForEach(this.pendingDecisions, (item: PendingDecision) => {
        this.buildPendingDecisionCard(item)
      }, (item: PendingDecision) => item.id + '_' + item.status)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 4, bottom: 24 })
  }

  @Builder
  private buildTicketCard(ticket: BoardTicket) {
    Column({ space: 8 }) {
      Row({ space: 6 }) {
        Text(humanizeTaskStatus(ticket.status))
          .fontSize(11)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.getTicketStatusColor(ticket.status))
          .backgroundColor(this.getTicketStatusBg(ticket.status))
          .borderRadius(6)
          .padding({ left: 7, right: 7, top: 2, bottom: 2 })

        if (ticket.type.length > 0) {
          Text(humanizeTaskType(ticket.type))
            .fontSize(11)
            .fontColor(this.colors.muted)
            .backgroundColor(this.colors.code)
            .borderRadius(6)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
        }

        if (ticket.priority.length > 0) {
          Text(this.formatPriorityLabel(ticket.priority))
            .fontSize(11)
            .fontColor(this.colors.faint)
            .backgroundColor(this.colors.sidebar)
            .borderRadius(6)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
        }

        Blank()

        if (ticket.updatedAt > 0) {
          Text(formatChineseRelativeTime(ticket.updatedAt))
            .fontSize(11.5)
            .fontColor(this.colors.faint)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(ticket.title.length > 0 ? ticket.title : '未命名任务')
        .fontSize(14.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      if (ticket.body.length > 0) {
        Text(ticket.body)
          .fontSize(13)
          .lineHeight(20)
          .fontColor(this.colors.muted)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }

      if (ticket.assignee.length > 0) {
        Text('负责人：' + ticket.assignee)
          .fontSize(12)
          .fontColor(this.colors.faint)
          .width('100%')
      }

      Row({ space: 10 }) {
        if (ticket.status === 'pending_approval') {
          Row() {
            Text(this.busyTicketId === ticket.id ? '确认中...' : '确认通过')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
          }
          .height(38)
          .padding({ left: 14, right: 14 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.primary)
          .borderRadius(8)
          .opacity(this.busyTicketId === ticket.id ? 0.55 : 1)
          .onClick(() => {
            this.handleApproveTicket(ticket);
          })
        } else {
          Row() {
            Text(this.busyTicketId === ticket.id ? '处理中...' : '一键确认')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
          }
          .height(38)
          .padding({ left: 14, right: 14 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.surface)
          .borderRadius(8)
          .border({ width: 1, color: this.colors.borderStrong })
          .opacity(this.busyTicketId === ticket.id ? 0.55 : 1)
          .onClick(() => {
            this.handleApproveTicket(ticket);
          })
        }

        Row() {
          Text('在工作台查看')
            .fontSize(12.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .height(38)
        .padding({ left: 12, right: 12 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(8)
        .onClick(() => {
          triggerLightTap();
          this.onOpenInWorkbench('/board');
        })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildBoardTab() {
    Column({ space: 10 }) {
      Scroll() {
        Row({ space: 8 }) {
          Text('全部项目')
            .fontSize(12.5)
            .fontWeight(this.selectedProjectId.length === 0 ? FontWeight.Medium : FontWeight.Regular)
            .fontColor(this.selectedProjectId.length === 0 ? this.colors.accent : this.colors.muted)
            .backgroundColor(this.selectedProjectId.length === 0 ? this.colors.accentSoft : this.colors.surface)
            .borderRadius(999)
            .border({
              width: 1,
              color: this.selectedProjectId.length === 0 ? this.colors.accent : this.colors.border
            })
            .padding({ left: 12, right: 12, top: 7, bottom: 7 })
            .onClick(() => {
              triggerLightTap();
              this.selectedProjectId = '';
              this.fetchTicketsOnly();
            })

          ForEach(this.boardProjects, (proj: BoardProject) => {
            Text(proj.name.length > 0 ? proj.name : proj.key)
              .fontSize(12.5)
              .fontWeight(this.selectedProjectId === proj.id ? FontWeight.Medium : FontWeight.Regular)
              .fontColor(this.selectedProjectId === proj.id ? this.colors.accent : this.colors.muted)
              .backgroundColor(this.selectedProjectId === proj.id ? this.colors.accentSoft : this.colors.surface)
              .borderRadius(999)
              .border({
                width: 1,
                color: this.selectedProjectId === proj.id ? this.colors.accent : this.colors.border
              })
              .padding({ left: 12, right: 12, top: 7, bottom: 7 })
              .onClick(() => {
                triggerLightTap();
                this.selectedProjectId = proj.id;
                this.createTicketProjectId = proj.id;
                this.fetchTicketsOnly();
              })
          }, (proj: BoardProject) => proj.id)
        }
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .width('100%')

      Scroll() {
        Row({ space: 6 }) {
          ForEach(this.statusOptions, (opt: FilterOption) => {
            Text(opt.label)
              .fontSize(12)
              .fontWeight(this.selectedStatus === opt.value ? FontWeight.Medium : FontWeight.Regular)
              .fontColor(this.selectedStatus === opt.value ? this.colors.fg : this.colors.faint)
              .backgroundColor(this.selectedStatus === opt.value ? this.colors.sidebarActive : Color.Transparent)
              .borderRadius(8)
              .border({
                width: 1,
                color: this.selectedStatus === opt.value ? this.colors.borderStrong : this.colors.border
              })
              .padding({ left: 10, right: 10, top: 6, bottom: 6 })
              .onClick(() => {
                triggerLightTap();
                this.selectedStatus = opt.value;
                this.fetchTicketsOnly();
              })
          }, (opt: FilterOption) => 'status_' + opt.value)
        }
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .width('100%')

      Row({ space: 10 }) {
        Row() {
          Text('+ 新建任务')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .height(40)
        .padding({ left: 14, right: 14 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(9)
        .onClick(() => {
          this.openSheet('ticket');
        })

        Blank()

        Row() {
          Text('完整看板 ↗')
            .fontSize(12.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .height(40)
        .padding({ left: 12, right: 12 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(9)
        .border({ width: 1, color: this.colors.border })
        .onClick(() => {
          triggerLightTap();
          this.onOpenInWorkbench('/board');
        })
      }
      .width('100%')

      if (this.boardError.length > 0) {
        Column({ space: 6 }) {
          Text('暂时无法加载任务列表')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text(this.boardError)
            .fontSize(12.5)
            .fontColor(this.colors.muted)
        }
        .width('100%')
        .padding(14)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      if (this.boardTickets.length === 0 && !this.loadingBoard && this.boardError.length === 0) {
        Column({ space: 8 }) {
          Text('当前筛选下暂无任务')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text('可以点击「+ 新建任务」快速记录，或在工作台查看完整视图。')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)
        }
        .width('100%')
        .padding({ left: 24, right: 24, top: 40, bottom: 40 })
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      ForEach(this.boardTickets, (ticket: BoardTicket) => {
        this.buildTicketCard(ticket)
      }, (ticket: BoardTicket) => ticket.id + '_' + ticket.version.toString() + '_' + ticket.status)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 4, bottom: 24 })
  }

  @Builder
  private buildCronJobCard(job: CronJob) {
    Column({ space: 8 }) {
      Row({ space: 10 }) {
        Column({ space: 5 }) {
          Text(job.label.length > 0 ? job.label : '未命名提醒')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })

          Row({ space: 6 }) {
            Text(formatScheduleHuman(job.schedule))
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
              .backgroundColor(this.colors.accentSoft)
              .borderRadius(6)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })

            Text(job.oneshot ? '仅一次' : '循环')
              .fontSize(11)
              .fontColor(this.colors.faint)
              .backgroundColor(this.colors.sidebar)
              .borderRadius(6)
              .padding({ left: 6, right: 6, top: 2, bottom: 2 })

            if (job.lastStatus.length > 0) {
              Text(humanizeCronStatus(job.lastStatus))
                .fontSize(11)
                .fontColor(this.isCronSuccessStatus(job.lastStatus) ? this.colors.success : this.colors.muted)
                .backgroundColor(this.isCronSuccessStatus(job.lastStatus) ? this.colors.successSoft : this.colors.code)
                .borderRadius(6)
                .padding({ left: 6, right: 6, top: 2, bottom: 2 })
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
      .alignItems(VerticalAlign.Center)

      if (job.prompt.length > 0) {
        Text(job.prompt)
          .fontSize(13)
          .lineHeight(20)
          .fontColor(this.colors.muted)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }

      if (job.nextRunAt > 0 || job.lastRunAt > 0) {
        Row({ space: 14 }) {
          if (job.nextRunAt > 0) {
            Text('下次：' + this.formatNextRunChinese(job.nextRunAt))
              .fontSize(12)
              .fontColor(this.colors.faint)
          }
          if (job.lastRunAt > 0) {
            Text('上次：' + formatChineseRelativeTime(job.lastRunAt))
              .fontSize(12)
              .fontColor(this.colors.faint)
          }
        }
        .width('100%')
      }

      Row({ space: 10 }) {
        Row() {
          Text(this.busyCronId === job.id ? '执行中...' : '立即执行')
            .fontSize(12.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .height(38)
        .padding({ left: 14, right: 14 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(8)
        .opacity(this.busyCronId === job.id ? 0.55 : 1)
        .onClick(() => {
          this.handleRunCronNow(job);
        })

        Blank()

        if (this.confirmDeleteCronId === job.id) {
          Row({ space: 8 }) {
            Text('取消')
              .fontSize(12.5)
              .fontColor(this.colors.muted)
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .onClick(() => {
                triggerLightTap();
                this.confirmDeleteCronId = '';
              })

            Row() {
              Text('确认删除')
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor('#FFFFFF')
            }
            .height(36)
            .padding({ left: 12, right: 12 })
            .justifyContent(FlexAlign.Center)
            .backgroundColor(this.colors.danger)
            .borderRadius(8)
            .onClick(() => {
              this.handleDeleteCron(job);
            })
          }
        } else {
          Row() {
            Text('删除')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.danger)
          }
          .height(38)
          .padding({ left: 14, right: 14 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.dangerSoft)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.confirmDeleteCronId = job.id;
          })
        }
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildCronTab() {
    Column({ space: 10 }) {
      Row() {
        Text('共 ' + this.cronJobs.length.toString() + ' 条定时提醒')
          .fontSize(12.5)
          .fontColor(this.colors.faint)
        Blank()
        Row() {
          Text('+ 新建提醒')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .height(40)
        .padding({ left: 14, right: 14 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(9)
        .onClick(() => {
          this.openSheet('reminder');
        })
      }
      .width('100%')

      if (this.cronError.length > 0) {
        Column({ space: 6 }) {
          Text('暂时无法加载定时提醒')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text(this.cronError)
            .fontSize(12.5)
            .fontColor(this.colors.muted)
        }
        .width('100%')
        .padding(14)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      if (this.cronJobs.length === 0 && !this.loadingCron && this.cronError.length === 0) {
        Column({ space: 8 }) {
          Text('尚未设置定时提醒')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Text('设置定时提醒，让从简按时为你汇总日报、跟进事项。')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)
        }
        .width('100%')
        .padding({ left: 24, right: 24, top: 40, bottom: 40 })
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
      }

      ForEach(this.cronJobs, (job: CronJob) => {
        this.buildCronJobCard(job)
      }, (job: CronJob) => job.id + '_' + (job.enabled ? '1' : '0') + '_' + job.lastStatus)
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 4, bottom: 24 })
  }

  @Builder
  private buildCreateTicketSheet() {
    Scroll() {
      Column({ space: 14 }) {
        Row() {
          Text('新建任务')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Blank()
          Text('取消')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
            .padding({ left: 8, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.closeSheet();
            })
        }
        .width('100%')

        if (this.boardProjects.length > 0) {
          Column({ space: 8 }) {
            Text('所属项目')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
              .width('100%')
            Scroll() {
              Row({ space: 8 }) {
                ForEach(this.boardProjects, (proj: BoardProject) => {
                  Text(proj.name.length > 0 ? proj.name : proj.key)
                    .fontSize(12.5)
                    .fontWeight(this.createTicketProjectId === proj.id ? FontWeight.Medium : FontWeight.Regular)
                    .fontColor(this.createTicketProjectId === proj.id ? this.colors.accent : this.colors.muted)
                    .backgroundColor(this.createTicketProjectId === proj.id ? this.colors.accentSoft : this.colors.code)
                    .borderRadius(999)
                    .border({
                      width: 1,
                      color: this.createTicketProjectId === proj.id ? this.colors.accent : this.colors.border
                    })
                    .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                    .onClick(() => {
                      triggerLightTap();
                      this.createTicketProjectId = proj.id;
                    })
                }, (proj: BoardProject) => 'sheet_proj_' + proj.id)
              }
            }
            .scrollable(ScrollDirection.Horizontal)
            .scrollBar(BarState.Off)
            .edgeEffect(EdgeEffect.Spring)
            .width('100%')
          }
          .width('100%')
        }

        Column({ space: 8 }) {
          Text('分类与优先级')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .width('100%')
          Row({ space: 8 }) {
            ForEach(this.ticketTypeOptions, (opt: FilterOption) => {
              Text(opt.label)
                .fontSize(12.5)
                .fontWeight(this.createTicketType === opt.value ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.createTicketType === opt.value ? this.colors.accent : this.colors.muted)
                .backgroundColor(this.createTicketType === opt.value ? this.colors.accentSoft : this.colors.code)
                .borderRadius(8)
                .border({
                  width: 1,
                  color: this.createTicketType === opt.value ? this.colors.accent : this.colors.border
                })
                .padding({ left: 10, right: 10, top: 6, bottom: 6 })
                .onClick(() => {
                  triggerLightTap();
                  this.createTicketType = opt.value;
                })
            }, (opt: FilterOption) => 'type_' + opt.value)

            Blank()

            ForEach(this.priorityOptions, (opt: FilterOption) => {
              Text(opt.label)
                .fontSize(12)
                .fontWeight(this.createTicketPriority === opt.value ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.createTicketPriority === opt.value ? this.colors.fg : this.colors.faint)
                .backgroundColor(this.createTicketPriority === opt.value ? this.colors.sidebarActive : Color.Transparent)
                .borderRadius(8)
                .border({
                  width: 1,
                  color: this.createTicketPriority === opt.value ? this.colors.borderStrong : this.colors.border
                })
                .padding({ left: 8, right: 8, top: 6, bottom: 6 })
                .onClick(() => {
                  triggerLightTap();
                  this.createTicketPriority = opt.value;
                })
            }, (opt: FilterOption) => 'prio_' + opt.value)
          }
          .width('100%')
        }
        .width('100%')

        Column({ space: 6 }) {
          Text('任务标题')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .width('100%')
          TextInput({ text: this.createTicketTitle, placeholder: '请输入任务名称（必填）' })
            .height(44)
            .fontSize(14.5)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.borderStrong })
            .padding({ left: 12, right: 12 })
            .onChange((val: string) => {
              this.createTicketTitle = val;
            })
        }
        .width('100%')

        Column({ space: 6 }) {
          Text('详细说明（可选）')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .width('100%')
          TextArea({ text: this.createTicketBody, placeholder: '补充背景信息或期望结果…' })
            .height(96)
            .fontSize(14)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.border })
            .padding(10)
            .onChange((val: string) => {
              this.createTicketBody = val;
            })
        }
        .width('100%')

        Row() {
          Text(this.creatingTicket ? '创建中...' : '创建任务')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .width('100%')
        .height(46)
        .margin({ top: 4 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(11)
        .opacity(this.creatingTicket ? 0.6 : 1)
        .onClick(() => {
          this.handleCreateTicket();
        })
      }
      .width('100%')
      .padding({ left: 20, right: 20, top: 8, bottom: 28 })
    }
    .width('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  private buildCreateReminderSheet() {
    Scroll() {
      Column({ space: 14 }) {
        Row() {
          Text('新建定时提醒')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Blank()
          Text('取消')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
            .padding({ left: 8, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.closeSheet();
            })
        }
        .width('100%')

        Column({ space: 6 }) {
          Text('提醒名称')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .width('100%')
          TextInput({ text: this.createCronLabel, placeholder: '例如：工作日早报、每周五复盘' })
            .height(44)
            .fontSize(14.5)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.borderStrong })
            .padding({ left: 12, right: 12 })
            .onChange((val: string) => {
              this.createCronLabel = val;
            })
        }
        .width('100%')

        Column({ space: 8 }) {
          Text('提醒频率')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .width('100%')

          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.frequencyOptions, (opt: FilterOption) => {
                Text(opt.label)
                  .fontSize(13)
                  .fontWeight(this.reminderFreq === opt.value ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.reminderFreq === opt.value ? this.colors.accent : this.colors.muted)
                  .backgroundColor(this.reminderFreq === opt.value ? this.colors.accentSoft : this.colors.code)
                  .borderRadius(999)
                  .border({
                    width: 1,
                    color: this.reminderFreq === opt.value ? this.colors.accent : this.colors.border
                  })
                  .padding({ left: 13, right: 13, top: 7, bottom: 7 })
                  .onClick(() => {
                    triggerLightTap();
                    this.reminderFreq = opt.value;
                  })
              }, (opt: FilterOption) => 'freq_' + opt.value)
            }
          }
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
          .width('100%')
        }
        .width('100%')

        if (this.reminderFreq === 'weekly') {
          Column({ space: 8 }) {
            Text('选择星期（可多选）')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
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
                .backgroundColor(this.isWeekdaySelected(opt.day) ? this.colors.accent : this.colors.code)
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

        if (this.reminderFreq !== 'hourly') {
          Column({ space: 6 }) {
            Row() {
              Text('提醒时间')
                .fontSize(12.5)
                .fontColor(this.colors.faint)
              Blank()
              Text(this.formatSelectedClock())
                .fontSize(13.5)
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
        }

        Row({ space: 8 }) {
          Column()
            .width(6)
            .height(6)
            .borderRadius(3)
            .backgroundColor(this.colors.accent)
          Text(this.buildSchedulePreviewText())
            .fontSize(13)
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

        Column({ space: 6 }) {
          Text('到时间后希望从简帮你做什么？')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .width('100%')
          TextArea({ text: this.createCronPrompt, placeholder: '例如：帮我汇总今日重点待办与未处理消息' })
            .height(92)
            .fontSize(14)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.borderStrong })
            .padding(10)
            .onChange((val: string) => {
              this.createCronPrompt = val;
            })
        }
        .width('100%')

        Column({ space: 8 }) {
          Row() {
            Text('高级规则')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
            Blank()
            Text(this.showAdvancedCron ? '收起 ▴' : '展开 ▾')
              .fontSize(12)
              .fontColor(this.colors.faint)
          }
          .width('100%')
          .padding({ top: 6, bottom: 4 })
          .onClick(() => {
            triggerLightTap();
            this.showAdvancedCron = !this.showAdvancedCron;
          })

          if (this.showAdvancedCron) {
            Column({ space: 6 }) {
              Text('仅在需要自定义特殊周期时填写，留空则按上方选择的时间自动执行。')
                .fontSize(12)
                .lineHeight(18)
                .fontColor(this.colors.faint)
                .width('100%')

              TextInput({
                text: this.advancedCronInput,
                placeholder: this.buildSynthesizedCron()
              })
                .height(40)
                .fontSize(13)
                .fontColor(this.colors.fg)
                .placeholderColor(this.colors.faint)
                .caretColor(this.colors.accent)
                .backgroundColor(this.colors.bg)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.border })
                .padding({ left: 10, right: 10 })
                .onChange((val: string) => {
                  this.advancedCronInput = val;
                })
            }
            .width('100%')
            .padding(10)
            .backgroundColor(this.colors.code)
            .borderRadius(10)
          }
        }
        .width('100%')

        Row() {
          Text(this.creatingCron ? '创建中...' : '保存提醒')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .width('100%')
        .height(46)
        .margin({ top: 4 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(11)
        .opacity(this.creatingCron ? 0.6 : 1)
        .onClick(() => {
          this.handleCreateCron();
        })
      }
      .width('100%')
      .padding({ left: 20, right: 20, top: 8, bottom: 28 })
    }
    .width('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  private buildActiveSheet() {
    Column() {
      if (this.activeSheet === 'ticket') {
        this.buildCreateTicketSheet()
      } else if (this.activeSheet === 'reminder') {
        this.buildCreateReminderSheet()
      }
    }
    .width('100%')
  }

  build() {
    Column() {
      this.buildTopBar()
      this.buildBanner()

      Scroll() {
        Column() {
          if (this.activeTab === 0) {
            this.buildPendingTab()
          } else if (this.activeTab === 1) {
            this.buildBoardTab()
          } else {
            this.buildCronTab()
          }
        }
        .width('100%')
      }
      .layoutWeight(1)
      .width('100%')
      .scrollable(ScrollDirection.Vertical)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .align(Alignment.Top)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .bindSheet(this.sheetVisible, this.buildActiveSheet(), this.getSheetOptions())
  }
}
