import { MediaAttachment } from '../model/Models';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';
import { isImageAttachment } from './ChatUiCardParser';

@Component
export struct ChatComposerBar {
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop bottomInsetVp: number = 0;
  @Prop streaming: boolean = false;
  @Prop supportsDeepThinking: boolean = false;
  @Prop deepThinkingEnabled: boolean = false;
  @Prop pendingMedia: MediaAttachment[] = [];
  @Prop externalDraftText: string = '';
  @Prop @Watch('onExternalDraftTick') externalDraftTick: number = 0;

  onOpenAttach: () => void = () => {};
  onToggleDeepThinking: () => void = () => {};
  onRemovePendingMedia: (idx: number) => void = () => {};
  onSubmitDraft: (text: string) => void = () => {};
  onStopGeneration: () => void = () => {};

  @State draftText: string = '';

  onExternalDraftTick(): void {
    if (this.externalDraftTick > 0) {
      this.draftText = this.externalDraftText;
    }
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
    const textToSend: string = this.draftText.trim();
    this.draftText = '';
    this.onSubmitDraft(textToSend);
  }

  build() {
    Column() {
      // Optional .oc-composer-tray concave upper tray when attachments are staged
      Column({ space: 0 }) {
        if (this.pendingMedia.length > 0) {
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.pendingMedia, (att: MediaAttachment, idx: number) => {
                Row({ space: 6 }) {
                  Image(isImageAttachment(att)
                    ? $r('app.media.ic_nav_image')
                    : $r('app.media.ic_nav_file'))
                    .width(13)
                    .height(13)
                    .fillColor(this.colors.accent)
                  Text(att.filename.length > 0 ? att.filename : '附件')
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
                      this.onRemovePendingMedia(idx);
                    })
                }
                .padding({ left: 9, right: 8, top: 5, bottom: 5 })
                .backgroundColor(this.colors.surface)
                .borderRadius(9)
                .border({ width: 1, color: this.colors.border })
                .alignItems(VerticalAlign.Center)
              }, (att: MediaAttachment, idx: number) => 'pm_' + idx.toString() + '_' + att.filename + '_' + att.url)
            }
            .padding({ left: 10, right: 10, top: 6, bottom: 8 })
          }
          .width('100%')
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
        }

        // .oc-composer-dock: 22vp floating white dock (19vp when nested inside tray)
        Column({ space: 4 }) {
          TextArea({ text: this.draftText, placeholder: '给从简发消息…' })
            .width('100%')
            .constraintSize({ minHeight: 42, maxHeight: 118 })
            .fontSize(15)
            .fontColor(this.colors.fg)
            .placeholderColor(this.colors.faint)
            .caretColor(this.colors.accent)
            .backgroundColor(Color.Transparent)
            .padding({ left: 14, right: 14, top: 10, bottom: 2 })
            .onChange((val: string) => {
              this.draftText = val;
            })

          Row({ space: 7 }) {
            // Left: 32vp circular '+' attachment tool button (.oc-circle-tool-btn)
            Stack({ alignContent: Alignment.Center }) {
              Image($r('app.media.ic_nav_plus'))
                .width(16)
                .height(16)
                .fillColor(this.colors.muted)
            }
            .width(32)
            .height(32)
            .borderRadius(16)
            .backgroundColor(this.colors.surface)
            .border({ width: 1, color: this.colors.border })
            .onClick(() => {
              this.onOpenAttach();
            })

            Blank()

            // Right: Deep Thinking capsule ONLY when selected model supportedEfforts is non-empty
            if (this.supportsDeepThinking) {
              Row({ space: 5 }) {
                Image($r('app.media.ic_nav_spark'))
                  .width(13.5)
                  .height(13.5)
                  .fillColor(this.deepThinkingEnabled ? this.colors.accent : this.colors.muted)
                Text('深度思考')
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.deepThinkingEnabled ? this.colors.accent : this.colors.muted)
              }
              .height(32)
              .padding({ left: 10, right: 11 })
              .borderRadius(999)
              .backgroundColor(this.deepThinkingEnabled ? this.colors.accentSoft : this.colors.hover)
              .border({
                width: 1,
                color: this.deepThinkingEnabled ? this.colors.accent : Color.Transparent
              })
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.onToggleDeepThinking();
              })
            }

            // Far right: 32vp circular Send / Stop button (.oc-send-circle-btn)
            Stack({ alignContent: Alignment.Center }) {
              if (this.streaming) {
                Image($r('app.media.ic_nav_stop'))
                  .width(13)
                  .height(13)
                  .fillColor(this.colors.primaryFg)
              } else {
                Image($r('app.media.ic_nav_send'))
                  .width(16)
                  .height(16)
                  .fillColor(this.canSendNow() ? this.colors.primaryFg : this.colors.faint)
              }
            }
            .width(32)
            .height(32)
            .borderRadius(16)
            .backgroundColor(this.streaming || this.canSendNow() ? this.colors.primary : this.colors.skeleton)
            .onClick(() => {
              this.handlePrimaryAction();
            })
          }
          .width('100%')
          .height(42)
          .padding({ left: 10, right: 10, bottom: 6 })
          .alignItems(VerticalAlign.Center)
        }
        .width('100%')
        .backgroundColor(this.colors.surface)
        .borderRadius(this.pendingMedia.length > 0 ? 19 : 22)
        .border({ width: 1, color: this.colors.border })
        .shadow({
          radius: this.colors.dark ? 18 : 22,
          color: this.colors.shadowPop,
          offsetX: 0,
          offsetY: this.colors.dark ? 6 : 4
        })
      }
      .width('100%')
      .constraintSize({ maxWidth: 768 })
      .padding(this.pendingMedia.length > 0 ? 4 : 0)
      .backgroundColor(this.pendingMedia.length > 0 ? this.colors.trayBg : Color.Transparent)
      .borderRadius(this.pendingMedia.length > 0 ? 23 : 0)
      .border({
        width: this.pendingMedia.length > 0 ? 1 : 0,
        color: this.pendingMedia.length > 0 ? this.colors.border : Color.Transparent
      })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ left: 12, right: 12, bottom: this.bottomInsetVp + 10 })
  }
}

