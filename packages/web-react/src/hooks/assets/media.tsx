import { domainViews, viewSlot } from "../domainViews";

export { useFreshSignedUrl, useSignedDownload, useSignedSrc } from "../useSignedMedia";

// Keep the actual product entry points owned by chat. Other domains only need
// the signed previews; loading a preview must not load the entire timeline.
export const SignedImg = viewSlot(async () => (await domainViews().media()).SignedImg);
export const SignedVideo = viewSlot(async () => (await domainViews().media()).SignedVideo);
export const SignedAudio = viewSlot(async () => (await domainViews().media()).SignedAudio);
export const ZoomableImage = viewSlot(async () => (await domainViews().media()).ZoomableImage);
