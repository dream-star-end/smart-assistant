import { isModalShellMode } from './shell-mode.mjs'

function toPixel(value) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

// getContentBounds() already excludes OS chrome. No client-side title row.
// A hidden shell never owns a hit target, not even at the top of the product.
export function calculateViewBounds({ width, height } = {}, { shellMode } = {}) {
  const area = { x: 0, y: 0, width: toPixel(width), height: toPixel(height) }
  return {
    product: area,
    shell: { ...area, height: isModalShellMode(shellMode) ? area.height : 0 },
  }
}
