import type { InboundMessage } from '@openclaude/protocol/framesTypes'

/** 调整大小目标比例（五枚举）——直接从 protocol imageEdit.targetAspect 派生，单一权威。 */
export type ImageEditTargetAspect = NonNullable<
  NonNullable<InboundMessage["content"]["imageEdit"]>["targetAspect"]
>;

/**
 * 图片编辑提交（App.submitImageEdit 的入参联合，实施计划 §4）。
 *  - 编辑（annotated）：源图 + mask + guide 三件套 → 走既有 annotated-edit 帧链路。
 *    `mode` 省略或 'edit' 都按 annotated 处理（现有 ImageAnnotationExport 无 mode，
 *    天然落此分支，向后兼容）。
 *  - 调整大小（resize / outpaint）：源图 + guide（无 mask）+ 目标比例 targetAspect。
 *  评论模式已改「普通模型 turn」(原图 media + 百分比坐标文本)走 submitImageComment，
 *  不再客户端合成 annotated 三件套,故此联合**不含**评论态。
 */
export type ImageEditSubmit =
  | {
      mode?: "edit";
      clientJobId: string;
      prompt: string;
      source: File;
      mask: File;
      guide: File;
      width: number;
      height: number;
    }
  | {
      mode: "resize";
      clientJobId: string;
      prompt: string;
      source: File;
      guide: File;
      width: number;
      height: number;
      /** 目标比例枚举（"16:9" | "4:3" | "9:16" | "3:4" | "1:1"，protocol 派生）。 */
      targetAspect: ImageEditTargetAspect;
    };

/**
 * 评论模式提交（App.submitImageComment 的入参，ChatGPT 同款「模型驱动精确修改」）。
 * 评论 = 一条**普通对话消息**:media=[原图(可见)] + text=固定前导 + 每锚点百分比坐标行。
 * 由 GPT 看图+坐标调它自己的原生 imagegen 完成精确修改,不再合成 mask/guide 走 imageEdit 帧。
 */
export type ImageCommentSubmit = {
  /** 已构建好的对话文本(前导+坐标行)。 */
  text: string;
  /** 可直接复用的持久图片引用(/api/media);为空则用 sourceFile 上传一次。 */
  reuseUrl?: string;
  /** reuseUrl 为空时携带的原图字节(App 侧 uploadMedia → /api/media)。 */
  sourceFile?: File;
};

export type ImageAspectRatio = ImageEditTargetAspect

// ── 共享图片合成基建(comment/resize 复用,与 ImageAnnotationEditor 同口径的降采样上限)。 ──
export const IMAGE_DISPLAY_MAX_SIDE = 1600
// limit-registered: web.image_viewer.max_decode_pixels
const MAX_PIXELS = 16_777_216 // 4096²,与编辑器一致

// 字节缓存和现签由调用方负责；解码失败和尺寸超限时立即释放临时 URL。
export async function decodeImageBlob(blob: Blob) {
  const objUrl = URL.createObjectURL(blob)
  const image = new Image()
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('图片解码失败'))
      image.src = objUrl
    })
  } catch (err) {
    URL.revokeObjectURL(objUrl)
    throw err
  }
  const naturalWidth = image.naturalWidth
  const naturalHeight = image.naturalHeight
  if (naturalWidth * naturalHeight > MAX_PIXELS) {
    URL.revokeObjectURL(objUrl)
    throw new Error('图片超过 1670 万像素，请先缩小后再处理')
  }
  return { blob, image, naturalWidth, naturalHeight, revoke: () => URL.revokeObjectURL(objUrl) }
}

/** 把解码后的 image 画到 DISPLAY_MAX_SIDE 内的展示画布(guide/mask 的基准尺寸)。 */
export function drawDisplayCanvas(
  image: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
): { canvas: HTMLCanvasElement; width: number; height: number } {
  const ratio = Math.min(1, IMAGE_DISPLAY_MAX_SIDE / Math.max(naturalWidth, naturalHeight))
  const width = Math.max(1, Math.round(naturalWidth * ratio))
  const height = Math.max(1, Math.round(naturalHeight * ratio))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器不支持图片处理')
  ctx.drawImage(image, 0, 0, width, height)
  return { canvas, width, height }
}

/** canvas → PNG File(guide/mask 上传件)。 */
export function canvasToPngFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(new File([blob], name, { type: 'image/png' })) : reject(new Error('图片快照创建失败'))),
      'image/png',
    )
  })
}

/** 与编辑器同款:clientJobId = 32 位无连字符 hex(帧校验 ^[0-9a-f]{32}$)。 */
export function newImageJobId(): string {
  return crypto.randomUUID().replaceAll('-', '')
}

export function deriveDownloadName(alt: string, signPath?: string | null): string {
  const fromPath = signPath ? signPath.split('/').pop() ?? '' : ''
  if (fromPath.includes('.')) return fromPath
  const base = (alt || '图片').trim() || '图片'
  return `${base}.png`
}
