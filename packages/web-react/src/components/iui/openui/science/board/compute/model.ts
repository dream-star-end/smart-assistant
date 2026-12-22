import { camera } from "../../experiment";
import { clean, csvText, fileLimit, parseCsv } from "../../csv";
import type { Data } from "../../types";
import { initialize, type State } from "../state";

export type Engine = "python" | "octave";
export type Spec = {
  engine: Engine; title: string; script: string; params: Record<string, number>; inputCsv?: string;
};
export type Job = {
  id: string; parentId: string | null; spec: Spec; status: "queued" | "running" | "completed" | "failed" | "cancelled" | "timed_out";
  position: number | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
  progress: number; cancelRequested: boolean; error: string | null; resultCsv: string | null;
};
export type Draft = {
  title: string; engine: Engine; script: string;
  fields: [string, string][]; input: "none" | "selection" | "previous";
  previous?: string; parentId?: string;
};

export const engines = { python:"Python", octave:"Octave" };
export const active = (j: Job) => j.status === "running" || j.status === "queued";
const labels = { queued:"排队中", running:"计算中", completed:"已完成", failed:"计算失败",
  cancelled:"已取消", timed_out:"运行满 3 小时" };
export function summary(j: Job) {
  if (active(j) && j.cancelRequested) return "正在取消";
  if (j.status === "queued" && j.position != null) return "队列第 " + j.position + " 位";
  if (j.status === "running" && j.progress > 0) return "计算中 · " + j.progress + "%";
  return labels[j.status];
}

// Same input/output contract for both runtimes. Only reviewed local templates
// or user-edited source are submitted. Never read scripts from a board or model.
const python = `import csv, json, math, pathlib
p = json.loads(pathlib.Path("params.json").read_text())
src = pathlib.Path("input.csv")
if src.exists():
    with src.open(encoding="utf-8-sig") as f:
        pairs = [(float(r[0]), float(r[1])) for r in list(csv.reader(f))[1:]]
else:
    pairs = [(n/256, 1) for n in range(256)]
print("PROGRESS 30", flush=True)
with open("result.csv", "w", newline="") as f:
    out = csv.writer(f)
    out.writerow(["x", "signal"])
    for x, y in pairs:
        out.writerow([x, y * math.sin(2 * math.pi * p["frequency"] * x)])`;
const octave = `p = jsondecode(fileread("params.json"));
if exist("input.csv", "file")
  m = dlmread("input.csv", ",", 1, 0);
  x = m(:,1); y = m(:,2);
else
  x = (0:255)' / 256; y = ones(size(x));
end
disp("PROGRESS 30");
signal = y .* sin(2*pi*p.frequency*x);
fid = fopen("result.csv", "w");
fprintf(fid, "x,signal\\n");
fprintf(fid, "%.17g,%.17g\\n", [x, signal]');
fclose(fid);`;

export const suffix = { python:".py", octave:".m" };
const templates = { python, octave };
export function example(engine: Engine): Draft {
  return {
    title:"正弦调制 · 合成示例", engine, script:templates[engine],
    fields:[["frequency","16"]], input:"none",
  };
}

export function editJob(job: Job): Draft {
  const { title, engine, script, params, inputCsv } = job.spec;
  return {
    title, engine, script, fields:Object.entries(params).map(([k,v]) => [k,String(v)]),
    parentId:job.id, previous:inputCsv, input:inputCsv ? "previous" : "none",
  };
}

const bytes = (s: string) => new TextEncoder().encode(s).length;
export function submission(draft: Draft, current: Data): Spec {
  const { title, engine, script, fields, input, previous } = draft;
  if (!script.trim() || bytes(script) > 65536) throw new Error("请提供非空脚本，最多 64 KiB。");
  const entries = fields.map(([name, raw]) => {
    const key = name.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key) || key === "constructor" || key === "prototype") {
      throw new Error("参数名请用英文字母开头，仅用字母、数字或下划线，最长 32 位。");
    }
    if (!raw.trim() || !Number.isFinite(Number(raw)) || Math.abs(Number(raw)) > 1e12) {
      throw new Error("请输入绝对值不超过 10¹² 的数字参数。");
    }
    return [key,Number(raw)] as const;
  });
  if (entries.length > 32 || new Set(entries.map(([name]) => name)).size !== fields.length) {
    throw new Error("最多 32 个参数，名称不能重复。");
  }
  if (input === "selection" && current.columns.length > 4) throw new Error("选段最多上传 4 列。");
  if (input === "previous" && !previous) throw new Error("上次任务未使用输入文件。");
  const inputCsv = input === "selection" ? csvText(current).slice(1) : input === "previous" ? previous : undefined;
  if (inputCsv && bytes(inputCsv) > fileLimit) throw new Error("输入文件超过 1 MiB，请缩小选段。");
  return { title:clean(title,48), engine, script, params:Object.fromEntries(entries), ...(inputCsv ? { inputCsv } : {}) };
}

export function resultData(j: Job): Data {
  if (j.status !== "completed" || !j.resultCsv) throw new Error("还没有可用的计算结果。");
  const data = parseCsv(j.resultCsv);
  if (data.columns.length > 4) throw new Error("计算结果最多 4 列。");
  return data;
}

export function resultState(j: Job): State {
  const params = Object.entries(j.spec.params).map(([k,v]) => k + "=" + v).join(" · ");
  const hint = params.length > 82 ? params.slice(0,80) + "…" : params;
  return initialize({
    mode:"line", title:clean(j.spec.title,48), input:resultData(j),
    source:clean([engines[j.spec.engine] + " 计算结果",j.id,hint].filter(Boolean).join(" · "),160),
    labels:[], values:[], view:camera,
  }, "linked");
}
