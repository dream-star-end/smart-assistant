import { useEffect, useRef, useState } from "react";
import { Button } from "../ui";
import { fileDigest, platforms, readEvidence } from "./appEvidence";

type Picker = Window & { showDirectoryPicker?: (opts: {mode: "readwrite"}) => Promise<FileSystemDirectoryHandle> };
type Request = { schema: "clarvy.sign/1"; target: "android" | "harmony"; sourceSha256: string;
  nonce: string; bytes: number; expiresAt: number };
type Session = { folder: FileSystemDirectoryHandle; request: Request };
const command = 'python3 -B "$K" sign --target android --artifact "$APK" --key-dir "$KEYS" --out "$FRESH" --isolated --confirm-in-workbench';
const missing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";

async function read(folder: FileSystemDirectoryHandle, name: string) {
  const file = await (await folder.getFileHandle(name)).getFile();
  if (file.size > 16384) throw Error("invalid metadata");
  return file.text();
}

function validate(text: string): Request {
  const r = JSON.parse(text);
  const now = Date.now() / 1000;
  if (r?.schema !== "clarvy.sign/1" || (r.target !== "android" && r.target !== "harmony")
    || typeof r.nonce !== "string" || !/^[0-9a-f]{32}$/.test(r.nonce)
    || typeof r.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sourceSha256)
    || !Number.isSafeInteger(r.expiresAt) || r.expiresAt <= now || r.expiresAt > now + 301
    || !Number.isSafeInteger(r.bytes) || r.bytes < 1 || r.bytes > 512 * 1024 ** 2) throw Error("invalid request");
  return r;
}

async function result(folder: FileSystemDirectoryHandle, req: Request) {
  let text: string;
  try { text = await read(folder, "report.json"); }
  catch (e) { if (missing(e)) return null; throw e; }
  const data = JSON.parse(text);
  const records = readEvidence(text);
  const item = data.results[0];
  if (data.nonce !== req.nonce || records.length !== 1 || item.target !== req.target
    || item.action !== "sign" || item.sourceSha256 !== req.sourceSha256) throw Error("wrong result");
  if (item.state === "blocked" || item.state === "failed") return { text: "未签名。请在本机查看 report.json。", hash: "" };
  const name = req.target === "android" ? "test-signed.apk" : "test-signed.hap";
  if (item.state !== "signed" || item.file !== name) throw Error("invalid output");
  const pkg = await (await folder.getFileHandle(name)).getFile();
  if (pkg.size !== item.signature.bytes) throw Error("wrong size");
  if (pkg.size > 128 * 1024 ** 2) return { text: "本机报告已签名。产物超过 128 MiB，请另行核对摘要。", hash: item.sha256 };
  if (await fileDigest(pkg) !== item.sha256) throw Error("wrong hash");
  return { text: "本机验签通过，文件摘要一致。请在所选目录取包：" + name, hash: item.sha256 };
}

export function AppTestSigning() {
  const [session, setSession] = useState<Session>();
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState("");
  const [digest, setDigest] = useState("");
  const owner = useRef(0);
  const lock = useRef(false);
  const picker = (window as Picker).showDirectoryPicker;
  useEffect(() => () => { owner.current++; }, []);
  useEffect(() => {
    if (!session || confirming) return;
    const timer = window.setTimeout(() => {
      setSession(undefined);
      setMessage("请求已过期，请在本机重新生成。");
    }, Math.max(0, session.request.expiresAt * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [session, confirming]);

  async function connect() {
    if (!picker || lock.current) return;
    const id = ++owner.current;
    setMessage(""); setDigest(""); setSession(undefined);
    try {
      const folder = await picker.call(window, { mode: "readwrite" });
      const request = validate(await read(folder, "ready.json"));
      if (id === owner.current) setSession({ folder, request });
    } catch {
      if (id === owner.current) setMessage("未连接。请选择本次命令新建的输出目录，确认请求未过期。");
    }
  }

  async function approve({ folder, request }: Session) {
    if (lock.current) return;
    lock.current = true;
    const id = ++owner.current;
    setConfirming(true);
    setMessage("正在核对请求…");
    const { nonce, schema, target, sourceSha256 } = request;
    const name = "approve-" + nonce + ".json";
    try {
      const fresh = validate(await read(folder, "ready.json"));
      if (fresh.nonce !== nonce || fresh.target !== target || fresh.sourceSha256 !== sourceSha256 ||
        fresh.bytes !== request.bytes || fresh.expiresAt !== request.expiresAt) throw Error("changed");
      try { await folder.getFileHandle(name); throw Error("already submitted"); }
      catch (e) { if (!missing(e)) throw e; }
      if (id !== owner.current) return;
      const handle = await folder.getFileHandle(name, { create: true });
      const stream = await handle.createWritable();
      try {
        await stream.write(JSON.stringify({ schema, nonce, target, sourceSha256 }));
        if (id !== owner.current || Date.now() >= request.expiresAt * 1000) {
          await stream.abort();
          throw Error("cancelled");
        }
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
      }
      if (id !== owner.current) return;
      setMessage("本机正在签名和验签。关闭面板不会撤销已提交的任务。");
      const end = Date.now() + 300000;
      while (id === owner.current && Date.now() < end) {
        const status = await result(folder, request);
        if (id !== owner.current) return;
        if (status) {
          setDigest(status.hash);
          setMessage(status.text);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 800));
      }
      if (id === owner.current) setMessage("等待超时。请检查本机 report.json，不要重复签名。");
    } catch {
      if (id === owner.current) setMessage("无法确认结果。请检查本机请求、签名记录与产物摘要，勿重复提交。");
    } finally {
      lock.current = false;
      if (id === owner.current) { setSession(undefined); setConfirming(false); }
    }
  }

  return (
    <section className="grid min-w-0 gap-3 text-body" aria-label="自动测试签名">
      <div className="oc-surface-card grid min-w-0 gap-2 p-3">
        <strong>本机自动签名与验签</strong>
        <p className="text-meta text-muted">Android 首次生成应用专用测试密钥，之后复用。鸿蒙需要匹配的开发证书和调试 Profile。不上传密钥或安装包，不安装、不上架。</p>
        <details className="min-w-0 text-meta" open={!picker}>
          <summary className="cursor-pointer font-medium">如何启动本机签名？</summary>
          <p className="my-2 text-muted">在独立的 Linux 或 Mac 签名环境中，设置 AppKit 路径 K、未签名包 APK、专用密钥目录绝对路径 KEYS 和新输出目录 FRESH。鸿蒙请改用 harmony 和 HAP。不要在工程构建环境运行。</p>
          <code className="block break-all rounded-lg bg-surface p-2 font-mono text-caption">{command}</code>
          <p className="mt-2 text-muted">无人值守时，可将 --confirm-in-workbench 替换为 --digest 加可信来源的 SHA-256。仅用于已授权的测试包。</p>
        </details>
        {picker ? <Button type="button" variant="secondary" className="justify-self-start" disabled={confirming}
          onClick={() => void connect()}>选择签名输出目录</Button>
          : <p className="text-meta text-muted">连接目录需要桌面版 Chrome 或 Edge 安全连接。也可以使用命令行签名，随后导入报告。</p>}
      </div>
      {session && <div className="oc-surface-recessed grid min-w-0 gap-2 rounded-xl p-3">
        <strong>{platforms[session.request.target]} · {(session.request.bytes / 1024 ** 2).toFixed(2)} MiB</strong>
        <p className="text-meta">请比对构建记录中的源文件 SHA-256。仅对这个文件写入一次确认，不要选择密钥目录。</p>
        <code className="break-all text-caption">{session.request.sourceSha256}</code>
        <Button type="button" className="justify-self-start" disabled={confirming}
          onClick={() => void approve(session)}>确认并测试签名</Button>
      </div>}
      {message && <p className="text-meta" role="status">{message}</p>}
      {digest && <code className="break-all text-caption">SHA-256 · {digest}</code>}
      <p className="text-meta text-muted">签名及摘要一致不代表设备信任。iOS 请在开发者自己的 Mac 上管理签名。</p>
    </section>
  );
}
