import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../../../../../lib/authSession";
import { ChatInteractionContext } from "../../../../../../lib/chat/tool/context";
import { initial } from "../../experiment";
import { Board } from "../Board";

const workspace = vi.hoisted(() => ({ current: {} }));
vi.mock("../../../../../../hooks/useProjectScope", () => ({ useProjectScope:() => workspace.current }));

const id = "233f0b7e-756c-470e-bc06-b0358c75aabb";
const session = initial({ mode:"line", title:"标定测量", rows:[[0,4],[1,7],[2,8]] });
const complete = { id, status:"completed", engine:"octave", title:"计算 A", progress:100, resultCsv:"t,value\n0,0\n1,100\n2,200" };
const mount = (sessionId?:string, jobId?:string, demo = false) =>
  <ChatInteractionContext.Provider value={{ sessionId, reason: demo ? "demo" : undefined }}>
    <Board preset="linked" verify="none" session={session} jobId={jobId} close={() => {}} />
  </ChatInteractionContext.Provider>;
const mock = vi.fn<(path:string, options:RequestInit) => Promise<Response>>();
const reply = (job:object) => Promise.resolve(Response.json({job}));
const plot = () => document.querySelector("[data-board-main]");
const noTools = () => {
  expect(document.querySelector('input[type="file"], textarea, [data-science-compute]')).toBeNull();
  expect(screen.queryByText(/计算池|导入数据|打开文件|载入结果|提交计算|调参重算|取消任务/)).toBeNull();
};

beforeEach(() => {
  vi.stubGlobal("fetch",mock);
  workspace.current = { auth:createMemoryAuthSession(() => {}, "test-token"), token:"all" };
});
afterEach(() => { cleanup(); mock.mockReset(); vi.unstubAllGlobals(); });

it("does not fetch a receipt from read-only, anonymous or non-conversation views", () => {
  const view = render(mount(undefined,id));
  view.rerender(mount("current",id,true));
  workspace.current = { auth:null };
  view.rerender(mount("current",id));
  expect(screen.getByText(/仅本人可在原对话中查看/)).toBeInTheDocument();
  expect(mock).not.toHaveBeenCalled();
  expect(plot()).toBeNull();
  noTools();
});

it("shows an ordinary chart immediately, keeps secondary controls under details and never reads a queue", () => {
  render(mount("current"));
  expect(plot()).toBeVisible();
  const details=screen.getByText("图表详情").closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText("图表详情"));
  expect(screen.getByLabelText("分析方法")).toBeVisible();
  expect(mock).not.toHaveBeenCalled();
  noTools();
});

it("shows a requested fit alongside the source points without opening advanced controls", () => {
  const { container } = render(<Board preset="fit" verify="none" session={session} close={() => {}} />);
  expect(plot()).toBeVisible();
  expect(container.querySelector("[data-analysis-result] svg")).toBeVisible();
  expect(screen.getByText("图表详情").closest("details")!.open).toBe(false);
  expect(mock).not.toHaveBeenCalled();
  noTools();
});

it("renders the exact real receipt automatically; moving the cursor never causes another request", async () => {
  mock.mockImplementation(() => reply(complete));
  const view = render(mount("current",id));
  expect(plot()).toBeNull();
  expect(await screen.findByLabelText("计算 A",{}, {timeout:6000})).toHaveAttribute("data-count","3");
  expect(plot()).toBeVisible();
  expect(screen.queryByText("标定测量")).toBeNull();
  expect(screen.queryByText("返回单图")).toBeNull();
  fireEvent.keyDown(plot()!,{ key:"ArrowRight" });
  view.rerender(mount("current",id));
  expect(mock).toHaveBeenCalledTimes(1);
  const [path,opts]=mock.mock.calls[0];
  expect(path).toBe("/api/science-compute/jobs/"+id+"?view=result&sessionId=current");
  expect(opts.cache).toBe("no-store");
  expect(opts.method ?? "GET").toBe("GET");
  expect(opts.body).toBeUndefined();
  noTools();
  view.rerender(mount("current",id,true));
  expect(screen.queryByLabelText("计算 A")).toBeNull();
});

it("presents a single row as named values, not a fabricated time series", async () => {
  mock.mockImplementation(() => reply({...complete,resultCsv:"频率,功率\n50,1200"}));
  render(mount("current",id));
  expect(await screen.findByText("1200")).toBeVisible();
  expect(screen.getByText("功率")).toBeVisible();
  expect(plot()).toBeNull();
});

it.each([
  [{id:"not-requested"},/暂时看不到/],
  [{engine:"constructor"},/暂时看不到/],
  [{engine:["python"]},/暂时看不到/],
  [{status:"running"},/正在计算/], [{status:"queued"},/计算已排队/],
  [{status:"failed"},/未完成/], [{status:"cancelled"},/已取消/],
  [{status:"timed_out"},/3 小时/],
  [{resultCsv:"a,b\n1,NaN"},/暂时看不到/],
  [{resultCsv:"a,b,c,d,e\n1,1,1,1,1"},/暂时看不到/],
])("shows only an honest status, without mock plots, task actions or fallback reads: %o", async (patch, text) => {
  mock.mockImplementation(() => reply({...complete,...patch,error:"private diagnostic"}));
  render(mount("current",id));
  expect(await screen.findByText(text)).toBeVisible();
  expect(plot()).toBeNull();
  expect(mock).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/private diagnostic/)).toBeNull();
  noTools();
});

it("cancels and ignores stale results on conversation or account changes", async () => {
  const pending:Array<(r:Response)=>void>=[];
  mock.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const view=render(mount("first",id));
  await waitFor(() => expect(pending).toHaveLength(1));
  view.rerender(mount("second",id));
  await waitFor(() => expect(pending).toHaveLength(2));
  workspace.current = { auth:createMemoryAuthSession(() => {}, "other-token"), token:"all" };
  view.rerender(mount("second",id));
  await waitFor(() => expect(pending).toHaveLength(3));
  await act(async () => {
    for (const resolve of pending.slice(0,2)) resolve(Response.json({job:complete}));
    pending[2](Response.json({},{status:404}));
  });
  expect(mock.mock.calls.slice(0,2).every(([,options])=>options.signal?.aborted)).toBe(true);
  expect(await screen.findByText(/暂时看不到/)).toBeVisible();
  expect(plot()).toBeNull();
  expect(mock).toHaveBeenCalledTimes(3);
});
