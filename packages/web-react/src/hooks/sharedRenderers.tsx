import type { ComponentProps } from "react";
import { domainViews, viewSlot, type DomainViewLoaders } from "./domainViews";

export function Markdown(props: ComponentProps<DomainViewLoaders["Markdown"]>) {
  const Renderer = domainViews().Markdown;
  return <Renderer {...props} />;
}

export const ToolCardSlot = viewSlot(async () => (await domainViews().toolCard()).ToolCardSlot);
export const MessageList = viewSlot(async () => (await domainViews().messages()).MessageList);
export const LiveBrowserStage = viewSlot(async () => (await domainViews().liveBrowser()).LiveBrowserStage);
export const MediaThumb = viewSlot(async () => (await domainViews().studioMedia()).MediaThumb);
