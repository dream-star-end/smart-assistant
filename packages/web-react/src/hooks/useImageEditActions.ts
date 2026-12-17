/**
 * 图片编辑动作 context —— **图片编辑入口的单一权威**。
 *
 * 注入哲学同 ToolCardActions / ChatInteraction：**有 provider 才可用，无则降级**。
 * 由 App（provider 侧）注入；consumer 侧统一从这里取：
 *   - `submitImageEdit`：编辑/调整大小两态提交 → App 统一 handler 泛化 → send() →
 *     乐观 user 行 + 生成占位卡。**其存在与否 = 「当前是否可编辑图片」的唯一判定**
 *     (image2 开放 + 当前模型是 GPT 引擎时才注入)，聊天缩略图「编辑」浮钮、全屏查看器
 *     底部编辑/调整大小动作都据此显隐/禁用,不再各自平行判定。
 *   - `submitImageComment`：评论模式提交 → **普通模型 turn**(media=原图 + 百分比坐标文本),
 *     由 GPT 看图+坐标调它自己的原生 imagegen 精确修改。与 submitImageEdit 同门控(image2/
 *     GPT 引擎),不再客户端合成 mask/guide,故不走 annotated 帧。
 *   - `annotate`：为一张**本地/对话框附件图**打开精确圈选编辑器(composer 用)。与
 *     submitImageEdit 同源(同一 image2 门控),消除此前 composer `onAnnotateImage` prop
 *     与聊天图 MediaSignProvider.onAnnotate 两套平行机制。
 *   - `annotateUnavailableReason`：不可编辑时给禁用 UI 的人类可读原因(模型门控文案)。
 */
import { createContext, useContext } from "react";
import type { ImageEditSubmit, ImageCommentSubmit } from "../lib/imageViewerUtils";

export type ImageEditActions = {
  /**
   * 编辑/调整大小提交 → 进主对话生成（乐观 user 行 + 生成占位卡）。
   * 存在与否即「当前可否编辑图片」的单一判定（image2 门控），消费方据此显隐/禁用编辑入口。
   */
  submitImageEdit?: (value: ImageEditSubmit) => void | Promise<void>;
  /**
   * 评论模式提交 → **普通模型 turn**(media 原图 + 百分比坐标文本),而非 annotated 三件套。
   * 与 submitImageEdit 同门控(image2 开放 + GPT 引擎);存在与否 = 评论动作可否用。
   */
  submitImageComment?: (value: ImageCommentSubmit) => void | Promise<void>;
  /** 为一张本地/对话框附件图打开精确圈选编辑器（composer 用；与 submitImageEdit 同门控）。 */
  annotate?: (source: { url: string; name?: string }) => void;
  /** 不可编辑时的人类可读原因（模型门控文案），供禁用入口的 title/tooltip 使用。 */
  annotateUnavailableReason?: string;
};

export const ImageEditActionsContext = createContext<ImageEditActions>({});

export function useImageEditActions(): ImageEditActions {
  return useContext(ImageEditActionsContext);
}
