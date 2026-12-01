/**
 * Local native Antigravity trusted Swarm Playbook read-only enforcement (OCV5-945 R10-B1).
 *
 * Architecture invariants (`gateway-engines` L2):
 *   - Zero `process.env`, zero `node:crypto`, zero `syncIo`, zero `emptyCatch`, zero `typeEscape`.
 *   - Persists session-scoped trusted playbook policy outside `launchHome` & `sessionBrainDir`
 *     (`<rootDir>/playbook-policies/<brainDigest>.json`, mode 0600) via async `node:fs/promises`.
 *   - Generates fail-closed `SessionStart` + `PreToolUse` Python guard logic shared by both
 *     `broker_pretool_guard.py` (live ToolBroker) and standalone `swarm_playbook_guard.py`.
 */
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  ANTIGRAVITY_READ_ONLY_DIRECT_MCP_TOOLS,
  ANTIGRAVITY_READ_ONLY_GUARD_UNAVAILABLE,
  ANTIGRAVITY_READ_ONLY_HOOK_GROUP,
  ANTIGRAVITY_READ_ONLY_MCP_TOOLS,
  ANTIGRAVITY_READ_ONLY_NATIVE_TOOLS,
  type AntigravityReadOnlyGuardArtifacts,
  atomicWriteVerifiedMode400,
  formatShellPath,
  resolveAntigravityReadOnlyPythonBin,
} from './antigravityReadOnlyGuard.js'
import {
  enforceCanonicalPlaybookPolicyFloor,
  type TrustedSwarmPlaybookPolicy,
} from './swarmPlaybookExpand.js'

export const ANTIGRAVITY_SWARM_PLAYBOOK_GUARD_SCRIPT_NAME = 'swarm_playbook_guard.py'
export const ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED = 'ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED'
export const ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED = 'ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED'

const activePoliciesByBrainDir = new Map<string, TrustedSwarmPlaybookPolicy>()

export function hasEnforcedSwarmPlaybookReadOnly(
  policy: TrustedSwarmPlaybookPolicy | null | undefined,
): policy is TrustedSwarmPlaybookPolicy {
  if (!policy) return false
  return Boolean(
    policy.coordinatorReadOnly ||
      policy.allWorkersReadOnly ||
      policy.readOnly ||
      policy.readOnlyRoles.length > 0,
  )
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code
    return typeof c === 'string' ? c : undefined
  }
  return undefined
}

function parseStoredPlaybookPolicy(raw: string): TrustedSwarmPlaybookPolicy | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const playbookId = typeof rec.playbookId === 'string' ? rec.playbookId.trim() : ''
    if (!playbookId) return null
    const readOnlyRoles = Array.isArray(rec.readOnlyRoles)
      ? rec.readOnlyRoles
          .filter((r): r is string => typeof r === 'string')
          .map((r) => r.trim().toLowerCase())
          .filter(Boolean)
      : []
    return enforceCanonicalPlaybookPolicyFloor({
      playbookId,
      ...(rec.coordinatorReadOnly === true ? { coordinatorReadOnly: true } : {}),
      allWorkersReadOnly: rec.allWorkersReadOnly === true,
      readOnlyRoles,
      ...(rec.readOnly === true ? { readOnly: true } : {}),
    })
  } catch (err) {
    void err
    return null
  }
}

type PersistedFileState<T> =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt'; readonly reason: string }
  | { readonly kind: 'ok'; readonly value: T }

async function inspectVerifiedJsonFile<T>(
  filePath: string,
  parse: (raw: string) => T | null,
): Promise<PersistedFileState<T>> {
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(filePath)
  } catch (err) {
    if (getErrCode(err) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'corrupt', reason: String((err as Error)?.message ?? err) }
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 65_536) {
    return { kind: 'corrupt', reason: 'invalid_stat_or_symlink' }
  }
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = parse(raw)
    return parsed !== null ? { kind: 'ok', value: parsed } : { kind: 'corrupt', reason: 'invalid_json' }
  } catch (err) {
    return { kind: 'corrupt', reason: String((err as Error)?.message ?? err) }
  }
}

async function writeVerifiedJsonFile0600<T>(
  dirPath: string,
  filePath: string,
  payload: unknown,
  parse: (raw: string) => T | null,
): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  const dirSt = await lstat(dirPath)
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error('policy_dir_not_regular_directory')
  const tmpFile = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    await writeFile(tmpFile, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpFile, filePath)
  } catch (err) {
    await unlink(tmpFile).catch((e) => { void e })
    throw err
  }
  const check = await inspectVerifiedJsonFile(filePath, parse)
  if (check.kind !== 'ok') throw new Error(`readback_verification_failed:${check.kind}`)
}

async function unlinkIfPresentStrict(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (err) {
    if (getErrCode(err) !== 'ENOENT') throw err
  }
}

function parseMetaId(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const id = (parsed as Record<string, unknown>).playbookId
    return typeof id === 'string' && id.trim() ? id.trim() : null
  } catch (err) {
    void err
    return null
  }
}

async function recoverPersistedPlaybookPolicy(
  brainKey: string,
  metaFile: string,
  policyFile: string,
  expectedPlaybookId?: string,
): Promise<TrustedSwarmPlaybookPolicy | null> {
  const cached = activePoliciesByBrainDir.get(brainKey)
  if (cached) return cached
  const [metaState, policyState] = await Promise.all([
    inspectVerifiedJsonFile(metaFile, parseMetaId),
    inspectVerifiedJsonFile(policyFile, parseStoredPlaybookPolicy),
  ])
  if (metaState.kind === 'corrupt') {
    throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED}: corrupt playbook metadata (${metaState.reason})`)
  }
  if (policyState.kind === 'corrupt') {
    throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED}: corrupt playbook policy (${policyState.reason})`)
  }
  const requiredId = expectedPlaybookId?.trim() || (metaState.kind === 'ok' ? metaState.value : '')
  if (policyState.kind === 'missing') {
    if (requiredId) {
      throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED}: missing persisted policy for constrained playbook ${requiredId}`)
    }
    return null
  }
  if (!hasEnforcedSwarmPlaybookReadOnly(policyState.value)) {
    throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED}: recovered policy missing read-only constraints`)
  }
  if (requiredId && policyState.value.playbookId !== requiredId) {
    throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED}: policy mismatch (${policyState.value.playbookId} !== ${requiredId})`)
  }
  activePoliciesByBrainDir.set(brainKey, policyState.value)
  return policyState.value
}

export async function syncLocalAntigravitySwarmPlaybookPolicy(opts: {
  readonly rootDir: string
  readonly sessionBrainDir: string
  readonly swarmRequested: boolean
  readonly resolvedPolicy: TrustedSwarmPlaybookPolicy | null
  readonly expectedPlaybookId?: string
}): Promise<TrustedSwarmPlaybookPolicy | null> {
  const brainKey = opts.sessionBrainDir
  const slug = basename(brainKey).replace(/[^A-Za-z0-9._-]/g, '_')
  if (!slug) return null
  const metaDir = join(opts.rootDir, 'playbook-meta')
  const metaFile = join(metaDir, `${slug}.json`)
  const policyDir = join(opts.rootDir, 'playbook-policies')
  const policyFile = join(policyDir, `${slug}.json`)

  const canonicalResolved =
    opts.resolvedPolicy !== null
      ? (enforceCanonicalPlaybookPolicyFloor(opts.resolvedPolicy) ?? opts.resolvedPolicy)
      : null

  if (!opts.swarmRequested || (canonicalResolved !== null && !hasEnforcedSwarmPlaybookReadOnly(canonicalResolved))) {
    activePoliciesByBrainDir.delete(brainKey)
    try {
      await unlinkIfPresentStrict(policyFile)
      await unlinkIfPresentStrict(metaFile)
    } catch (err) {
      throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED}: failed clearing policy: ${String((err as Error)?.message ?? err)}`)
    }
    return null
  }

  if (canonicalResolved !== null) {
    activePoliciesByBrainDir.delete(brainKey)
    try {
      await writeVerifiedJsonFile0600(metaDir, metaFile, { playbookId: canonicalResolved.playbookId }, parseMetaId)
      await writeVerifiedJsonFile0600(policyDir, policyFile, canonicalResolved, parseStoredPlaybookPolicy)
    } catch (err) {
      activePoliciesByBrainDir.delete(brainKey)
      throw new Error(`${ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED}: ${String((err as Error)?.message ?? err)}`)
    }
    activePoliciesByBrainDir.set(brainKey, canonicalResolved)
    return canonicalResolved
  }

  return recoverPersistedPlaybookPolicy(brainKey, metaFile, policyFile, opts.expectedPlaybookId)
}

export function lookupActiveLocalSwarmPlaybookPolicy(
  sessionBrainDir: string,
): TrustedSwarmPlaybookPolicy | null {
  return activePoliciesByBrainDir.get(sessionBrainDir) ?? null
}

export function clearAllLocalSwarmPlaybookPoliciesForTests(): void {
  activePoliciesByBrainDir.clear()
}

const SWARM_PLAYBOOK_GUARD_PY_FUNCTIONS = `
def _read_regular_file_nofol(path_str, max_bytes=524288):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path_str, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return None
        chunks = []
        rem = st.st_size
        while rem > 0:
            buf = os.read(fd, min(65536, rem))
            if not buf:
                break
            chunks.append(buf)
            rem -= len(buf)
        return b"".join(chunks).decode("utf-8", errors="strict")
    finally:
        os.close(fd)


def _extract_hook_conv_id(payload):
    found = []
    for key in ("conversationId", "conversation_id"):
        val = payload.get(key)
        if val is not None:
            if not isinstance(val, str) or not val.strip() or val.strip() != val:
                return None
            found.append(val)
    if not found:
        return None
    first = found[0]
    if any(x != first for x in found[1:]):
        return None
    return first


def _parse_candidate_roster(entry, m_path):
    try:
        raw = _read_regular_file_nofol(m_path)
        doc = json.loads(raw) if raw is not None else None
    except Exception:
        return ("corrupt", None)
    if not isinstance(doc, dict):
        return ("corrupt", None)
    entry_lower = entry.strip().lower()
    explicit_sid = str(doc.get("swarm_id") or doc.get("swarmId") or "").strip().lower()
    if explicit_sid and explicit_sid != entry_lower:
        return ("skip", None)
    members_map = doc.get("members") if isinstance(doc.get("members"), dict) else doc
    coord_rec = members_map.get("coordinator")
    if not isinstance(coord_rec, dict):
        return ("skip", None)
    coord_role = str(coord_rec.get("role") or "").strip().lower()
    if coord_role and coord_role != "coordinator":
        return ("skip", None)
    c_cid = str(coord_rec.get("conversation_id") or coord_rec.get("conversationId") or "").strip()
    if c_cid and c_cid.lower() != entry_lower:
        return ("skip", None)
    auth_coord_cid = c_cid or entry.strip()
    children = {}
    for m_name, m_val in members_map.items():
        if not isinstance(m_val, dict):
            continue
        m_role = str(m_val.get("role") or "").strip().lower()
        m_cid = str(m_val.get("conversation_id") or m_val.get("conversationId") or "").strip()
        m_cid_lower = m_cid.lower()
        is_coord_entry = str(m_name).strip().lower() == "coordinator" or m_role == "coordinator"
        if is_coord_entry:
            if m_cid_lower and m_cid_lower != entry_lower:
                return ("skip", None)
            continue
        if m_cid_lower == entry_lower:
            return ("skip", None)
        if m_cid_lower:
            children[m_cid_lower] = (str(m_name), m_val)
    return ("ok", {
        "owner_lower": auth_coord_cid.lower(),
        "coord_cid": auth_coord_cid,
        "coord_rec": coord_rec,
        "children": children,
    })


def _resolve_bound_root_role(conv_lower, bound_root, candidates, parents_of, roots):
    bound_lower = bound_root.lower()
    if parents_of.get(bound_lower):
        return ("conflict", "", None, "")
    root_cand = candidates.get(bound_lower)
    if root_cand is None:
        if conv_lower == bound_lower:
            if parents_of.get(conv_lower):
                return ("conflict", "", None, "")
            return ("coordinator", "coordinator", None, bound_root)
        return ("unregistered_child", "", None, bound_root)
    root_cid = root_cand["coord_cid"]
    if conv_lower == bound_lower:
        return ("coordinator", "coordinator", root_cand["coord_rec"], root_cid)
    if conv_lower in root_cand["children"]:
        other_root_parents = [p for p in parents_of.get(conv_lower, ()) if p in roots and p != bound_lower]
        if other_root_parents:
            return ("conflict", "", None, "")
        m_name, m_val = root_cand["children"][conv_lower]
        return ("worker", m_name, m_val, root_cid)
    return ("unregistered_child", "", None, root_cid)


def _scan_brain_rosters_for_conv(conv_id):
    if not SWARM_BRAIN_DIR or not os.path.exists(SWARM_BRAIN_DIR):
        return ("not_found", "", None, "")
    if os.path.islink(SWARM_BRAIN_DIR) or not os.path.isdir(SWARM_BRAIN_DIR):
        return ("corrupt", "", None, "")
    candidates = {}
    for entry in sorted(os.listdir(SWARM_BRAIN_DIR)):
        conv_dir = os.path.join(SWARM_BRAIN_DIR, entry)
        if os.path.islink(conv_dir) or not os.path.isdir(conv_dir):
            continue
        sys_dir = os.path.join(conv_dir, ".system_generated")
        swarm_dir = os.path.join(sys_dir, "swarm")
        m_path = os.path.join(swarm_dir, "members.json")
        if not os.path.lexists(m_path):
            continue
        if os.path.islink(sys_dir) or os.path.islink(swarm_dir) or os.path.islink(m_path):
            return ("corrupt", "", None, "")
        status, parsed = _parse_candidate_roster(entry, m_path)
        if status == "corrupt":
            return ("corrupt", "", None, "")
        if status == "ok" and parsed is not None:
            candidates[parsed["owner_lower"]] = parsed

    parents_of = {}
    for owner_lower, cand in candidates.items():
        for child_lower in cand["children"]:
            if child_lower != owner_lower:
                parents_of.setdefault(child_lower, []).append(owner_lower)
    roots = [owner_lower for owner_lower in candidates if not parents_of.get(owner_lower)]
    conv_lower = conv_id.strip().lower()
    bound_root = _read_or_bind_root_conv("", False)
    if bound_root:
        return _resolve_bound_root_role(conv_lower, bound_root, candidates, parents_of, roots)
    if not candidates:
        return ("not_found", "", None, "")
    if len(roots) != 1:
        return ("conflict", "", None, "")
    root_lower = roots[0]
    root_cand = candidates[root_lower]
    root_cid = root_cand["coord_cid"]
    if conv_lower == root_lower:
        return ("coordinator", "coordinator", root_cand["coord_rec"], root_cid)
    if conv_lower in root_cand["children"]:
        m_name, m_val = root_cand["children"][conv_lower]
        return ("worker", m_name, m_val, root_cid)
    return ("unregistered_child", "", None, root_cid)


def _read_or_bind_root_conv(candidate_conv, allow_bind):
    if SWARM_KNOWN_ROOT_CONV:
        return SWARM_KNOWN_ROOT_CONV
    if not SWARM_ROOT_CONV_FILE:
        return ""
    if os.path.lexists(SWARM_ROOT_CONV_FILE):
        try:
            raw = _read_regular_file_nofol(SWARM_ROOT_CONV_FILE, 256)
            return raw.strip() if raw else ""
        except Exception:
            return ""
    if not allow_bind or not candidate_conv:
        return ""
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(SWARM_ROOT_CONV_FILE, flags, 0o600)
        try:
            os.write(fd, (candidate_conv + "\\n").encode("utf-8"))
        finally:
            os.close(fd)
        return candidate_conv
    except FileExistsError:
        try:
            raw = _read_regular_file_nofol(SWARM_ROOT_CONV_FILE, 256)
            return raw.strip() if raw else ""
        except Exception:
            return ""
    except Exception:
        return ""


def _handle_session_start_if_needed(payload):
    if payload.get("hookEventName") != "SessionStart":
        return False
    if SWARM_PLAYBOOK_POLICY is not None:
        cid = _extract_hook_conv_id(payload)
        if cid:
            scan_kind, _, _, _ = _scan_brain_rosters_for_conv(cid)
            if scan_kind in ("not_found", "coordinator"):
                _read_or_bind_root_conv(cid, True)
    _emit({})
    return True


def _name_matches_readonly_role(member_name, member_entry):
    if SWARM_PLAYBOOK_POLICY is None:
        return False
    if SWARM_PLAYBOOK_POLICY.get("allWorkersReadOnly") is True:
        return True
    norm = (member_name or "").strip().lower()
    roles = SWARM_PLAYBOOK_POLICY.get("readOnlyRoles") or ()
    for role in roles:
        if norm == role or (norm.startswith(role + "-") and norm[len(role) + 1:].isdigit()):
            return True
    if isinstance(member_entry, dict):
        if member_entry.get("read_only") is True:
            return True
        m_role = str(member_entry.get("role") or "").strip().lower()
        if m_role in ("verifier", "narrator", "monitor"):
            return True
    return False


def _is_protected_swarm_metadata_path(raw_path):
    if not isinstance(raw_path, str):
        return False
    slashed = raw_path.strip().replace("\\\\", "/")
    if not slashed:
        return False
    norm = posixpath.normpath(slashed).lower()
    return (
        "/.system_generated/swarm" in norm
        or "/playbook-policies" in norm
        or "/turn-creds" in norm
    )


def _local_swarm_playbook_check(payload, name, args):
    if SWARM_PLAYBOOK_POLICY is None:
        return None
    if name in CUSTOM_AGENT_WRITE_TOOLS and isinstance(args, dict):
        for key in CUSTOM_AGENT_PATH_KEYS:
            if key in args and _is_protected_swarm_metadata_path(args[key]):
                return "swarm_playbook_metadata_write_forbidden"
    conv_id = _extract_hook_conv_id(payload)
    if not conv_id:
        return "swarm_playbook_missing_conversation_id"
    scan_kind, member_name, member_entry, seen_coord_conv = _scan_brain_rosters_for_conv(conv_id)
    if scan_kind == "corrupt":
        return "swarm_playbook_corrupt_roster"
    role_kind = scan_kind
    if role_kind == "not_found":
        root_conv = seen_coord_conv or _read_or_bind_root_conv(conv_id, True)
        if not root_conv:
            return "swarm_playbook_root_conv_unavailable"
        role_kind = "coordinator" if conv_id.lower() == root_conv.lower() else "unregistered_child"

    if name == "swarm" and isinstance(args, dict):
        sw_action = str(args.get("action") or "").strip().lower()
        if sw_action == "add":
            target_name = str(args.get("name") or "").strip()
            ws = str(args.get("workspace") or "inherit").strip().lower() or "inherit"
            if _name_matches_readonly_role(target_name, None) and ws != "inherit":
                return "swarm_playbook_readonly_workspace_forbidden:" + ws

    if role_kind == "coordinator":
        is_ro = bool(SWARM_PLAYBOOK_POLICY.get("coordinatorReadOnly"))
    elif role_kind == "worker":
        is_ro = _name_matches_readonly_role(member_name, member_entry)
    else:
        is_ro = True
    if not is_ro:
        return None

    if name in ("read_board", "post_message", "swarm_wait"):
        return None
    if name == "swarm" and isinstance(args, dict):
        sw_action = str(args.get("action") or "").strip().lower()
        allowed_sw = (
            ("status", "models", "title", "add", "kill", "model")
            if role_kind == "coordinator"
            else ("status", "models")
        )
        if sw_action in allowed_sw:
            return None
        return "swarm_playbook_readonly_forbidden:swarm:" + (sw_action or "unknown")

    ro_err = _local_read_only_check(name, args)
    if ro_err is not None:
        return "swarm_playbook_readonly_forbidden:" + name
    return None
`

export function buildSwarmPlaybookGuardPySection(opts: {
  readonly policy: TrustedSwarmPlaybookPolicy | null
  readonly sessionBrainDir?: string
  readonly rootConvFile?: string
  readonly knownRootConvId?: string
}): string {
  const active = hasEnforcedSwarmPlaybookReadOnly(opts.policy) ? opts.policy : null
  const pyPolicy = active
    ? `{\n    "playbookId": ${JSON.stringify(active.playbookId)},\n    "coordinatorReadOnly": ${active.coordinatorReadOnly ? 'True' : 'False'},\n    "allWorkersReadOnly": ${active.allWorkersReadOnly ? 'True' : 'False'},\n    "readOnlyRoles": (${active.readOnlyRoles.map((r) => JSON.stringify(r)).join(', ')}${active.readOnlyRoles.length === 1 ? ',' : ''}),\n}`
    : 'None'
  return [
    `SWARM_PLAYBOOK_POLICY = ${pyPolicy}`,
    `SWARM_BRAIN_DIR = ${JSON.stringify(active ? (opts.sessionBrainDir ?? '') : '')}`,
    `SWARM_ROOT_CONV_FILE = ${JSON.stringify(active ? (opts.rootConvFile ?? '') : '')}`,
    `SWARM_KNOWN_ROOT_CONV = ${JSON.stringify(active ? (opts.knownRootConvId ?? '') : '')}`,
    SWARM_PLAYBOOK_GUARD_PY_FUNCTIONS,
  ].join('\n')
}

export function buildAntigravityHookEventsConfig(opts: {
  readonly groupName: string
  readonly pythonBin: string
  readonly scriptPath: string
  readonly timeoutSec: number
  readonly includeSessionStart: boolean
}): Record<string, unknown> {
  const command = `${formatShellPath(opts.pythonBin)} -I -B ${formatShellPath(opts.scriptPath)}`
  const timeout = Math.max(5, Math.floor(opts.timeoutSec))
  return {
    [opts.groupName]: {
      ...(opts.includeSessionStart ? { SessionStart: [{ type: 'command', command, timeout: 5 }] } : {}),
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [{ type: 'command', command, timeout }],
        },
      ],
    },
  }
}

function formatPySetLiteral(items: readonly string[]): string {
  return items.map((item) => `    ${JSON.stringify(item)},`).join('\n')
}

const STANDALONE_SWARM_PLAYBOOK_MAIN_PY = `
def main():
    raw = sys.stdin.read()
    if not raw or not raw.strip():
        _deny("swarm_playbook_invalid_payload")
        return
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        _deny("swarm_playbook_invalid_payload")
        return
    if _handle_session_start_if_needed(payload):
        return
    calls = []
    for k in ("toolCall", "tool_call"):
        if k in payload and payload[k] is not None:
            if not isinstance(payload[k], dict):
                _deny("swarm_playbook_invalid_payload")
                return
            calls.append(payload[k])
    names = [c[k] for c in calls for k in ("name", "tool_name", "toolName") if k in c and c[k] is not None]
    names += [payload[k] for k in ("tool_name", "toolName") if k in payload and payload[k] is not None]
    if not names or any(not isinstance(n, str) or not n or n.strip() != n or n != names[0] for n in names):
        _deny("swarm_playbook_invalid_payload")
        return
    found_args = [c[k] for c in calls for k in ("args", "arguments", "input") if k in c and c[k] is not None]
    found_args += [payload[k] for k in ("tool_input", "toolInput") if k in payload and payload[k] is not None]
    if any(not isinstance(a, dict) for a in found_args) or (len(found_args) > 1 and any(a != found_args[0] for a in found_args[1:])):
        _deny("swarm_playbook_invalid_payload")
        return
    args = found_args[0] if found_args else {}
    err = _local_swarm_playbook_check(payload, names[0], args)
    if err is not None:
        _deny(err)
        return
    _allow()

if __name__ == "__main__":
    try:
        main()
    except Exception:
        _deny("swarm_playbook_fatal")
`

function buildStandaloneSwarmPlaybookGuardPy(pySection: string): string {
  const nativeTools = [...ANTIGRAVITY_READ_ONLY_NATIVE_TOOLS, 'search_extra_tools']
  return `#!/usr/bin/env python3
import json
import os
import posixpath
import re
import stat
import sys

BUILTIN_SUBAGENT_TYPES = frozenset({"self", "research", "browser", "image-generator"})
CUSTOM_AGENT_WRITE_TOOLS = frozenset({"write_file", "edit_file", "sed_file", "notebook_edit", "write_to_file", "replace_file_content", "multi_replace_file_content"})
CUSTOM_AGENT_PATH_KEYS = ("Path", "path", "file_path", "filePath", "TargetFile", "target_file", "AbsolutePath", "absolute_path", "File", "file", "NotebookPath", "notebook_path")
CUSTOM_AGENT_DIR_RE = re.compile(r"(?:^|/)(?:(?:\\.agents|\\.agent|_agents|_agent)/agents|\\.gemini/(?:config|antigravity-cli)/agents)(?:/|$)", re.IGNORECASE)
ALLOWED_NATIVE_TOOLS = frozenset({
${formatPySetLiteral(nativeTools)}
})
ALLOWED_DIRECT_MCP_TOOLS = frozenset({
${formatPySetLiteral(ANTIGRAVITY_READ_ONLY_DIRECT_MCP_TOOLS)}
})
ALLOWED_CALL_MCP_TOOLS = frozenset({
${formatPySetLiteral(ANTIGRAVITY_READ_ONLY_MCP_TOOLS)}
})

def _emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\\n")
    sys.stdout.flush()

def _allow():
    _emit({"decision": "allow"})

def _deny(reason):
    _emit({"decision": "deny", "reason": str(reason or "swarm_playbook_denied")})

def _local_read_only_check(name, args):
    if name in ALLOWED_NATIVE_TOOLS or name in ALLOWED_DIRECT_MCP_TOOLS:
        return None
    if name == "call_mcp_tool" and isinstance(args, dict):
        s_keys = [k for k in ("ServerName", "server_name", "serverName") if k in args]
        t_keys = [k for k in ("ToolName", "tool_name", "toolName") if k in args]
        if len(s_keys) == 1 and len(t_keys) == 1 and args[s_keys[0]] == "openclaude-memory" and args[t_keys[0]] in ALLOWED_CALL_MCP_TOOLS:
            return None
    return "readonly_turn_forbidden:" + name

${pySection}
${STANDALONE_SWARM_PLAYBOOK_MAIN_PY}`
}

export function installAntigravitySwarmPlaybookGuard(opts: {
  readonly launchHome: string
  readonly configDir: string
  readonly credDir?: string
  readonly ensurePrivateDir?: (dir: string) => string
  readonly tokenFilePrefix?: string
  readonly policy: TrustedSwarmPlaybookPolicy
  readonly sessionBrainDir: string
  readonly knownRootConvId?: string
  readonly pythonBinCandidates?: readonly string[]
}): AntigravityReadOnlyGuardArtifacts {
  if (!opts.sessionBrainDir) {
    throw new Error(`${ANTIGRAVITY_READ_ONLY_GUARD_UNAVAILABLE}: missing sessionBrainDir for swarm playbook guard`)
  }
  const pythonBin = resolveAntigravityReadOnlyPythonBin(opts.pythonBinCandidates)
  const credBase = opts.credDir ?? opts.launchHome
  opts.ensurePrivateDir?.(credBase)
  const prefix = opts.tokenFilePrefix ? `${opts.tokenFilePrefix.replace(/[^A-Za-z0-9._-]/g, '_')}-` : ''
  const pySection = buildSwarmPlaybookGuardPySection({
    policy: opts.policy,
    sessionBrainDir: opts.sessionBrainDir,
    rootConvFile: join(credBase, `${prefix}swarm-root-conv`),
    knownRootConvId: opts.knownRootConvId,
  })
  const guardScriptPath = join(opts.launchHome, ANTIGRAVITY_SWARM_PLAYBOOK_GUARD_SCRIPT_NAME)
  const guardScriptSha256 = atomicWriteVerifiedMode400(
    guardScriptPath,
    buildStandaloneSwarmPlaybookGuardPy(pySection),
  )
  const hooksConfig = buildAntigravityHookEventsConfig({
    groupName: ANTIGRAVITY_READ_ONLY_HOOK_GROUP,
    pythonBin,
    scriptPath: guardScriptPath,
    timeoutSec: 5,
    includeSessionStart: true,
  })
  const hooksConfigPath = join(opts.configDir, 'hooks.json')
  const hooksConfigSha256 = atomicWriteVerifiedMode400(
    hooksConfigPath,
    `${JSON.stringify(hooksConfig)}\n`,
  )
  return {
    pythonBin,
    guardScriptPath,
    guardScriptSha256,
    hooksConfigPath,
    hooksConfigSha256,
  }
}
