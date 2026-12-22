import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { appEditContent } from "../chat/userContextChips";
import { ToastProvider } from "../ui";

afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); });

async function select(id: "app-kit" | "website-mode") {
  const plus = screen.getByRole("button", { name: "更多选项" });
  fireEvent.pointerDown(plus, { button: 0, pointerType: "mouse" });
  fireEvent.click(plus);
  fireEvent.click(await screen.findByTestId("composer-menu-" + id, {}, { timeout: 8000 }));
  await waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).not.toBeInTheDocument());
}
const send = () => fireEvent.click(screen.getByRole("button", {name:"发送"}));
const type = (text: string) => fireEvent.change(screen.getByLabelText("消息输入框"), {target: {value:text}});

test("应用开发直接在对话中开始，保留原文，不弹表单，不代发，多轮无需重选", async () => {
  const onSend = vi.fn();
  render(<ToastProvider><Composer draftKey="alice:d" placeholder="和助手对话…" onSend={onSend} /></ToastProvider>);
  const original = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
  type("做一个家庭记账 App");
  original.setSelectionRange(2, 4);
  await select("app-kit");
  const field=screen.getByLabelText("消息输入框");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByTestId("composer-app-preview-rail")).not.toBeInTheDocument();
  expect(screen.queryByText("加入对话草稿")).not.toBeInTheDocument();
  expect(screen.queryByText("测试签名")).not.toBeInTheDocument();
  expect(await screen.findByTestId("composer-app-mode-tray", {}, {timeout:6000})).toHaveTextContent("应用开发");
  expect(field).toBe(original);
  expect(field).toHaveValue("做一个家庭记账 App");
  expect([original.selectionStart, original.selectionEnd]).toEqual([2,4]);
  await waitFor(()=>expect(field).toHaveFocus());
  expect(onSend).not.toHaveBeenCalled();
  send();
  expect(onSend.mock.calls[0]?.[0]).toBe("[应用开发模式]\n\n做一个家庭记账 App");
  expect(field).toHaveValue("");
  expect(field.getAttribute("placeholder")).toContain("应用");
  type("换成周报，保留原来的数据");
  send();
  expect(onSend.mock.calls[1]?.[0]).toBe("[应用开发模式]\n\n换成周报，保留原来的数据");
  fireEvent.click(screen.getByRole("button", { name: "关闭应用开发模式" }));
  type("普通问题");
  send();
  expect(onSend.mock.calls[2]?.[0]).toBe("普通问题");
}, 22000);

test("空模式不发空任务，与网站模式双向互斥；可再次点选退出", async () => {
  const onSend = vi.fn();
  render(<ToastProvider><Composer onSend={onSend} /></ToastProvider>);
  await select("website-mode");
  await select("app-kit");
  expect(screen.queryByTestId("composer-website-mode-tray")).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name:"发送"})).toBeDisabled();
  type("我的作品集");
  await select("website-mode");
  expect(screen.queryByTestId("composer-app-mode-tray")).not.toBeInTheDocument();
  expect(screen.getByLabelText("消息输入框")).toHaveValue("我的作品集");
  send();
  expect(onSend.mock.calls[0][0]).toBe("[网站构建模式]\n\n我的作品集");
  expect(onSend.mock.calls[0][0]).not.toContain("[应用开发模式]");
  await select("app-kit");
  await select("app-kit");
  expect(screen.queryByTestId("composer-app-mode-tray")).not.toBeInTheDocument();
},22000);

test("新会话转正保留模式，跨会话和账号立即隔离；编辑恢复模式且不改用户的原文",async()=>{
  const onSend=vi.fn();
  const ui=(draftKey:string,scope:string,edit=false)=><ToastProvider>
    <Composer draftKey={draftKey} buildModeKey={scope} onSend={onSend}
      prefill={edit ? {nonce:1,text:"支持鸿蒙平板",appMode:true} : null} />
  </ToastProvider>;
  const view=render(ui("alice:new","alice:123"));
  await select("app-kit");
  view.rerender(ui("alice:123","alice:123"));
  expect(await screen.findByTestId("composer-app-mode-tray", {}, {timeout:6000})).toBeInTheDocument();
  view.rerender(ui("alice:456","alice:456"));
  expect(screen.queryByTestId("composer-app-mode-tray")).not.toBeInTheDocument();
  await select("website-mode");
  view.rerender(ui("alice:456","alice:456",true));
  expect(screen.queryByTestId("composer-website-mode-tray")).not.toBeInTheDocument();
  expect(screen.getByLabelText("消息输入框")).toHaveValue("支持鸿蒙平板");
  send();
  expect(onSend.mock.calls[0][0]).toBe("[应用开发模式]\n\n支持鸿蒙平板");
  view.rerender(ui("bob:456","bob:456"));
  expect(screen.queryByTestId("composer-app-mode-tray")).not.toBeInTheDocument();
},20000);

test("网站模式保留选区、允许直接续写，多轮只发标记，切换会话即停止", async () => {
  const onSend = vi.fn();
  const ui = (scope: string) => <ToastProvider>
    <Composer draftKey={scope} buildModeKey={scope} placeholder="普通消息" onSend={onSend} />
  </ToastProvider>;
  const view = render(ui("alice:site"));
  const field = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
  type("做个摄影网站");
  field.setSelectionRange(2, 4);
  await select("website-mode");
  expect(screen.getByLabelText("消息输入框")).toBe(field);
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4]);
  await waitFor(() => expect(field).toHaveFocus());
  expect(field.placeholder).toContain("网站");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onSend).not.toHaveBeenCalled();
  send();
  type("改成深色");
  send();
  expect(onSend.mock.calls.map((args) => args[0])).toEqual([
    "[网站构建模式]\n\n做个摄影网站", "[网站构建模式]\n\n改成深色",
  ]);
  view.rerender(ui("alice:another"));
  expect(screen.queryByTestId("composer-website-mode-tray")).toBeNull();
  type("普通消息");
  send();
  expect(onSend.mock.calls[2][0]).toBe("普通消息");
}, 22000);

test("从应用模式编辑历史网站消息，恢复网站模式且不重复提示词", async () => {
  const onSend = vi.fn();
  const view = render(<ToastProvider><Composer onSend={onSend} /></ToastProvider>);
  await select("app-kit");
  const edit = appEditContent("[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。\r\n\r\n作品集");
  view.rerender(<ToastProvider><Composer onSend={onSend} prefill={{ ...edit, nonce: 1 }} /></ToastProvider>);
  expect(screen.getByTestId("composer-website-mode-tray")).toBeInTheDocument();
  expect(screen.queryByTestId("composer-app-mode-tray")).toBeNull();
  expect(screen.getByLabelText("消息输入框")).toHaveValue("作品集");
  send();
  expect(onSend.mock.calls[0][0]).toBe("[网站构建模式]\n\n作品集");
}, 22000);

test("应用开发模式跨刷新持久化，历史消息自动回水，显式关闭后不再弹回", async () => {
  const onSend = vi.fn();
  const history = [
    { role: "user", text: "[应用开发模式]\n\n做个待办 App" },
    { role: "assistant", text: "已完成首版" },
  ];
  const first = render(
    <ToastProvider>
      <Composer draftKey="alice:persist-1" buildModeKey="alice:persist-1" sessionMessages={history} onSend={onSend} />
    </ToastProvider>,
  );
  expect(screen.getByTestId("composer-app-mode-tray")).toBeInTheDocument();
  type("加个深色主题");
  send();
  expect(onSend.mock.calls[0]?.[0]).toBe("[应用开发模式]\n\n加个深色主题");

  // 显式点关闭写入 off，卸载重挂后即使历史仍有 [应用开发模式] 也不弹回。
  fireEvent.click(screen.getByRole("button", { name: "关闭应用开发模式" }));
  expect(screen.queryByTestId("composer-app-mode-tray")).toBeNull();
  first.unmount();

  const second = render(
    <ToastProvider>
      <Composer draftKey="alice:persist-1" buildModeKey="alice:persist-1" sessionMessages={history} onSend={onSend} />
    </ToastProvider>,
  );
  expect(screen.queryByTestId("composer-app-mode-tray")).toBeNull();
  type("普通追问");
  send();
  expect(onSend.mock.calls[1]?.[0]).toBe("普通追问");
  second.unmount();
}, 22000);

test("handoff append 预填带 appMode 时自动继承应用开发模式", async () => {
  const onSend = vi.fn();
  render(
    <ToastProvider>
      <Composer
        draftKey="alice:new"
        buildModeKey="alice:handoff-draft"
        onSend={onSend}
        prefill={{ text: "接着「记账 App」继续：\n", nonce: 2, mode: "append", appMode: true }}
      />
    </ToastProvider>,
  );
  expect(await screen.findByTestId("composer-app-mode-tray", {}, { timeout: 6000 })).toBeInTheDocument();
  send();
  expect(onSend.mock.calls[0]?.[0]).toBe("[应用开发模式]\n\n接着「记账 App」继续：");
}, 22000);
