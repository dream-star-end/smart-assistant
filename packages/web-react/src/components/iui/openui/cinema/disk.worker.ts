import { diskPixels } from "./diskPixels";
import type { DiskJob } from "./diskColor";

self.onmessage = ({ data }: MessageEvent<DiskJob>) => {
  try {
    const pixels = diskPixels(data).buffer;
    self.postMessage(pixels, { transfer: [pixels] });
  } catch {
    self.postMessage(null);
  }
};
