import { ChatProject, SessionMeta } from '../model/Models';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { formatChineseRelativeTime } from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class DrawerSessionGroup {
  key: string = '';
  title: string = '';
  dotColor: string = '';
  sessions: SessionMeta[] = [];
}

@Component
export struct SidebarDrawer {
  @Prop @Watch('onVisibleChanged') visible: boolean = false;
  @Prop @Watch('rebuildGroups') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop @Watch('rebuildGroups') sessions: SessionMeta[] = [];
  @Prop @Watch('rebuildGroups') projects: ChatProject[] = [];
  @Prop activeSessionId: string = '';
  @Prop userDisplayName: string = '从简用户';
  @Prop userEmail: string = '';
  @Prop userCredits: string = '0.00';
  @Prop connectionState: string = 'DISCONNECTED';
  @Prop hasMoreSessions: boolean = false;
  @Prop loadingMoreSessions: boolean = false;
  @Prop @Watch('rebuildGroups') isRemoteSearchResult: boolean = false;

  onClose: () => void = () => {};
  onNewSession: () => void = () => {};
  onSelectSession: (session: SessionMeta) => void = () => {};
  onSearchQuery: (query: string) => void = () => {};
  onRenameSession: (session: SessionMeta, newTitle: string) => void = () => {};
  onTogglePinSession: (session: SessionMeta) => void = () => {};
  onDeleteSession: (session: SessionMeta) => void = () => {};
  onLoadMoreSessions: () => void = () => {};
  onOpenWorkbench: () => void = () => {};
  onOpenSettings: () => void = () => {};

  @State @Watch('rebuildGroups') searchText: string = '';
  @State cachedGroups: DrawerSessionGroup[] = [];
  @State collapsedKeys: string[] = [];
  @State menuSession: SessionMeta | null = null;
  @State renameDialogSession: SessionMeta | null = null;
  @State renameDraft: string = '';
  @State deleteConfirmSession: SessionMeta | null = null;

  @State dragOffsetX: number = 0;
  @State isDragging: boolean = false;

  aboutToAppear(): void {
    this.rebuildGroups();
  }

  onVisibleChanged(): void {
    this.dragOffsetX = 0;
    this.isDragging = false;
    if (!this.visible) {
      this.closeAllModals();
    }
  }

  rebuildGroups(): void {
    this.cachedGroups = this.buildSessionGroups();
  }

  private getPanelTranslateX(): number {
    if (!this.visible) {
      return -320;
    }
    return this.dragOffsetX;
  }

  private getScrimOpacity(): number {
    if (!this.visible) {
      return 0.0;
    }
    const ratio: number = 1.0 + this.dragOffsetX / 304.0;
    if (ratio < 0.0) {
      return 0.0;
    }
    if (ratio > 1.0) {
      return 1.0;
    }
    return ratio;
  }

  private getDrawerAnimParam(): AnimateParam {
    if (this.isDragging) {
      const immediate: AnimateParam = { duration: 0 };
      return immediate;
    }
    const smooth: AnimateParam = { duration: 240, curve: Curve.FastOutSlowIn };
    return smooth;
  }

  private hasActiveModal(): boolean {
    return this.menuSession !== null || this.renameDialogSession !== null || this.deleteConfirmSession !== null;
  }

  private isGroupCollapsed(key: string): boolean {
    for (let i: number = 0; i < this.collapsedKeys.length; i++) {
      if (this.collapsedKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private toggleGroup(key: string): void {
    triggerLightTap();
    const next: string[] = [];
    let found: boolean = false;
    for (let i: number = 0; i < this.collapsedKeys.length; i++) {
      if (this.collapsedKeys[i] === key) {
        found = true;
      } else {
        next.push(this.collapsedKeys[i]);
      }
    }
    if (!found) {
      next.push(key);
    }
    this.collapsedKeys = next;
  }

  private buildSessionGroups(): DrawerSessionGroup[] {
    const query: string = this.searchText.trim().toLowerCase();
    const skipLocalFilter: boolean = query.length > 0 && this.isRemoteSearchResult;
    const filtered: SessionMeta[] = [];
    for (let i: number = 0; i < this.sessions.length; i++) {
      const s: SessionMeta = this.sessions[i];
      if (s.archived) {
        continue;
      }
      if (query.length > 0 && !skipLocalFilter) {
        const titleLower: string = s.title.toLowerCase();
        const previewLower: string = s.lastMessagePreview.toLowerCase();
        if (titleLower.indexOf(query) < 0 && previewLower.indexOf(query) < 0) {
          continue;
        }
      }
      filtered.push(s);
    }

    const groups: DrawerSessionGroup[] = [];
    if (query.length > 0) {
      if (filtered.length > 0) {
        const searchGroup: DrawerSessionGroup = new DrawerSessionGroup();
        searchGroup.key = '__search__';
        searchGroup.title = this.isRemoteSearchResult ? '搜索结果' : '本地匹配';
        searchGroup.dotColor = this.colors.accent;
        searchGroup.sessions = filtered;
        groups.push(searchGroup);
      }
      return groups;
    }

    const pinnedList: SessionMeta[] = [];
    const projectMap: Map<string, SessionMeta[]> = new Map<string, SessionMeta[]>();
    const unfiledList: SessionMeta[] = [];

    for (let i: number = 0; i < filtered.length; i++) {
      const item: SessionMeta = filtered[i];
      if (item.pinned) {
        pinnedList.push(item);
      } else if (item.projectId.length > 0) {
        const bucket: SessionMeta[] | undefined = projectMap.get(item.projectId);
        if (bucket !== undefined) {
          bucket.push(item);
        } else {
          projectMap.set(item.projectId, [item]);
        }
      } else {
        unfiledList.push(item);
      }
    }

    if (pinnedList.length > 0) {
      const pinnedGroup: DrawerSessionGroup = new DrawerSessionGroup();
      pinnedGroup.key = '__pinned__';
      pinnedGroup.title = '置顶对话';
      pinnedGroup.dotColor = this.colors.accent;
      pinnedGroup.sessions = pinnedList;
      groups.push(pinnedGroup);
    }

    for (let i: number = 0; i < this.projects.length; i++) {
      const proj: ChatProject = this.projects[i];
      if (proj.archived) {
        continue;
      }
      const list: SessionMeta[] | undefined = projectMap.get(proj.id);
      if (list !== undefined && list.length > 0) {
        const g: DrawerSessionGroup = new DrawerSessionGroup();
        g.key = 'proj_' + proj.id;
        g.title = proj.name.length > 0 ? proj.name : '未命名分组';
        g.dotColor = proj.color.length > 0 ? proj.color : this.colors.brand;
        g.sessions = list;
        groups.push(g);
        projectMap.delete(proj.id);
      }
    }

    projectMap.forEach((list: SessionMeta[], pid: string) => {
      if (list.length > 0) {
        const g: DrawerSessionGroup = new DrawerSessionGroup();
        g.key = 'proj_' + pid;
        g.title = '分组对话';
        g.dotColor = this.colors.faint;
        g.sessions = list;
        groups.push(g);
      }
    });

    if (unfiledList.length > 0) {
      const recentGroup: DrawerSessionGroup = new DrawerSessionGroup();
      recentGroup.key = '__recent__';
      recentGroup.title = '最近对话';
      recentGroup.dotColor = '';
      recentGroup.sessions = unfiledList;
      groups.push(recentGroup);
    }

    return groups;
  }

  private getSessionTitle(s: SessionMeta): string {
    const trimmed: string = s.title.trim();
    return trimmed.length > 0 ? trimmed : '新对话';
  }

  private getSessionAge(s: SessionMeta): string {
    const ts: number = s.lastAt > 0 ? s.lastAt : (s.updatedAt > 0 ? s.updatedAt : s.createdAt);
    return ts > 0 ? formatChineseRelativeTime(ts) : '';
  }

  private getStatusDotColor(s: SessionMeta): string {
    const kind: string = SessionMeta.getStatusDotKind(s);
    if (kind === 'running') {
      return this.colors.accent;
    }
    if (kind === 'error') {
      return this.colors.danger;
    }
    if (kind === 'unread') {
      return this.colors.accent;
    }
    return '#00000000';
  }

  private hasStatusDot(s: SessionMeta): boolean {
    const kind: string = SessionMeta.getStatusDotKind(s);
    return kind === 'running' || kind === 'error' || kind === 'unread';
  }

  private getConnDotColor(): string {
    if (this.connectionState === 'READY') {
      return this.colors.success;
    }
    if (this.connectionState === 'CONNECTING' ||
      this.connectionState === 'COLD_START' ||
      this.connectionState === 'RECONNECTING') {
      return this.colors.warning;
    }
    return this.colors.statusIdle;
  }

  private getConnStatusText(): string {
    if (this.connectionState === 'READY') {
      return '在线';
    }
    if (this.connectionState === 'CONNECTING' ||
      this.connectionState === 'COLD_START' ||
      this.connectionState === 'RECONNECTING') {
      return '连接中';
    }
    return '离线';
  }

  private getUserInitial(): string {
    const source: string = this.userDisplayName.trim().length > 0
      ? this.userDisplayName.trim()
      : (this.userEmail.trim().length > 0 ? this.userEmail.trim() : 'C');
    return source.substring(0, 1).toUpperCase();
  }

  private openSessionMenu(s: SessionMeta): void {
    triggerLightTap();
    this.menuSession = s;
  }

  private closeAllModals(): void {
    this.menuSession = null;
    this.renameDialogSession = null;
    this.deleteConfirmSession = null;
  }

  private startRename(s: SessionMeta): void {
    triggerLightTap();
    this.menuSession = null;
    this.renameDraft = this.getSessionTitle(s);
    this.renameDialogSession = s;
  }

  private confirmRename(): void {
    if (this.renameDialogSession !== null) {
      const target: SessionMeta = this.renameDialogSession;
      const trimmed: string = this.renameDraft.trim();
      if (trimmed.length > 0) {
        triggerConfirmTap();
        this.onRenameSession(target, trimmed);
      }
    }
    this.renameDialogSession = null;
    this.renameDraft = '';
  }

  private startDelete(s: SessionMeta): void {
    triggerLightTap();
    this.menuSession = null;
    this.deleteConfirmSession = s;
  }

  private confirmDelete(): void {
    if (this.deleteConfirmSession !== null) {
      triggerConfirmTap();
      const target: SessionMeta = this.deleteConfirmSession;
      this.onDeleteSession(target);
    }
    this.deleteConfirmSession = null;
  }

  @Builder
  SessionRowBuilder(item: SessionMeta) {
    Row({ space: 8 }) {
      Stack({ alignContent: Alignment.Center }) {
        if (this.hasStatusDot(item)) {
          Circle()
            .width(6)
            .height(6)
            .fill(this.getStatusDotColor(item))
        }
      }
      .width(8)
      .height(16)

      Text(this.getSessionTitle(item))
        .fontSize(13.5)
        .fontWeight(item.id === this.activeSessionId ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)

      if (this.getSessionAge(item).length > 0) {
        Text(this.getSessionAge(item))
          .fontSize(11)
          .fontColor(this.colors.faint)
      }

      Text('⋯')
        .fontSize(15)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.colors.faint)
        .width(28)
        .height(34)
        .textAlign(TextAlign.Center)
        .borderRadius(6)
        .onClick(() => {
          this.openSessionMenu(item);
        })
    }
    .width('100%')
    .height(44)
    .padding({ left: 8, right: 4 })
    .borderRadius(8)
    .backgroundColor(item.id === this.activeSessionId ? this.colors.sidebarActive : Color.Transparent)
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      triggerLightTap();
      this.onSelectSession(item);
      this.onClose();
    })
  }

  @Builder
  ActionSheetBuilder() {
    if (this.menuSession !== null) {
      this.ActionSheetContentBuilder(this.menuSession)
    }
  }

  @Builder
  ActionSheetContentBuilder(target: SessionMeta) {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(this.colors.scrim)
        .onClick(() => {
          this.menuSession = null;
        })

      Column({ space: 6 }) {
        Text(this.getSessionTitle(target))
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .padding({ left: 12, right: 12, top: 4, bottom: 8 })
          .width('100%')

        Text(target.pinned ? '取消置顶' : '置顶对话')
          .width('100%')
          .height(44)
          .fontSize(14.5)
          .fontColor(this.colors.fg)
          .padding({ left: 14, right: 14 })
          .borderRadius(10)
          .backgroundColor(this.colors.bg)
          .onClick(() => {
            triggerLightTap();
            this.menuSession = null;
            this.onTogglePinSession(target);
          })

        Text('重命名')
          .width('100%')
          .height(44)
          .fontSize(14.5)
          .fontColor(this.colors.fg)
          .padding({ left: 14, right: 14 })
          .borderRadius(10)
          .backgroundColor(this.colors.bg)
          .onClick(() => {
            this.startRename(target);
          })

        Text('删除对话')
          .width('100%')
          .height(44)
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.danger)
          .padding({ left: 14, right: 14 })
          .borderRadius(10)
          .backgroundColor(this.colors.dangerSoft)
          .onClick(() => {
            this.startDelete(target);
          })

        Text('取消')
          .width('100%')
          .height(44)
          .textAlign(TextAlign.Center)
          .fontSize(14)
          .fontColor(this.colors.muted)
          .margin({ top: 4 })
          .onClick(() => {
            this.menuSession = null;
          })
      }
      .width('100%')
      .padding({
        left: 14,
        right: 14,
        top: 14,
        bottom: this.bottomInsetVp + 14
      })
      .backgroundColor(this.colors.elevated)
      .borderRadius({ topLeft: 18, topRight: 18, bottomLeft: 0, bottomRight: 0 })
      .border({ width: { top: 1 }, color: this.colors.border })
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  RenameModalBuilder() {
    if (this.renameDialogSession !== null) {
      Stack({ alignContent: Alignment.Center }) {
        Column()
          .width('100%')
          .height('100%')
          .backgroundColor(this.colors.scrim)
          .onClick(() => {
            this.renameDialogSession = null;
          })

        Column({ space: 14 }) {
          Text('重命名对话')
            .fontSize(16)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')

          TextInput({ text: this.renameDraft, placeholder: '输入新标题' })
            .width('100%')
            .height(42)
            .fontSize(14)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.borderStrong })
            .padding({ left: 12, right: 12 })
            .onChange((val: string) => {
              this.renameDraft = val;
            })
            .onSubmit(() => {
              this.confirmRename();
            })

          Row({ space: 10 }) {
            Text('取消')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(14)
              .fontColor(this.colors.muted)
              .backgroundColor(this.colors.bg)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.border })
              .onClick(() => {
                this.renameDialogSession = null;
              })

            Text('保存')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
              .backgroundColor(this.colors.primary)
              .borderRadius(10)
              .onClick(() => {
                this.confirmRename();
              })
          }
          .width('100%')
        }
        .width(268)
        .padding(16)
        .backgroundColor(this.colors.elevated)
        .borderRadius(16)
        .border({ width: 1, color: this.colors.border })
      }
      .width('100%')
      .height('100%')
    }
  }

  @Builder
  DeleteModalBuilder() {
    if (this.deleteConfirmSession !== null) {
      this.DeleteModalContentBuilder(this.deleteConfirmSession)
    }
  }

  @Builder
  DeleteModalContentBuilder(target: SessionMeta) {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(this.colors.scrim)
        .onClick(() => {
          this.deleteConfirmSession = null;
        })

      Column({ space: 12 }) {
        Text('确认删除对话？')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .width('100%')

        Text('删除「' + this.getSessionTitle(target) + '」后将无法恢复。')
          .fontSize(13.5)
          .fontColor(this.colors.muted)
          .lineHeight(20)
          .width('100%')

        Row({ space: 10 }) {
          Text('取消')
            .layoutWeight(1)
            .height(40)
            .textAlign(TextAlign.Center)
            .fontSize(14)
            .fontColor(this.colors.muted)
            .backgroundColor(this.colors.bg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.border })
            .onClick(() => {
              this.deleteConfirmSession = null;
            })

          Text('确认删除')
            .layoutWeight(1)
            .height(40)
            .textAlign(TextAlign.Center)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .backgroundColor(this.colors.danger)
            .borderRadius(10)
            .onClick(() => {
              this.confirmDelete();
            })
        }
        .width('100%')
        .margin({ top: 4 })
      }
      .width(268)
      .padding(16)
      .backgroundColor(this.colors.elevated)
      .borderRadius(16)
      .border({ width: 1, color: this.colors.border })
    }
    .width('100%')
    .height('100%')
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      // Dimmed backdrop scrim with live drag opacity
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(this.colors.scrim)
        .opacity(this.getScrimOpacity())
        .animation(this.getDrawerAnimParam())
        .onClick(() => {
          if (this.visible) {
            triggerLightTap();
            this.closeAllModals();
            this.onClose();
          }
        })

      // 304vp Left Drawer Panel with interactive horizontal pan-to-close
      Stack({ alignContent: Alignment.TopStart }) {
        Column() {
          // 1. Top Header & Search + New Chat
          Column({ space: 10 }) {
            Row({ space: 8 }) {
              Stack({ alignContent: Alignment.Center }) {
                Column()
                  .width(24)
                  .height(24)
                  .borderRadius(7)
                  .backgroundColor(this.colors.brand)
                Text('C')
                  .fontSize(13)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#F7F8FA')
              }
              .width(24)
              .height(24)

              Text('从简')
                .fontSize(15.5)
                .fontWeight(FontWeight.Bold)
                .fontColor(this.colors.fg)
              Blank()
              Text('×')
                .fontSize(20)
                .fontColor(this.colors.muted)
                .width(36)
                .height(36)
                .textAlign(TextAlign.Center)
                .borderRadius(8)
                .onClick(() => {
                  triggerLightTap();
                  this.onClose();
                })
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)

            Row({ space: 8 }) {
              TextInput({ text: this.searchText, placeholder: '搜索历史对话...' })
                .layoutWeight(1)
                .height(38)
                .fontSize(13.5)
                .fontColor(this.colors.fg)
                .placeholderColor(this.colors.faint)
                .backgroundColor(this.colors.surface)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.border })
                .padding({ left: 10, right: 10 })
                .onChange((val: string) => {
                  this.searchText = val;
                  this.onSearchQuery(val);
                })

              Text('+')
                .fontSize(20)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.primaryFg)
                .width(38)
                .height(38)
                .textAlign(TextAlign.Center)
                .backgroundColor(this.colors.primary)
                .borderRadius(8)
                .onClick(() => {
                  triggerLightTap();
                  this.onNewSession();
                  this.onClose();
                })
            }
            .width('100%')
          }
          .width('100%')
          .padding({
            left: 12,
            right: 12,
            top: this.topInsetVp + 10,
            bottom: 10
          })

          // 2. Cached Project-Grouped Session List
          Scroll() {
            Column({ space: 10 }) {
              if (this.cachedGroups.length === 0) {
                Column({ space: 6 }) {
                  Text(this.searchText.trim().length > 0 ? '未找到匹配对话' : '暂无历史对话')
                    .fontSize(13)
                    .fontColor(this.colors.faint)
                  Text('点击右上角 + 开启新对话')
                    .fontSize(11.5)
                    .fontColor(this.colors.faint)
                }
                .width('100%')
                .padding({ top: 44, bottom: 24 })
                .alignItems(HorizontalAlign.Center)
              } else {
                ForEach(this.cachedGroups, (group: DrawerSessionGroup) => {
                  Column({ space: 2 }) {
                    Row({ space: 6 }) {
                      Text(this.isGroupCollapsed(group.key) ? '▸' : '▾')
                        .fontSize(11)
                        .fontColor(this.colors.faint)
                      if (group.dotColor.length > 0) {
                        Circle()
                          .width(6)
                          .height(6)
                          .fill(group.dotColor)
                      }
                      Text(group.title)
                        .fontSize(12)
                        .fontWeight(FontWeight.Medium)
                        .fontColor(this.colors.faint)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .layoutWeight(1)
                      Text(group.sessions.length.toString())
                        .fontSize(11)
                        .fontColor(this.colors.faint)
                    }
                    .width('100%')
                    .height(32)
                    .padding({ left: 8, right: 8 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      this.toggleGroup(group.key);
                    })

                    if (!this.isGroupCollapsed(group.key)) {
                      ForEach(group.sessions, (session: SessionMeta) => {
                        this.SessionRowBuilder(session)
                      }, (session: SessionMeta) => session.id + '_' + session.updatedAt.toString() + '_' + session.title + '_' + session.runState + '_' + (session.pinned ? '1' : '0'))
                    }
                  }
                  .width('100%')
                }, (group: DrawerSessionGroup) => group.key + '_' + group.sessions.length.toString() + '_' + (group.sessions.length > 0 ? group.sessions[0].id : ''))
              }

              if (this.searchText.trim().length === 0 && (this.hasMoreSessions || this.loadingMoreSessions)) {
                Row({ space: 6 }) {
                  if (this.loadingMoreSessions) {
                    LoadingProgress()
                      .width(14)
                      .height(14)
                      .color(this.colors.accent)
                    Text('正在加载更多对话...')
                      .fontSize(12.5)
                      .fontColor(this.colors.faint)
                  } else {
                    Text('加载更多历史对话')
                      .fontSize(12.5)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(this.colors.accent)
                  }
                }
                .width('100%')
                .height(38)
                .justifyContent(FlexAlign.Center)
                .alignItems(VerticalAlign.Center)
                .borderRadius(8)
                .backgroundColor(this.colors.surface)
                .border({ width: 1, color: this.colors.border })
                .margin({ top: 4 })
                .onClick(() => {
                  if (this.hasMoreSessions && !this.loadingMoreSessions) {
                    triggerLightTap();
                    this.onLoadMoreSessions();
                  }
                })
              }
            }
            .width('100%')
            .padding({ left: 8, right: 8, bottom: 16 })
          }
          .layoutWeight(1)
          .width('100%')
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
          .onScrollEdge((side: Edge) => {
            if (
              side === Edge.Bottom &&
              this.searchText.trim().length === 0 &&
              this.hasMoreSessions &&
              !this.loadingMoreSessions
            ) {
              this.onLoadMoreSessions();
            }
          })

          // 3. Fixed Bottom User Card + Friendly Status + Quick Shortcuts
          Column({ space: 10 }) {
            Row({ space: 10 }) {
              Stack({ alignContent: Alignment.Center }) {
                Circle()
                  .width(36)
                  .height(36)
                  .fill(this.colors.accentSoft)
                  .stroke(this.colors.border)
                  .strokeWidth(1)
                Text(this.getUserInitial())
                  .fontSize(14)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.colors.accent)
              }
              .width(36)
              .height(36)

              Column({ space: 2 }) {
                Row({ space: 6 }) {
                  Text(this.userDisplayName.length > 0 ? this.userDisplayName : '从简用户')
                    .fontSize(13.5)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(this.colors.fg)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .constraintSize({ maxWidth: 120 })
                  Row({ space: 4 }) {
                    Circle()
                      .width(6.5)
                      .height(6.5)
                      .fill(this.getConnDotColor())
                    Text(this.getConnStatusText())
                      .fontSize(11)
                      .fontColor(this.colors.faint)
                  }
                  .alignItems(VerticalAlign.Center)
                }
                .alignItems(VerticalAlign.Center)

                Text('积分 ' + (this.userCredits.length > 0 ? this.userCredits : '0.00'))
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                  .maxLines(1)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)

            Row({ space: 8 }) {
              Text('工作台')
                .layoutWeight(1)
                .height(36)
                .textAlign(TextAlign.Center)
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .backgroundColor(this.colors.surface)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.border })
                .onClick(() => {
                  triggerLightTap();
                  this.onClose();
                  this.onOpenWorkbench();
                })

              Text('设置')
                .layoutWeight(1)
                .height(36)
                .textAlign(TextAlign.Center)
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .backgroundColor(this.colors.surface)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.border })
                .onClick(() => {
                  triggerLightTap();
                  this.onClose();
                  this.onOpenSettings();
                })
            }
            .width('100%')
          }
          .width('100%')
          .padding({
            left: 12,
            right: 12,
            top: 12,
            bottom: this.bottomInsetVp + 12
          })
          .backgroundColor(this.colors.sidebar)
          .border({ width: { top: 1 }, color: this.colors.border })
        }
        .width('100%')
        .height('100%')

        this.ActionSheetBuilder()
        this.RenameModalBuilder()
        this.DeleteModalBuilder()
      }
      .width(304)
      .constraintSize({ maxWidth: '82%' })
      .height('100%')
      .backgroundColor(this.colors.sidebar)
      .border({ width: { right: 1 }, color: this.colors.border })
      .translate({ x: this.getPanelTranslateX() })
      .animation(this.getDrawerAnimParam())
      .gesture(
        PanGesture({ direction: PanDirection.Horizontal, distance: 10 })
          .onActionStart(() => {
            if (this.visible && !this.hasActiveModal()) {
              this.isDragging = true;
            }
          })
          .onActionUpdate((event: GestureEvent) => {
            if (!this.isDragging || !this.visible) {
              return;
            }
            let dx: number = event.offsetX;
            if (dx > 0) {
              dx = 0;
            }
            if (dx < -304) {
              dx = -304;
            }
            this.dragOffsetX = dx;
          })
          .onActionEnd(() => {
            if (!this.isDragging) {
              return;
            }
            const shouldClose: boolean = this.dragOffsetX < -88;
            this.isDragging = false;
            this.dragOffsetX = 0;
            if (shouldClose) {
              triggerLightTap();
              this.closeAllModals();
              this.onClose();
            }
          })
          .onActionCancel(() => {
            this.isDragging = false;
            this.dragOffsetX = 0;
          })
      )
    }
    .width('100%')
    .height('100%')
    .hitTestBehavior(this.visible ? HitTestMode.Default : HitTestMode.None)
  }
}
