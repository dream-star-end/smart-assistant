import { SessionMeta } from '../model/Models';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class DrawerSessionGroup {
  key: string = '';
  title: string = '';
  sessions: SessionMeta[] = [];
}

class DrawerFlatRow {
  kind: string = 'session'; // 'header' | 'session'
  key: string = '';
  headerTitle: string = '';
  isFirstGroup: boolean = false;
  session: SessionMeta | null = null;
}

class DrawerRowDataSource implements IDataSource {
  private items: DrawerFlatRow[] = [];
  private listeners: DataChangeListener[] = [];

  totalCount(): number {
    return this.items.length;
  }

  getData(index: number): DrawerFlatRow {
    return this.items[index];
  }

  registerDataChangeListener(listener: DataChangeListener): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] === listener) {
        return;
      }
    }
    this.listeners.push(listener);
  }

  unregisterDataChangeListener(listener: DataChangeListener): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] === listener) {
        this.listeners.splice(i, 1);
        return;
      }
    }
  }

  replaceAll(next: DrawerFlatRow[]): void {
    this.items = next;
    for (let i: number = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataReloaded();
    }
  }
}

@Component
export struct SidebarDrawer {
  @Prop @Watch('onVisibleChanged') visible: boolean = false;
  @Prop @Watch('onInputsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop @Watch('onInputsChanged') sessions: SessionMeta[] = [];
  @Prop activeSessionId: string = '';
  @Prop pendingCount: number = 0;
  @Prop userDisplayName: string = '从简用户';
  @Prop userEmail: string = '';
  @Prop hasMoreSessions: boolean = false;
  @Prop loadingMoreSessions: boolean = false;
  @Prop @Watch('onInputsChanged') isRemoteSearchResult: boolean = false;

  onClose: () => void = () => {};
  onNewSession: () => void = () => {};
  onSelectSession: (session: SessionMeta) => void = () => {};
  onSearchQuery: (query: string) => void = () => {};
  onRenameSession: (session: SessionMeta, newTitle: string) => void = () => {};
  onTogglePinSession: (session: SessionMeta) => void = () => {};
  onDeleteSession: (session: SessionMeta) => void = () => {};
  onLoadMoreSessions: () => void = () => {};
  onOpenReminders: () => void = () => {};
  onOpenExplore: () => void = () => {};
  onOpenSettings: () => void = () => {};

  @State @Watch('onInputsChanged') searchText: string = '';
  @State hasVisibleRows: boolean = false;
  @State menuSession: SessionMeta | null = null;
  @State renameDialogSession: SessionMeta | null = null;
  @State renameDraft: string = '';
  @State deleteConfirmSession: SessionMeta | null = null;

  @State dragOffsetX: number = 0;
  @State isDragging: boolean = false;

  private rowDataSource: DrawerRowDataSource = new DrawerRowDataSource();
  private groupsDirty: boolean = true;

  aboutToAppear(): void {
    if (this.visible) {
      this.rebuildGroups();
    } else {
      this.groupsDirty = true;
    }
  }

  onVisibleChanged(): void {
    this.dragOffsetX = 0;
    this.isDragging = false;
    if (!this.visible) {
      this.closeAllModals();
    } else if (this.groupsDirty) {
      this.rebuildGroups();
    }
  }

  onInputsChanged(): void {
    if (!this.visible) {
      this.groupsDirty = true;
      return;
    }
    this.rebuildGroups();
  }

  rebuildGroups(): void {
    this.groupsDirty = false;
    const groups: DrawerSessionGroup[] = this.buildSessionGroups();
    const flat: DrawerFlatRow[] = [];
    for (let gIdx: number = 0; gIdx < groups.length; gIdx++) {
      const grp: DrawerSessionGroup = groups[gIdx];
      const hdr: DrawerFlatRow = new DrawerFlatRow();
      hdr.kind = 'header';
      hdr.key = 'hdr_' + grp.key + '_' + grp.title;
      hdr.headerTitle = grp.title;
      hdr.isFirstGroup = gIdx === 0;
      flat.push(hdr);
      for (let sIdx: number = 0; sIdx < grp.sessions.length; sIdx++) {
        const s: SessionMeta = grp.sessions[sIdx];
        const row: DrawerFlatRow = new DrawerFlatRow();
        row.kind = 'session';
        row.key = s.id + '_' + s.updatedAt.toString() + '_' + s.title + '_' + s.runState + '_' + (s.pinned ? '1' : '0') + '_' + (s.unread ? 'u' : 'r');
        row.session = s;
        flat.push(row);
      }
    }
    this.hasVisibleRows = flat.length > 0;
    this.rowDataSource.replaceAll(flat);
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

  private getSessionTimestampMs(s: SessionMeta): number {
    const raw: number = s.lastAt > 0 ? s.lastAt : (s.updatedAt > 0 ? s.updatedAt : s.createdAt);
    if (raw <= 0) {
      return 0;
    }
    return raw < 10000000000 ? raw * 1000 : raw;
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
        searchGroup.title = '搜索结果';
        searchGroup.sessions = filtered;
        groups.push(searchGroup);
      }
      return groups;
    }

    const nowDate: Date = new Date();
    const startOfToday: number = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate()
    ).getTime();
    const sevenDaysAgo: number = startOfToday - 6 * 24 * 60 * 60 * 1000;

    const pinnedList: SessionMeta[] = [];
    const todayList: SessionMeta[] = [];
    const weekList: SessionMeta[] = [];
    const earlierList: SessionMeta[] = [];

    for (let i: number = 0; i < filtered.length; i++) {
      const item: SessionMeta = filtered[i];
      if (item.pinned) {
        pinnedList.push(item);
      } else {
        const tsMs: number = this.getSessionTimestampMs(item);
        if (tsMs >= startOfToday || tsMs === 0) {
          todayList.push(item);
        } else if (tsMs >= sevenDaysAgo) {
          weekList.push(item);
        } else {
          earlierList.push(item);
        }
      }
    }

    if (pinnedList.length > 0) {
      const g: DrawerSessionGroup = new DrawerSessionGroup();
      g.key = '__pinned__';
      g.title = '置顶';
      g.sessions = pinnedList;
      groups.push(g);
    }
    if (todayList.length > 0) {
      const g: DrawerSessionGroup = new DrawerSessionGroup();
      g.key = '__today__';
      g.title = '今天';
      g.sessions = todayList;
      groups.push(g);
    }
    if (weekList.length > 0) {
      const g: DrawerSessionGroup = new DrawerSessionGroup();
      g.key = '__week__';
      g.title = '近 7 天';
      g.sessions = weekList;
      groups.push(g);
    }
    if (earlierList.length > 0) {
      const g: DrawerSessionGroup = new DrawerSessionGroup();
      g.key = '__earlier__';
      g.title = '更早';
      g.sessions = earlierList;
      groups.push(g);
    }

    return groups;
  }

  private getSessionTitle(s: SessionMeta): string {
    const trimmed: string = s.title.trim();
    return trimmed.length > 0 ? trimmed : '新对话';
  }

  private hasIndicatorDot(s: SessionMeta): boolean {
    return s.runState === 'running' || s.unread;
  }

  private getUserInitial(): string {
    const source: string = this.userDisplayName.trim().length > 0
      ? this.userDisplayName.trim()
      : (this.userEmail.trim().length > 0 ? this.userEmail.trim() : '简');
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
      if (this.hasIndicatorDot(item)) {
        Circle()
          .width(6)
          .height(6)
          .fill(this.colors.accent)
      }

      Text(this.getSessionTitle(item))
        .fontSize(14)
        .fontWeight(item.id === this.activeSessionId ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)

      if (item.id === this.activeSessionId) {
        Text('···')
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.faint)
          .width(26)
          .height(30)
          .textAlign(TextAlign.Center)
          .borderRadius(6)
          .onClick(() => {
            this.openSessionMenu(item);
          })
      }
    }
    .width('100%')
    .height(42)
    .padding({ left: 10, right: 6 })
    .borderRadius(9)
    .backgroundColor(item.id === this.activeSessionId ? this.colors.sidebarActive : Color.Transparent)
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      triggerLightTap();
      this.onSelectSession(item);
      this.onClose();
    })
    .gesture(
      LongPressGesture({ repeat: false, duration: 420 })
        .onAction(() => {
          this.openSessionMenu(item);
        })
    )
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

      Column({ space: 8 }) {
        Text(this.getSessionTitle(target))
          .fontSize(13.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .padding({ left: 8, right: 8, top: 4, bottom: 6 })
          .width('100%')

        Text(target.pinned ? '取消置顶' : '置顶对话')
          .width('100%')
          .height(46)
          .fontSize(15)
          .fontColor(this.colors.fg)
          .padding({ left: 14, right: 14 })
          .borderRadius(12)
          .backgroundColor(this.colors.bg)
          .onClick(() => {
            triggerLightTap();
            this.menuSession = null;
            this.onTogglePinSession(target);
          })

        Text('重命名')
          .width('100%')
          .height(46)
          .fontSize(15)
          .fontColor(this.colors.fg)
          .padding({ left: 14, right: 14 })
          .borderRadius(12)
          .backgroundColor(this.colors.bg)
          .onClick(() => {
            this.startRename(target);
          })

        Text('删除对话')
          .width('100%')
          .height(46)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.danger)
          .padding({ left: 14, right: 14 })
          .borderRadius(12)
          .backgroundColor(this.colors.dangerSoft)
          .onClick(() => {
            this.startDelete(target);
          })

        Text('取消')
          .width('100%')
          .height(44)
          .textAlign(TextAlign.Center)
          .fontSize(14.5)
          .fontColor(this.colors.muted)
          .margin({ top: 2 })
          .onClick(() => {
            this.menuSession = null;
          })
      }
      .width('100%')
      .padding({
        left: 16,
        right: 16,
        top: 14,
        bottom: this.bottomInsetVp + 14
      })
      .backgroundColor(this.colors.elevated)
      .borderRadius({ topLeft: 20, topRight: 20, bottomLeft: 0, bottomRight: 0 })
      .border({ width: { top: 0.5 }, color: this.colors.border })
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
            .fontSize(16.5)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')

          TextInput({ text: this.renameDraft, placeholder: '输入新标题' })
            .width('100%')
            .height(44)
            .fontSize(14.5)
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
              .height(42)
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
              .height(42)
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
        .width('82%')
        .constraintSize({ maxWidth: 320 })
        .padding(18)
        .backgroundColor(this.colors.elevated)
        .borderRadius(18)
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
          .fontSize(16.5)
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
            .height(42)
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
            .height(42)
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
      .width('82%')
      .constraintSize({ maxWidth: 320 })
      .padding(18)
      .backgroundColor(this.colors.elevated)
      .borderRadius(18)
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
      Column() {
        // 1. Clean Top Search Bar + New Chat Button
        Row({ space: 8 }) {
          Row({ space: 6 }) {
            Image($r('app.media.ic_nav_search'))
              .width(16)
              .height(16)
              .fillColor(this.colors.faint)

            TextInput({ text: this.searchText, placeholder: '搜索历史对话' })
              .layoutWeight(1)
              .height(38)
              .fontSize(13.5)
              .fontColor(this.colors.fg)
              .placeholderColor(this.colors.faint)
              .backgroundColor(Color.Transparent)
              .padding({ left: 2, right: 4 })
              .onChange((val: string) => {
                this.searchText = val;
                this.onSearchQuery(val);
              })
          }
          .layoutWeight(1)
          .height(38)
          .padding({ left: 10, right: 6 })
          .backgroundColor(this.colors.surface)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.border })
          .alignItems(VerticalAlign.Center)

          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_new_chat'))
              .width(18)
              .height(18)
              .fillColor(this.colors.primaryFg)
          }
          .width(38)
          .height(38)
          .backgroundColor(this.colors.primary)
          .borderRadius(10)
          .onClick(() => {
            triggerLightTap();
            this.onNewSession();
            this.onClose();
          })
        }
        .width('100%')
        .padding({
          left: 12,
          right: 12,
          top: this.topInsetVp + 12,
          bottom: 10
        })
        .alignItems(VerticalAlign.Center)

        // 2. Single-line History Session List (Pinned + Time Groups, LazyForEach virtualized)
        if (!this.hasVisibleRows) {
          Scroll() {
            Column({ space: 6 }) {
              Text(this.searchText.trim().length > 0 ? '未找到匹配对话' : '暂无历史对话')
                .fontSize(13.5)
                .fontColor(this.colors.faint)
              Text('点右上角新建对话')
                .fontSize(12)
                .fontColor(this.colors.faint)
            }
            .width('100%')
            .padding({ left: 8, right: 8, top: 48, bottom: 24 })
            .alignItems(HorizontalAlign.Center)
          }
          .layoutWeight(1)
          .width('100%')
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
        } else {
          List({ space: 2 }) {
            LazyForEach(this.rowDataSource, (row: DrawerFlatRow) => {
              ListItem() {
                if (row.kind === 'header') {
                  Text(row.headerTitle)
                    .fontSize(11.5)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(this.colors.faint)
                    .width('100%')
                    .padding({ left: 10, right: 10, top: row.isFirstGroup ? 2 : 12, bottom: 4 })
                } else if (row.session !== null) {
                  this.SessionRowBuilder(row.session)
                }
              }
              .width('100%')
            }, (row: DrawerFlatRow) => row.key)

            if (this.searchText.trim().length === 0 && (this.hasMoreSessions || this.loadingMoreSessions)) {
              ListItem() {
                Row({ space: 6 }) {
                  if (this.loadingMoreSessions) {
                    LoadingProgress()
                      .width(14)
                      .height(14)
                      .color(this.colors.accent)
                    Text('正在加载更多...')
                      .fontSize(12.5)
                      .fontColor(this.colors.faint)
                  } else {
                    Text('加载更多对话')
                      .fontSize(12.5)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(this.colors.accent)
                  }
                }
                .width('100%')
                .height(38)
                .justifyContent(FlexAlign.Center)
                .alignItems(VerticalAlign.Center)
                .borderRadius(9)
                .backgroundColor(this.colors.surface)
                .border({ width: 1, color: this.colors.border })
                .margin({ top: 10 })
                .onClick(() => {
                  if (this.hasMoreSessions && !this.loadingMoreSessions) {
                    triggerLightTap();
                    this.onLoadMoreSessions();
                  }
                })
              }
              .width('100%')
            }
          }
          .cachedCount(8)
          .layoutWeight(1)
          .width('100%')
          .padding({ left: 8, right: 8, bottom: 16 })
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
          .onReachEnd(() => {
            if (
              this.searchText.trim().length === 0 &&
              this.hasMoreSessions &&
              !this.loadingMoreSessions
            ) {
              this.onLoadMoreSessions();
            }
          })
        }

        // 3. Fixed Bottom Section (Strictly 3 items: Reminders, Explore, Account -> Settings)
        Column({ space: 2 }) {
          // Item 1: 待确认与提醒
          Row({ space: 10 }) {
            Image($r('app.media.ic_nav_bell'))
              .width(19)
              .height(19)
              .fillColor(this.colors.muted)
            Text('待确认与提醒')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .layoutWeight(1)
            if (this.pendingCount > 0) {
              Text(this.pendingCount > 99 ? '99+' : this.pendingCount.toString())
                .fontSize(11)
                .fontWeight(FontWeight.Bold)
                .fontColor('#FFFFFF')
                .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                .borderRadius(999)
                .backgroundColor(this.colors.warning)
            }
          }
          .width('100%')
          .height(44)
          .padding({ left: 10, right: 10 })
          .borderRadius(10)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            triggerLightTap();
            this.onClose();
            this.onOpenReminders();
          })

          // Item 2: 探索
          Row({ space: 10 }) {
            Image($r('app.media.ic_nav_compass'))
              .width(19)
              .height(19)
              .fillColor(this.colors.muted)
            Text('探索')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .layoutWeight(1)
          }
          .width('100%')
          .height(44)
          .padding({ left: 10, right: 10 })
          .borderRadius(10)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            triggerLightTap();
            this.onClose();
            this.onOpenExplore();
          })

          Divider()
            .strokeWidth(0.5)
            .color(this.colors.border)
            .margin({ top: 4, bottom: 4, left: 6, right: 6 })

          // Item 3: Account Row -> Settings
          Row({ space: 10 }) {
            Stack({ alignContent: Alignment.Center }) {
              Circle()
                .width(34)
                .height(34)
                .fill(this.colors.accentSoft)
                .stroke(this.colors.border)
                .strokeWidth(1)
              Text(this.getUserInitial())
                .fontSize(14)
                .fontWeight(FontWeight.Bold)
                .fontColor(this.colors.accent)
            }
            .width(34)
            .height(34)

            Text(this.userDisplayName.length > 0 ? this.userDisplayName : '从简用户')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)

            Image($r('app.media.ic_nav_settings'))
              .width(19)
              .height(19)
              .fillColor(this.colors.muted)
          }
          .width('100%')
          .height(48)
          .padding({ left: 8, right: 10 })
          .borderRadius(10)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            triggerLightTap();
            this.onClose();
            this.onOpenSettings();
          })
        }
        .width('100%')
        .padding({
          left: 8,
          right: 8,
          top: 8,
          bottom: this.bottomInsetVp + 10
        })
        .backgroundColor(this.colors.sidebar)
        .border({ width: { top: 0.5 }, color: this.colors.border })
      }
      .width(304)
      .constraintSize({ maxWidth: '82%' })
      .height('100%')
      .backgroundColor(this.colors.sidebar)
      .border({ width: { right: 0.5 }, color: this.colors.border })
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

      // Full-screen Modals (centered properly across full viewport)
      this.ActionSheetBuilder()
      this.RenameModalBuilder()
      this.DeleteModalBuilder()
    }
    .width('100%')
    .height('100%')
    .hitTestBehavior(this.visible ? HitTestMode.Default : HitTestMode.None)
  }
}
