// Keep existing callers on the canonical implementation.
export {
  IMAGE_EDIT_PRICE_CREDITS, normalizeImageEditSource, orientedImageDimensions, normalizeImageEditMask,
  type ImageEditJob, selectionBox, enforceMinSelectionBox, type OutpaintAspect, isOutpaintAspect,
  outpaintTargetDimensions, prepareImageOutpaint, compositeImageOutpaint, prepareImageEdit,
  compositeImageEdit,
} from './media/imageProcessing.js'
