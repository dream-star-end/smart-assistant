/** API DTO. No workspace, credential or host path crosses the runner boundary. */
// An unlicensed provider is not an alias. Enabling a new adapter requires
// both a registered runtime and a matching launcher; input cannot set either.
const providers = {
  python: { adapter: "sandbox" },
  octave: { adapter: "sandbox" },
  matlab: { adapter: null, reason: "MATLAB 尚未启用，未执行替代程序" },
} as const;
export type Engine = { [K in keyof typeof providers]:
  (typeof providers)[K]["adapter"] extends null ? never : K }[keyof typeof providers];

export function resolveEngine(value: unknown): { engine: Engine } | { reason: string } {
  if (typeof value !== "string" || !Object.hasOwn(providers, value)) return { reason: "请选择 Python 或 Octave" };
  const entry = providers[value as keyof typeof providers];
  if (!entry.adapter) return { reason: entry.reason };
  return { engine: value as Engine };
}
export type Spec = {
  engine: Engine;
  script: string;
  params: Record<string, number>;
  inputCsv?: string;
  title: string;
};
export type Status = "queued" | "running" | "completed" | "failed" | "cancelled" | "timed_out";
export type Job = {
  id: string;
  userId: number;
  sessionKey: string | null;
  status: Status;
  spec: Spec;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  progress: number;
  cancelRequested: boolean;
  error: string | null;
  resultCsv: string | null;
  position: number | null;
  parentId: string | null;
};
