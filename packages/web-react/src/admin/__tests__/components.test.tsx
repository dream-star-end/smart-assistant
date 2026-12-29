import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DataTable, type Column } from "../components/DataTable";
import { FilterBar, SearchInput, SelectFilter } from "../components/FilterBar";
import { NativeSelectAdapter } from "../components/NativeSelectAdapter";
import { LevelBadge } from "../components/misc";
import { PageHeader } from "../components/PageHeader";
import { StatCard } from "../components/StatCard";
import { Pagination } from "../../components/ui/Pagination";

afterEach(cleanup);

describe("PageHeader", () => {
  test("渲染标题 / 描述 / actions", () => {
    render(<PageHeader title="总览" desc="收入与用量" actions={<button type="button">导出</button>} />);
    expect(screen.getByText("总览")).toBeTruthy();
    expect(screen.getByText("收入与用量")).toBeTruthy();
    expect(screen.getByRole("button", { name: "导出" })).toBeTruthy();
  });
});

describe("StatCard", () => {
  test("渲染标签 / 数值 / delta", () => {
    render(<StatCard label="今日收入" value="¥1,234" delta={{ value: "+12%", trend: "up" }} />);
    expect(screen.getByText("今日收入")).toBeTruthy();
    expect(screen.getByText("¥1,234")).toBeTruthy();
    expect(screen.getByText("+12%")).toBeTruthy();
  });

  test("loading 态：只渲染骨架，不渲染数值", () => {
    const { container } = render(<StatCard label="今日收入" value="¥1,234" loading />);
    expect(screen.queryByText("¥1,234")).toBeNull();
    expect(screen.queryByText("今日收入")).toBeNull();
    // 断言骨架底色 token 而非具体动效类:Skeleton 的动画实现(animate-pulse → oc-shimmer 扫光)
    // 属于原语内部细节,bg-skeleton 才是"这里在加载"的稳定标记。
    expect(container.querySelector(".bg-skeleton")).toBeTruthy();
  });
});

describe("DataTable", () => {
  type Row = { id: string; name: string; n: number };
  const columns: Column<Row>[] = [
    { key: "name", title: "名称" },
    { key: "n", title: "数量", align: "right", render: (r) => `#${r.n}` },
  ];

  test("渲染表头与行（自定义 render）", () => {
    const rows: Row[] = [
      { id: "a", name: "Alpha", n: 3 },
      { id: "b", name: "Beta", n: 7 },
    ];
    render(<DataTable columns={columns} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.getByText("名称")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("#7")).toBeTruthy();
  });

  test("空态", () => {
    render(<DataTable columns={columns} rows={[]} rowKey={(r) => r.id} emptyTitle="没有记录" />);
    expect(screen.getByText("没有记录")).toBeTruthy();
  });

  test("loading 态渲染骨架行", () => {
    const { container } = render(
      <DataTable columns={columns} rows={[]} rowKey={(r) => r.id} loading skeletonRows={3} />,
    );
    expect(container.querySelectorAll(".bg-skeleton").length).toBeGreaterThan(0);
    // loading 时不显示空态
    expect(screen.queryByText("暂无数据")).toBeNull();
  });

  test("行点击回调", () => {
    const onRowClick = vi.fn();
    const rows: Row[] = [{ id: "a", name: "Alpha", n: 3 }];
    render(<DataTable columns={columns} rows={rows} rowKey={(r) => r.id} onRowClick={onRowClick} />);
    fireEvent.click(screen.getByText("Alpha"));
    expect(onRowClick).toHaveBeenCalledWith(rows[0], 0);
  });

  test("可点击行可聚焦，并支持 Enter / Space 键盘激活", () => {
    const onRowClick = vi.fn();
    const rows: Row[] = [{ id: "a", name: "Alpha", n: 3 }];
    render(<DataTable columns={columns} rows={rows} rowKey={(r) => r.id} onRowClick={onRowClick} />);
    const row = screen.getByText("Alpha").closest("tr");
    expect(row).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(row!, { key: "Enter" });
    fireEvent.keyDown(row!, { key: " " });
    expect(onRowClick).toHaveBeenCalledTimes(2);
  });

  test("行内按钮点击不误触 onRowClick，支持 embedded 变体与列排序", () => {
    const onRowClick = vi.fn();
    const onSortChange = vi.fn();
    const rows: Row[] = [{ id: "a", name: "Alpha", n: 3 }];
    const actionColumns: Column<Row>[] = [
      { key: "name", title: "名称", sortable: true },
      {
        key: "act",
        title: "操作",
        render: () => <button type="button">编辑</button>,
      },
    ];
    const { container } = render(
      <DataTable
        variant="embedded"
        maxHeight="320px"
        columns={actionColumns}
        rows={rows}
        rowKey={(r) => r.id}
        onRowClick={onRowClick}
        sort={{ key: "name", dir: "asc" }}
        onSortChange={onSortChange}
      />,
    );
    expect(container.firstChild).not.toHaveClass("oc-surface-card");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(onRowClick).not.toHaveBeenCalled();

    const nameTh = screen.getByRole("columnheader", { name: "名称" });
    expect(nameTh).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(screen.getByRole("button", { name: "名称" }));
    expect(onSortChange).toHaveBeenCalledWith({ key: "name", dir: "desc" });
  });
});

describe("FilterBar / SearchInput / SelectFilter / Pagination / NativeSelectAdapter", () => {
  test("FilterBar 展示一键重置，SearchInput 支持 Enter 立即触发与 Esc 清空", () => {
    const onReset = vi.fn();
    const onSearch = vi.fn();
    render(
      <FilterBar activeCount={2} onReset={onReset}>
        <SearchInput value="" onChange={onSearch} placeholder="搜用户" debounceMs={500} />
        <SelectFilter
          label="状态"
          value="active"
          options={[
            { label: "全部", value: "all" },
            { label: "正常", value: "active" },
          ]}
          onChange={() => {}}
        />
      </FilterBar>,
    );

    const input = screen.getByPlaceholderText("搜用户");
    expect(input).toHaveAttribute("data-admin-search", "true");
    fireEvent.change(input, { target: { value: "alice" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSearch).toHaveBeenCalledWith("alice");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onSearch).toHaveBeenLastCalledWith("");

    const selectBtn = screen.getByRole("button", { name: /正常/ });
    expect(selectBtn).toHaveAttribute("data-active", "true");

    fireEvent.click(screen.getByRole("button", { name: "重置筛选（2）" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  test("StatCard 下降趋势使用语义危险色，Pagination 显示紧凑页码", () => {
    render(<StatCard label="错误率" value="2.1%" delta={{ value: "-0.4%", trend: "down" }} />);
    expect(screen.getByText("-0.4%")).toHaveClass("bg-hover", "text-danger");

    render(<Pagination offset={20} limit={20} count={20} total={100} onChange={() => {}} />);
    expect(screen.getByText("第 2 / 5 页")).toBeInTheDocument();
  });

  test("NativeSelectAdapter 非受控 defaultValue 可正常切换值", () => {
    const onChange = vi.fn();
    render(
      <NativeSelectAdapter aria-label="渠道" defaultValue="b" onChange={onChange}>
        <option value="a">渠道 A</option>
        <option value="b">渠道 B</option>
      </NativeSelectAdapter>,
    );
    const trigger = screen.getByRole("combobox", { name: "渠道" });
    expect(trigger).toHaveTextContent("渠道 B");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "渠道 A" }));
    expect(trigger).toHaveTextContent("渠道 A");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  test("LevelBadge 默认自动中文化常见级别并允许自定义 label 覆盖", () => {
    render(
      <div>
        <LevelBadge level="critical" />
        <LevelBadge level="warning" />
        <LevelBadge level="error" />
        <LevelBadge level="info" />
        <LevelBadge level="high" />
        <LevelBadge level="medium" />
        <LevelBadge level="low" />
        <LevelBadge level="critical" label="紧急覆盖" />
      </div>,
    );
    for (const txt of ["严重", "警告", "错误", "提示", "高", "中", "低", "紧急覆盖"]) {
      expect(screen.getByText(txt)).toBeInTheDocument();
    }
  });
});
