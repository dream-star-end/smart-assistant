import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { Button } from "./Button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./DropdownMenu";
import { Field } from "./Field";
import { IconButton } from "./IconButton";
import { Input } from "./Input";
import { Modal } from "./Modal";
import { Select } from "./Select";
import { Switch } from "./Switch";
import { Textarea } from "./Textarea";

afterEach(cleanup);

test("Button loading: disabled + aria-busy + spinner + 忙态视觉压过 disabled 视觉", () => {
  const onClick = vi.fn();
  const { container } = render(
    <Button loading variant="primary" onClick={onClick}>
      保存
    </Button>,
  );
  const btn = screen.getByRole("button", { name: "保存" });
  expect(btn).toBeDisabled();
  expect(btn).toHaveAttribute("aria-busy", "true");
  expect(btn).toHaveTextContent("保存"); // 文案保留,不换成"处理中"
  expect(container.querySelector("svg.animate-spin")).toBeTruthy();
  expect(btn.className).toContain("cursor-wait");
  expect(btn.className).toContain("disabled:opacity-80");
  expect(btn.className).not.toContain("disabled:opacity-50");
  expect(btn.className).toContain("disabled:pointer-events-auto");
  expect(btn.className).not.toContain("disabled:pointer-events-none");
  fireEvent.click(btn);
  expect(onClick).not.toHaveBeenCalled();
});

test("Button 默认不落 aria-busy / 不带忙态类(向后兼容)", () => {
  const { container } = render(<Button>提交</Button>);
  const btn = screen.getByRole("button", { name: "提交" });
  expect(btn).not.toHaveAttribute("aria-busy");
  expect(btn).not.toBeDisabled();
  expect(btn.className).toContain("disabled:opacity-50");
  expect(btn.className).toContain("[@media(hover:none)]:min-h-11");
  expect(btn).toHaveClass("oc-mobile-target");
  expect(container.querySelector("svg")).toBeNull();
});

test("Button disabled 仍然禁用,且非忙态", () => {
  render(<Button disabled>x</Button>);
  const btn = screen.getByRole("button");
  expect(btn).toBeDisabled();
  expect(btn).not.toHaveAttribute("aria-busy");
});

test("IconButton 四档都带触控靶", () => {
  for (const size of ["xs", "sm", "md", "lg"] as const) {
    cleanup();
    render(
      <IconButton size={size} aria-label={`i-${size}`}>
        <span>i</span>
      </IconButton>,
    );
    expect(screen.getByRole("button").className).toContain("[@media(hover:none)]:size-11");
    expect(screen.getByRole("button")).toHaveClass("oc-mobile-target");
  }
});

test("IconButton 调用方重复补触控靶不产生重复类(twMerge 去重)", () => {
  render(
    <IconButton aria-label="关闭" className="[@media(hover:none)]:size-11">
      <span>x</span>
    </IconButton>,
  );
  const cls = screen.getByRole("button").className;
  expect(cls.match(/\[@media\(hover:none\)\]:size-11/g)?.length).toBe(1);
});

test("Input: 控件边框 + focus-visible 环 + inputSize 默认 md", () => {
  const { rerender } = render(<Input placeholder="p" />);
  const el = screen.getByPlaceholderText("p");
  expect(el.className).toContain("border-border-control");
  expect(el.className).not.toContain("border-border ");
  expect(el.className).toContain("focus-visible:ring-2");
  expect(el.className).not.toContain("focus:ring-2");
  expect(el.className).toContain("focus:border-accent");
  expect(el.className).toContain("h-10");
  expect(el.className).toContain("text-base");
  expect(el.className).toContain("md:text-sm");
  rerender(<Input placeholder="p" inputSize="sm" />);
  expect(screen.getByPlaceholderText("p").className).toContain("h-9");
  expect(screen.getByPlaceholderText("p").className).not.toContain("h-10");
});

test("Textarea 同构", () => {
  render(<Textarea placeholder="t" />);
  const el = screen.getByPlaceholderText("t");
  expect(el.className).toContain("border-border-control");
  expect(el.className).toContain("focus-visible:ring-2");
  expect(el.className).toContain("resize-none");
  expect(el.className).toContain("py-2.5");
});

test("Textarea:不带单行控件的粗指针最小高度,调用方的 min-h 在手机上照样生效", () => {
  render(<Textarea placeholder="t" className="min-h-[18rem]" />);
  const cls = screen.getByPlaceholderText("t").className.split(/\s+/);
  // `[@media(hover:none)]:min-h-11` 层叠在 `min-h-[18rem]` 之后,手机上会把文本框压成一行(OCV5-362)。
  // 任何 `[@media(hover:none)]:min-h-*` 都会盖过调用方的 min-h(媒体查询规则排在后面)。
  expect(cls.some((c) => c.startsWith("[@media(hover:none)]:min-h"))).toBe(false);
  expect(cls).toContain("min-h-[18rem]");
});

test("Switch 触控靶伪元素", () => {
  render(<Switch aria-label="sw" />);
  const cls = screen.getByRole("switch").className;
  expect(cls).toContain("h-6"); // 视觉轨道不变粗
  expect(cls).toContain("[@media(hover:none)]:relative");
  expect(cls).toContain("[@media(hover:none)]:before:absolute");
  // 包含块是 padding 边(border-2 内缩 2px):20 + 2×12 = 44px;-inset-y-2.5 只有 40px(a11y shell#9)。
  expect(cls).toContain("[@media(hover:none)]:before:-inset-y-3");
  expect(cls).not.toContain("before:-inset-y-2.5");
});

test("Select: 受控 + placeholder + 选项 disabled + 自定义浮层选择", () => {
  const onValueChange = vi.fn();
  render(
    <Select
      aria-label="模型"
      value=""
      onValueChange={onValueChange}
      placeholder="请选择"
      name="model_id"
      options={[
        { value: "a", label: "甲" },
        { value: "b", label: "乙", disabled: true },
      ]}
    />,
  );
  const el = screen.getByRole("combobox", { name: "模型" });
  expect(el.tagName).toBe("BUTTON");
  expect(el).toHaveAttribute("data-value", "");
  expect(el).toHaveAttribute("aria-expanded", "false");
  expect(el).toHaveTextContent("请选择");
  expect(el.className).toContain("border-border-control");
  expect(el.className).toContain("h-10");
  expect(el.className).toContain("[@media(hover:none)]:min-h-11");
  expect(document.querySelector('input[type="hidden"][name="model_id"]')).toHaveValue("");

  // 点击展开浮层
  fireEvent.click(el);
  expect(el).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("listbox", { name: "模型" })).toBeInTheDocument();
  const disabledOpt = screen.getByRole("option", { name: "乙" });
  expect(disabledOpt).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(disabledOpt);
  expect(onValueChange).not.toHaveBeenCalled();

  // 选择可用项后触发回调并收起
  fireEvent.click(screen.getByRole("option", { name: "甲" }));
  expect(onValueChange).toHaveBeenCalledWith("a");
  expect(el).toHaveAttribute("aria-expanded", "false");
});

test("Select: 完整键盘导航（↑↓ 跳过 disabled / Home / End / Enter / Esc 归还焦点 / type-ahead）", () => {
  const onValueChange = vi.fn();
  render(
    <Select
      aria-label="方向"
      value="a"
      onValueChange={onValueChange}
      options={[
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta", disabled: true },
        { value: "c", label: "Gamma" },
        { value: "d", label: "Delta" },
      ]}
    />,
  );
  const trigger = screen.getByRole("combobox", { name: "方向" });
  trigger.focus();

  // 闭合态 ArrowDown 展开并高亮当前选中项 Alpha
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("option", { name: "Alpha" })).toHaveAttribute("data-highlighted", "true");

  // ArrowDown 自动跳过 disabled 的 Beta，直接高亮 Gamma
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: "Gamma" })).toHaveAttribute("data-highlighted", "true");

  // End 跳到最后一项 Delta，Home 回到第一项 Alpha
  fireEvent.keyDown(trigger, { key: "End" });
  expect(screen.getByRole("option", { name: "Delta" })).toHaveAttribute("data-highlighted", "true");
  fireEvent.keyDown(trigger, { key: "Home" });
  expect(screen.getByRole("option", { name: "Alpha" })).toHaveAttribute("data-highlighted", "true");

  // 字符 type-ahead 定位 Gamma
  fireEvent.keyDown(trigger, { key: "g" });
  expect(screen.getByRole("option", { name: "Gamma" })).toHaveAttribute("data-highlighted", "true");

  // Escape 关闭并归还焦点给触发器，不触发变更
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(onValueChange).not.toHaveBeenCalled();

  // 再次用 Space 展开、ArrowUp 循环跳到 Delta、Enter 确认选中
  fireEvent.keyDown(trigger, { key: " " });
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  expect(screen.getByRole("option", { name: "Delta" })).toHaveAttribute("data-highlighted", "true");
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(onValueChange).toHaveBeenCalledWith("d");
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("Select: 支持富选项（icon / description / badge / group）与 ghost / subtle 变体", () => {
  const { rerender } = render(
    <Select
      aria-label="顾问"
      value="m1"
      onValueChange={() => {}}
      variant="subtle"
      options={[
        {
          value: "m1",
          label: "GPT-6.2-Astra",
          description: "深度审校 · 严苛排错",
          icon: <span data-testid="opt-icon-1">G</span>,
          badge: <span data-testid="opt-badge-1">Codex</span>,
          group: "推荐",
        },
        {
          value: "m2",
          label: "Gemini 4 Carbon",
          description: "重架构方案 · 高阶推理",
          group: "高阶",
        },
      ]}
    />,
  );
  const trigger = screen.getByRole("combobox", { name: "顾问" });
  expect(trigger).toHaveAttribute("data-variant", "subtle");
  expect(screen.getByTestId("opt-icon-1")).toBeInTheDocument();

  fireEvent.click(trigger);
  expect(screen.getByText("推荐")).toBeInTheDocument();
  expect(screen.getByText("高阶")).toBeInTheDocument();
  expect(screen.getByText("深度审校 · 严苛排错")).toBeInTheDocument();
  expect(screen.getByText("重架构方案 · 高阶推理")).toBeInTheDocument();
  expect(screen.getAllByTestId("opt-badge-1").length).toBeGreaterThanOrEqual(1);
  // 先关闭当前浮层，再切换为空列表验证 emptyText
  fireEvent.keyDown(trigger, { key: "Escape" });

  rerender(
    <Select
      aria-label="顾问"
      value=""
      onValueChange={() => {}}
      variant="ghost"
      emptyText="空空如也"
      options={[]}
    />,
  );
  const ghostTrigger = screen.getByRole("combobox", { name: "顾问" });
  expect(ghostTrigger).toHaveAttribute("data-variant", "ghost");
  fireEvent.click(ghostTrigger);
  expect(screen.getByText("空空如也")).toBeInTheDocument();
});

test("Select 嵌套在 Modal 内点击选项不会误关弹窗", () => {
  function ModalHarness() {
    const [modalOpen, setModalOpen] = useState(true);
    const [modalVal, setModalVal] = useState("a");
    return (
      <Modal open={modalOpen} onOpenChange={setModalOpen} title="设置弹窗">
        <Select
          aria-label="弹窗下拉"
          value={modalVal}
          onValueChange={setModalVal}
          options={[
            { value: "a", label: "选项A" },
            { value: "b", label: "选项B" },
          ]}
        />
      </Modal>
    );
  }

  render(<ModalHarness />);
  const modalSelect = screen.getByRole("combobox", { name: "弹窗下拉" });
  fireEvent.click(modalSelect);
  const optB = screen.getByRole("option", { name: "选项B" });
  fireEvent.pointerDown(optB);
  fireEvent.click(optB);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(modalSelect).toHaveAttribute("data-value", "b");
});

test("Select 嵌套在 DropdownMenu 内点击选项不会误关外层菜单", () => {
  function MenuHarness() {
    const [menuOpen, setMenuOpen] = useState(true);
    const [menuVal, setMenuVal] = useState("x");
    return (
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button">打开菜单</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <Select
            aria-label="菜单内下拉"
            value={menuVal}
            onValueChange={setMenuVal}
            options={[
              { value: "x", label: "条目X" },
              { value: "y", label: "条目Y" },
            ]}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  render(<MenuHarness />);
  const menuSelect = screen.getByRole("combobox", { name: "菜单内下拉" });
  fireEvent.click(menuSelect);
  const optY = screen.getByRole("option", { name: "条目Y" });
  fireEvent.pointerDown(optY);
  fireEvent.click(optY);
  expect(screen.getByRole("menu")).toBeInTheDocument();
  expect(menuSelect).toHaveAttribute("data-value", "y");
});

test("DropdownMenu 关闭时若焦点已主动移至其它交互控件则不抢焦，常规关闭仍正常回焦触发器", async () => {
  function TwoControlHarness({ openA }: { openA: boolean }) {
    return (
      <div>
        <DropdownMenu modal={false} open={openA} onOpenChange={() => {}}>
          <DropdownMenuTrigger asChild>
            <button type="button">触发器A</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <button type="button" role="menuitem">
              选项A
            </button>
          </DropdownMenuContent>
        </DropdownMenu>
        <button type="button">另一个控件</button>
      </div>
    );
  }

  // 场景 1：退场/关闭前焦点已主动切到「另一个控件」（如刚选完模型立刻点「+」菜单），禁止回抢给触发器A
  const { rerender } = render(<TwoControlHarness openA={false} />);
  const triggerA = screen.getByRole("button", { name: "触发器A" });
  const otherBtn = screen.getByRole("button", { name: "另一个控件" });
  triggerA.focus();
  rerender(<TwoControlHarness openA />);
  otherBtn.focus();
  expect(document.activeElement).toBe(otherBtn);
  rerender(<TwoControlHarness openA={false} />);
  await new Promise((r) => setTimeout(r, 20));
  expect(document.activeElement).toBe(otherBtn);

  // 场景 2：焦点仍在菜单内时正常关闭，仍按 WAI-ARIA 回焦触发器A
  triggerA.focus();
  rerender(<TwoControlHarness openA />);
  const itemA = screen.getByRole("menuitem", { name: "选项A" });
  itemA.focus();
  expect(document.activeElement).toBe(itemA);
  rerender(<TwoControlHarness openA={false} />);
  await waitFor(() => expect(document.activeElement).toBe(triggerA));
});

test("Field 自动接 label / describedby / invalid / required", () => {
  render(
    <Field label="邮箱" hint="用于登录" error="格式不对" required>
      <Input placeholder="e" />
    </Field>,
  );
  const input = screen.getByPlaceholderText("e");
  const label = screen.getByText("邮箱");
  expect(label.tagName).toBe("LABEL");
  expect(label.getAttribute("for")).toBe(input.id);
  expect(input.id).toBeTruthy();
  const described = (input.getAttribute("aria-describedby") ?? "").split(" ");
  expect(described).toHaveLength(2);
  for (const id of described) expect(document.getElementById(id)).toBeTruthy();
  expect(document.getElementById(described[0])?.textContent).toBe("用于登录");
  expect(document.getElementById(described[1])?.textContent).toBe("格式不对");
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(input).toHaveAttribute("aria-required", "true");
  expect(label.className).toContain("text-meta");
  expect(document.getElementById(described[1])?.className).toContain("text-danger");
});

test("Field 不覆盖调用方已给的 id / describedby / invalid", () => {
  render(
    <Field label="名称" hint="h">
      <Input id="my-id" aria-describedby="outer" aria-invalid={false} placeholder="n" />
    </Field>,
  );
  const input = screen.getByPlaceholderText("n");
  expect(input.id).toBe("my-id");
  expect(screen.getByText("名称").getAttribute("for")).toBe("my-id");
  expect(input.getAttribute("aria-describedby")).toMatch(/^outer .+-hint$/);
  expect(input).toHaveAttribute("aria-invalid", "false");
});

test("Field 无 hint/error 时不产生悬空 describedby", () => {
  render(
    <Field label="仅标签">
      <Input placeholder="q" />
    </Field>,
  );
  expect(screen.getByPlaceholderText("q")).not.toHaveAttribute("aria-describedby");
  expect(screen.getByPlaceholderText("q")).not.toHaveAttribute("aria-invalid");
});

test("Field + Select 也能自动连线", () => {
  render(
    <Field label="通道" htmlFor="ch">
      <Select id="ch" value="a" onValueChange={() => {}} options={[{ value: "a", label: "甲" }]} />
    </Field>,
  );
  const control = screen.getByLabelText("通道");
  expect(control).toHaveAttribute("role", "combobox");
  expect(control).toHaveAttribute("id", "ch");
});
