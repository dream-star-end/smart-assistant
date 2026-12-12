import { ArrowUpRight, Eye } from "lucide-react";
import { useMemo, useState } from "react";
import {
  SITE_TEMPLATE_CATEGORIES,
  SITE_TEMPLATES,
  type SiteTemplateCategory,
  type SiteTemplateItem,
} from "../../lib/siteTemplates";
import { cn } from "../../lib/utils";
import { Button } from "../ui";

export interface SiteTemplateGalleryProps {
  onPreviewTemplate: (template: SiteTemplateItem) => void;
  onUseTemplate: (template: SiteTemplateItem) => void;
}

function TemplateCover({
  template,
  onPreview,
}: {
  template: SiteTemplateItem;
  onPreview: () => void;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const [bgHex, accentHex, inkHex] = template.palette;

  return (
    <button
      type="button"
      onClick={onPreview}
      aria-label={`实景预览：${template.title}`}
      className="group/cover relative block aspect-[16/10] w-full overflow-hidden border-b border-border/70 bg-bg text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {imgFailed ? (
        <div
          aria-hidden="true"
          className="flex h-full w-full flex-col justify-between p-4 transition-transform duration-500 ease-standard group-hover/cover:scale-[1.02]"
          style={{
            background: `linear-gradient(135deg, ${bgHex} 0%, ${accentHex} 58%, ${inkHex} 100%)`,
          }}
        >
          <div className="flex items-center gap-1.5">
            {template.palette.map((color) => (
              <span
                key={color}
                className="size-2.5 rounded-full ring-1 ring-white/40"
                style={{ backgroundColor: color }}
              />
            ))}
          </div>
          <div className="space-y-1">
            <span className="inline-block rounded-full bg-black/35 px-2.5 py-0.5 text-micro font-medium text-white backdrop-blur-sm">
              {template.styleLabel}
            </span>
            <p className="text-base font-semibold tracking-tight text-white drop-shadow-xs">
              {template.title}
            </p>
          </div>
        </div>
      ) : (
        <img
          src={template.coverPath}
          alt={`${template.title} 实景预览`}
          loading="lazy"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover object-top transition-transform duration-500 ease-standard group-hover/cover:scale-[1.02]"
        />
      )}

      {/* 顶部右侧磨砂分类胶囊 */}
      <span className="pointer-events-none absolute right-2.5 top-2.5 inline-flex items-center rounded-full border border-border/70 bg-elevated/85 px-2.5 py-0.5 text-micro font-medium text-fg shadow-2xs backdrop-blur-md">
        {template.tag}
      </span>

      {/* 底部柔和渐层与悬浮「实景预览」提示胶囊 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-end bg-gradient-to-t from-black/45 via-black/10 to-transparent px-3 pb-2.5 pt-8 opacity-90 transition-opacity duration-200 group-hover/cover:opacity-100"
      >
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-black/55 px-2.5 py-1 text-micro font-medium text-white shadow-xs backdrop-blur-md transition-transform duration-200 ease-standard group-hover/cover:-translate-y-0.5">
          <Eye size={12} aria-hidden="true" />
          <span>实景预览</span>
        </span>
      </div>
    </button>
  );
}

export function SiteTemplateGallery({
  onPreviewTemplate,
  onUseTemplate,
}: SiteTemplateGalleryProps) {
  const [category, setCategory] = useState<SiteTemplateCategory>("all");

  const categoryCounts = useMemo(() => {
    const counts: Record<SiteTemplateCategory, number> = {
      all: SITE_TEMPLATES.length,
      brand: 0,
      event: 0,
      workspace: 0,
    };
    for (const tpl of SITE_TEMPLATES) {
      counts[tpl.category] += 1;
    }
    return counts;
  }, []);

  const visibleTemplates = useMemo(
    () =>
      category === "all"
        ? SITE_TEMPLATES
        : SITE_TEMPLATES.filter((tpl) => tpl.category === category),
    [category],
  );

  return (
    <section aria-label="从模板开始" className="flex flex-col gap-4 pt-2">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-title font-semibold text-fg">从模板开始</h2>
          <p className="mt-0.5 text-caption text-muted">
            先逛真实成品效果，满意后一键做个同款
          </p>
        </div>

        <fieldset
          aria-label="模板分类筛选"
          className="oc-surface-recessed m-0 inline-flex flex-wrap items-center gap-0.5 self-start rounded-lg border-0 p-0.5 sm:self-auto"
        >
          {SITE_TEMPLATE_CATEGORIES.map((item) => {
            const active = category === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                data-testid={`site-template-category-${item.id}`}
                onClick={() => setCategory(item.id)}
                className={cn(
                  "oc-btn-tactile inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10",
                  active ? "oc-segmented-thumb font-medium text-fg" : "text-muted hover:text-fg",
                )}
              >
                <span>{item.label}</span>
                <span
                  className={cn(
                    "inline-flex min-w-4 items-center justify-center rounded-full px-1.5 py-px text-micro tabular-nums",
                    active ? "bg-hover text-fg" : "bg-transparent text-faint",
                  )}
                >
                  {categoryCounts[item.id]}
                </span>
              </button>
            );
          })}
        </fieldset>
      </div>

      <div
        data-testid="sites-templates-grid"
        className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3"
      >
        {visibleTemplates.map((tpl) => (
          <article
            key={tpl.id}
            data-testid={`site-template-${tpl.id}`}
            className="oc-surface-card oc-surface-card-hover group flex flex-col overflow-hidden rounded-2xl transition-all duration-200 ease-standard hover:-translate-y-0.5"
          >
            <TemplateCover template={tpl} onPreview={() => onPreviewTemplate(tpl)} />

            <div className="flex flex-1 flex-col justify-between gap-3 p-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="min-w-0 truncate text-section font-semibold text-fg">
                    {tpl.title}
                  </h3>
                  <div
                    title={tpl.styleLabel}
                    aria-label={`视觉配色：${tpl.styleLabel}`}
                    className="flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-bg/70 px-1.5 py-1"
                  >
                    {tpl.palette.map((hex) => (
                      <span
                        key={hex}
                        className="size-2.5 rounded-full ring-1 ring-black/10 dark:ring-white/15"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>

                <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                  {tpl.description}
                </p>

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {tpl.highlights.map((feature) => (
                    <span
                      key={feature}
                      className="rounded-md border border-border/60 bg-bg/65 px-2 py-0.5 text-micro text-muted"
                    >
                      {feature}
                    </span>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onPreviewTemplate(tpl)}
                  className="gap-1.5 px-3 text-caption"
                >
                  <Eye size={13} aria-hidden="true" />
                  <span>实景预览</span>
                </Button>

                <button
                  type="button"
                  onClick={() => onUseTemplate(tpl)}
                  className="oc-btn-tactile inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-caption font-medium text-accent transition-colors hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <span>做个同款</span>
                  <ArrowUpRight
                    size={13}
                    aria-hidden="true"
                    className="transition-transform duration-200 ease-standard group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                  />
                </button>
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
