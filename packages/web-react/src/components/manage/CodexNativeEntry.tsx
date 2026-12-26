import type { CodexNativeCatalog, CodexNativePlugin } from "@openclaude/protocol";
import { ArrowLeft, ChevronRight, RefreshCw, SearchX } from "lucide-react";
import { useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, IconButton, Input, ListSkeleton, Modal, Select, cardVariants } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { WorkspaceCatalogGrid } from "../ui/WorkspaceCatalogGrid";
import { WorkspaceCategoryPills } from "../ui/WorkspaceFilterBar";
import { CatalogCard, Connections, PluginDetail, SkillList } from "./CodexNativeContent";
import { useNativeChanges, useNativeRead } from "./useCodexNative";

type EntryProps = {
  auth: AuthSession;
  onPlatformSearch: (name: string) => void;
  onManageMcp: () => void;
};

type Page = "catalog" | "installed" | "skills" | "connections";

const filters = [
  { value: "all", label: "全部类型" },
  { value: "local", label: "仅技能" },
  { value: "app", label: "含 App" },
  { value: "mcp", label: "含 MCP" },
  { value: "install", label: "可以安装" },
];

function matches(plugin: CodexNativePlugin, category: string) {
  switch (category) {
    case "local": return plugin.hasSkills && !plugin.hasApps && !plugin.hasMcp;
    case "app": return plugin.hasApps;
    case "mcp": return plugin.hasMcp;
    case "install": return !plugin.installed && !plugin.blocked;
    default: return true;
  }
}

function Packages({
  catalog, open, installedOnly, filter, needle,
}: {
  catalog: CodexNativeCatalog;
  open: (name: string) => void;
  installedOnly: boolean;
  filter: string;
  needle: string;
}) {
  const plugins = catalog.plugins.filter((item) =>
    (!installedOnly || item.installed) && matches(item, filter) &&
    [item.name, item.title, item.category, item.description].join(" ").toLowerCase().includes(needle),
  );
  return (
    <>
      <p className="mb-3 text-meta text-muted" aria-live="polite">
        {plugins.length} 个插件 · 仅显示本地精选目录，官方账号的安装情况另行核实。
      </p>
      <WorkspaceCatalogGrid
        as="section"
        ariaLabel="Codex 插件列表"
        items={plugins}
        getKey={(item) => item.name}
        renderItem={(item) => <CatalogCard item={item} onOpen={() => open(item.name)} />}
        empty={{
          title: installedOnly && !needle && filter === "all" ? "本地尚未安装精选插件" : "未找到匹配的插件",
          hint: "切换到精选目录，或调整搜索词和类型。",
          icon: SearchX,
        }}
      />
    </>
  );
}

function NativeDialog({ auth, onClose, ...navigation }: EntryProps & { onClose: () => void }) {
  const [page, setPage] = useState<Page>("catalog");
  const [selected, select] = useState<{ name: string; catalogRevision: number }>();
  const [probeRevision, setProbeRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const changes = useNativeChanges(auth);
  const { busy, change, confirmation, revision, issue, clearIssue } = changes;
  const refresh = () => {
    if (page === "connections") setProbeRevision((v) => v + 1);
    else changes.refresh();
  };
  // Keep the list stable while a detail is open. Re-read it only when
  // returning from a mutation, never in parallel with the detail readback.
  const catalog = useNativeRead(auth, "catalog", selected?.catalogRevision ?? revision);
  const detail = useNativeRead(auth, "detail", revision, !!selected, selected?.name);
  const connections = useNativeRead(auth, "connections", probeRevision, page === "connections");
  const current = selected ? detail : page === "connections" ? connections : catalog;
  const needle = query.trim().toLowerCase();
  const actions = { busy, change };
  const skills = catalog?.data?.skills.filter((s) =>
    [s.name, s.description].join(" ").toLowerCase().includes(needle),
  ) ?? [];

  return (
    <Modal
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Codex 原生插件与技能"
      mobile="fullscreen"
      size="xl"
      fixedHeight
      headerActions={
        <IconButton aria-label="刷新 Codex 状态" size="sm" disabled={busy || !current} onClick={refresh}>
          <RefreshCw size={15} />
        </IconButton>
      }
      toolbar={selected ? (
        <Button variant="ghost" size="sm" onClick={() => { clearIssue(); select(undefined); }} disabled={busy}>
          <ArrowLeft size={15} />返回插件列表
        </Button>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <WorkspaceCategoryPills<Page>
            variant="plugin"
            ariaLabel="Codex 原生管理"
            value={page}
            items={[
              { id: "catalog", label: "精选目录" },
              { id: "installed", label: "已安装", count: catalog?.data?.plugins.filter((p) => p.installed).length },
              { id: "skills", label: "独立技能" },
              { id: "connections", label: "连接状态" },
            ]}
            onChange={(next) => {
              if (busy || next === page) return;
              clearIssue();
              setPage(next);
              setQuery("");
              setFilter("all");
            }}
          />
          {page !== "connections" && (
            <div className="flex items-center gap-2">
              <Input
                type="search"
                value={query}
                aria-label="搜索 Codex 目录"
                inputSize="sm"
                className="min-w-0 flex-1"
                placeholder={page === "skills" ? "搜索技能名称、描述" : "搜索名称、分类、描述"}
                onChange={(e) => setQuery(e.target.value)}
              />
              {page !== "skills" && (
                <Select
                  aria-label="插件类型"
                  value={filter}
                  onValueChange={setFilter}
                  options={filters}
                  inputSize="sm"
                  className="w-32 shrink-0"
                  align="end"
                />
              )}
            </div>
          )}
        </div>
      )}
    >
      {issue && <Alert density="compact" tone="warning" className="mb-3" action={<Button size="sm" onClick={refresh} disabled={busy || !current}>刷新</Button>}>{issue}</Alert>}
      {!current ? <ListSkeleton /> : current.error ? (
        <Alert density="compact" tone="danger" action={<Button size="sm" onClick={refresh}>重试</Button>}>
          {current.error}
        </Alert>
      ) : selected ? (
        detail?.data && <PluginDetail {...actions} {...navigation} detail={detail.data} />
      ) : page === "connections" ? (
        connections?.data && <Connections {...navigation} data={connections.data} />
      ) : page === "skills" ? (
        <>
          <p className="mb-3 text-meta leading-relaxed text-muted">
            这里展示 Codex 单独发现的技能。点击名称可复制点名指令，插件附带的技能在各自详情中管理。
          </p>
          {!!catalog?.data?.skillErrors && (
            <Alert density="compact" tone="warning" className="mb-3">
              {catalog.data.skillErrors} 项技能未能读取，列表可能不完整。
            </Alert>
          )}
          <SkillList {...actions} skills={skills} />
        </>
      ) : catalog?.data && (
        <Packages catalog={catalog.data} open={(name) => select({ name, catalogRevision: revision })} installedOnly={page === "installed"} filter={filter} needle={needle} />
      )}
      {confirmation}
    </Modal>
  );
}

// Only the cheap capability check runs on the host page. Opening the
// catalog, inspecting a package and checking connections are all explicit.
export function CodexNativeEntry({ auth, onManageMcp, onPlatformSearch }: EntryProps) {
  useAuthAccessGeneration(auth);
  const snapshot = auth.snapshot();
  const access = useNativeRead(auth, "availability", 0, Boolean(snapshot.token));
  const [opened, setOpened] = useState<typeof access>();
  if (access?.data?.enabled !== true) return null;
  const close = () => setOpened(undefined);
  return (
    <>
      <button
        type="button"
        className={cn(cardVariants({ interactive: true }), "flex min-h-12 items-center gap-3 px-4 py-2.5 text-left")}
        onClick={() => setOpened(access)}
        aria-haspopup="dialog"
      >
        <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
          <ModelFamilyIcon family="gpt" size={18} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-section font-semibold text-fg">Codex 原生插件与技能</span>
          <span className="block text-meta text-muted">浏览官方精选，管理本地安装与连接状态</span>
        </span>
        <ChevronRight className="shrink-0 text-muted" size={16} aria-hidden="true" />
      </button>
      {opened === access && (
        <NativeDialog
          auth={auth}
          onClose={close}
          onPlatformSearch={(name) => { close(); onPlatformSearch(name); }}
          onManageMcp={() => { close(); onManageMcp(); }}
        />
      )}
    </>
  );
}
