import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../../../../../lib/authSession";
import { ChatInteractionContext } from "../../../../../../lib/chat/tool/context";
import { initial } from "../../experiment";
import { Board } from "../Board";
import { editJob, example, resultState, submission, type Job } from "./model";

const workspace = vi.hoisted(() => ({ current: {} }));
vi.mock("../../../../../../hooks/useProjectScope", () => ({ useProjectScope:() => workspace.current }));

const id = "233f0b7e-756c-470e-bc06-b0358c75aabb";
const session = initial({ mode:"line", title:"标定测量", rows:[[0,4],[1,7],[2,8]] });
const sample = { columns:["x","y"], rows:[[1,7],[2,8]] };
const complete: Job = {
  id, parentId:null, status:"completed", spec:{ engine:"octave",title:"计算 A", script:"disp(1)",params:{frequency:12} },
  progress:100, position:null, cancelRequested:false, resultCsv:"t,value\n0,0\n1,100\n2,200",
  createdAt:"2026-12-22T01:00:00Z", startedAt:"2026-12-22T01:01:00Z", finishedAt:"2026-12-22T01:02:00Z", error:null,
};

const url = "/api/science-compute/jobs";
const mount = (sessionId?:string, jobId?:string) => <ChatInteractionContext.Provider value={{ sessionId }}>
  <Board preset="linked" verify="none" session={session} jobId={jobId} close={() => {}} />
</ChatInteractionContext.Provider>;
const click = (name:string) => fireEvent.click(screen.getByText(name,{selector:"button",exact:true}));
const mock = vi.fn<(path:string, options:RequestInit) => Promise<Response>>();
const reply = (body:object) => Promise.resolve(Response.json(body));

beforeEach(() => {
  vi.stubGlobal("fetch",mock);
  workspace.current = { auth:createMemoryAuthSession(() => {}, "test-token"), token:"all" };
});
afterEach(() => { cleanup(); mock.mockReset(); vi.unstubAllGlobals(); });

it("does not expose a pool outside an authenticated interactive session or send background requests", () => {
  const view = render(mount());
  expect(screen.queryByText("计算池")).toBeNull();
  workspace.current = { auth:null };
  view.rerender(mount("current"));
  expect(screen.queryByText("计算池")).toBeNull();
  view.rerender(mount("current",id));
  expect(screen.getByText(/私有计算任务/)).toBeInTheDocument();
  expect(mock).not.toHaveBeenCalled();
});

it("reads a pinned job only on demand and preserves the chart for comparison", async () => {
  mock.mockImplementation(async path => path === url ? reply({ jobs:[] }) : reply({job:complete}));
  const view = render(mount("current",id));
  expect(mock).not.toHaveBeenCalled();
  expect(document.querySelector("[data-board-main]")).toBeNull();
  click("计算池 · 查看任务结果");
  await screen.findByText("计算 A",{}, {timeout:5000});
  expect(mock.mock.calls[0][0]).toBe(url + "/" + id);
  expect(screen.queryByText("提交计算")).toBeNull();
  expect(screen.queryByText(/上传当前选段/)).toBeNull();
  expect(mock.mock.calls.every(([,o]) => !o.method)).toBe(true);
  click("载入结果");
  await screen.findByText(/已载入计算结果/);
  expect(screen.getByLabelText("计算 A")).toHaveAttribute("data-count","3");
  click("版本记录");
  expect(screen.queryByText(/标定测量 · 描述统计/)).toBeNull();
  expect(screen.queryByText("返回单图")).toBeNull();
  click("复位");
  expect(screen.getByLabelText("计算 A")).toHaveAttribute("data-count","3");
  view.rerender(mount("other",id));
  expect(screen.queryByLabelText("计算 A")).toBeNull();
});

it("preserves the current chart when importing from the general queue", async () => {
  mock.mockImplementation(async path => path === url ? reply({ jobs:[complete] }) : reply({ job:complete }));
  render(mount("general"));
  click("计算池");
  await screen.findByText("计算 A",{}, {timeout:5000});
  click("载入结果");
  await screen.findByText(/已载入计算结果/);
  click("版本记录");
  expect(screen.getByText(/标定测量 · 描述统计/)).toBeInTheDocument();
  click("对照读数");
  expect(screen.getByText(/当前 · .*均值 100/)).toBeInTheDocument();
});

it("recomputes only after an explicit click with the selected inputs, then cancels the queued job", async () => {
  const next = { ...complete, id:"fedd2ca1-756c-470e-bc06-b0358c75aabb", status:"queued", position:2, resultCsv:null };
  const payloads: Record<string, unknown>[] = [];
  mock.mockImplementation(async (path,opts) => {
    if (opts.method === "POST") {
      if (path.endsWith("/cancel")) return reply({ job:{ ...next, status:"cancelled" } });
      payloads.push(JSON.parse(String(opts.body)));
      return reply({ job:next });
    }
    return path === url ? reply({ jobs:payloads.length ? [next] : [complete] }) : reply({job:complete});
  });
  render(mount("mine"));
  click("计算池");
  await screen.findByText("计算 A",{}, {timeout:5000});
  click("调参重算");
  await screen.findByText("提交重算");
  expect(payloads).toHaveLength(0);
  expect(screen.getByLabelText("计算脚本")).toHaveValue(complete.spec.script);
  fireEvent.change(screen.getByLabelText("参数 frequency"),{ target:{ value:"32" } });
  fireEvent.click(screen.getByLabelText(/上传当前选段/));
  click("提交重算");
  await screen.findByText("队列第 2 位");
  expect(payloads).toMatchObject([{ sessionKey:"mine",parentId:id,requestId:expect.any(String),
    spec:{ engine:"octave", script:complete.spec.script, params:{ frequency:32 },inputCsv:expect.stringContaining("1,7") } }]);
  click("取消任务");
  await waitFor(() => expect(mock.mock.calls.some(([p,o]) => p === url + "/" + next.id + "/cancel" && o.method === "POST")).toBe(true));
});

it("invalidates a delayed result when the owner changes", async () => {
  let resolve!: (res:Response) => void;
  mock.mockImplementation((path) => path === url ? reply({ jobs:[complete] }) : new Promise(r => { resolve = r; }));
  const view = render(mount("original"));
  click("计算池"); await screen.findByText("计算 A",{}, {timeout:5000});
  click("载入结果");
  await waitFor(() => expect(resolve).toBeDefined());
  view.rerender(mount("new"));
  await act(async () => { resolve(Response.json({job:complete})); });
  expect(screen.queryByText(/已载入计算结果/)).toBeNull();
  expect(screen.queryByLabelText("计算 A")).toBeNull();
  expect(mock.mock.calls[1][1].signal?.aborted).toBe(true);
});

it("keeps input opt-in and rejects malformed results and duplicate or invalid parameters", () => {
  const source = example("python");
  expect(submission(source,sample)).not.toHaveProperty("inputCsv");
  expect(submission({ ...source,input:"selection" },sample).inputCsv).not.toContain("0,4");
  const replay = editJob({ ...complete,spec:{ ...complete.spec,inputCsv:"x,y\n2,4" } });
  expect(submission(replay,sample).inputCsv).toBe("x,y\n2,4");
  expect(() => submission({ ...source,fields:[["a","2"],["a","3"]] },sample)).toThrow();
  expect(() => submission({ ...source,fields:[["a","1e99"]] },sample)).toThrow();
  expect(() => resultState({ ...complete,resultCsv:"a,b\n1,NaN" })).toThrow();
  expect(() => resultState({ ...complete,resultCsv:"a,b,c,d,e\n1,1,1,1,1" })).toThrow();
});
