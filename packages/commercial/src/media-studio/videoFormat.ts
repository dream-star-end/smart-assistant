export const VIDEO_FPS = [24, 25, 30, 50, 60] as const
export type VideoFps = (typeof VIDEO_FPS)[number]

export function isVideoFps(value: unknown): value is VideoFps {
  return VIDEO_FPS.some(fps => fps === value)
}

// Include the common 2560×1080 and 3440×1440 variants marketed as 21:9.
const VIDEO_ASPECTS = [
  [16, 9], [9, 16], [1, 1], [4, 5], [3, 4], [4, 3], [21, 9], [64, 27], [43, 18],
] as const

export function isVideoCanvas(width: number, height: number): boolean {
  if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 64 ||
      width % 2 !== 0 || height % 2 !== 0) return false
  // Apply the same 4K bound in either orientation (including 2160×3840).
  if (Math.max(width, height) > 3840 || Math.min(width, height) > 2160) return false
  return VIDEO_ASPECTS.some(([w, h]) => width * h === height * w)
}
