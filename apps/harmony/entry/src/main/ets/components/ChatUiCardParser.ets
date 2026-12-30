import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import {
  isBrowserHandoffType,
  MarkdownBlock,
  MediaAttachment
} from '../model/Models';

const MAX_UPLOAD_BYTES: number = 20 * 1024 * 1024;

export class QuickPromptCard {
  tag: string = '';
  title: string = '';
  desc: string = '';
  prompt: string = '';
}

interface UiKvEntryJson {
  key?: string;
  label?: string;
  name?: string;
  value?: string | number | boolean;
  text?: string;
  desc?: string;
}

interface UiStatEntryJson {
  label?: string;
  title?: string;
  name?: string;
  value?: string | number;
  number?: string | number;
  delta?: string | number;
  change?: string | number;
  trend?: string;
  unit?: string;
  desc?: string;
  subtitle?: string;
}

interface UiStepEntryJson {
  title?: string;
  label?: string;
  name?: string;
  desc?: string;
  description?: string;
  detail?: string;
  text?: string;
  status?: string;
}

interface UiCardEntryJson {
  title?: string;
  label?: string;
  name?: string;
  subtitle?: string;
  desc?: string;
  description?: string;
  text?: string;
  badge?: string;
  tag?: string;
  meta?: string;
  value?: string | number;
}

interface UiTableColObjJson {
  key?: string;
  label?: string;
  title?: string;
  name?: string;
}

interface UiPayloadJson {
  type?: string;
  title?: string;
  heading?: string;
  name?: string;
  subtitle?: string;
  summary?: string;
  impact?: string;
  description?: string;
  text?: string;
  content?: string;
  message?: string;
  body?: string;
  variant?: string;
  tone?: string;
  level?: string;
  riskLevel?: string;
  risk_level?: string;
  status?: string;
  ticketId?: string;
  ticket_id?: string;
  id?: string;
  identifier?: string;
  reference?: string;
  proposalId?: string;
  proposal_id?: string;
  action?: string;
  route?: string;
  path?: string;
  url?: string;
  reason?: string;
  action_label?: string;
  actionLabel?: string;
  continue_label?: string;
  continueLabel?: string;
  continue_prompt?: string;
  continuePrompt?: string;
  approve_label?: string;
  approveLabel?: string;
  reject_label?: string;
  rejectLabel?: string;
  items?: UiKvEntryJson[];
  rows?: string[][];
  pairs?: UiKvEntryJson[];
  stats?: UiStatEntryJson[];
  metrics?: UiStatEntryJson[];
  steps?: UiStepEntryJson[];
  cards?: UiCardEntryJson[];
  headers?: string[];
  columns?: string[];
}

interface UiPayloadStatAltJson {
  items?: UiStatEntryJson[];
}

interface UiPayloadStepAltJson {
  items?: UiStepEntryJson[];
}

interface UiPayloadCardAltJson {
  items?: UiCardEntryJson[];
}

interface UiPayloadKvRowsAltJson {
  rows?: UiKvEntryJson[];
}

interface UiPayloadColObjAltJson {
  columns?: UiTableColObjJson[];
}

interface UiPayloadObjRowsAltJson {
  rows?: Array<string[] | Record<string, string | number | boolean | null | undefined>>;
}

export class UiKvItem {
  label: string = '';
  value: string = '';
}

export class UiStatItem {
  label: string = '';
  value: string = '';
  delta: string = '';
}

export class UiStepItem {
  title: string = '';
  desc: string = '';
  status: string = '';
}

export class UiSubCardItem {
  title: string = '';
  desc: string = '';
  badge: string = '';
}

export class ParsedUiCard {
  kind: string = 'summary'; // 'streaming_placeholder' | 'browser_handoff' | 'approval' | 'callout' | 'kv' | 'stats' | 'steps' | 'cards' | 'table' | 'summary'
  rawType: string = '';
  title: string = '';
  subtitle: string = '';
  body: string = '';
  tone: string = 'info';
  handoffUrl: string = '';
  handoffHost: string = '';
  handoffPath: string = '';
  handoffIsHttps: boolean = true;
  handoffReason: string = '';
  handoffActionLabel: string = '';
  handoffContinueLabel: string = '';
  handoffContinuePrompt: string = '';
  approvalTicketId: string = '';
  approvalStatus: string = '';
  approvalRiskLevel: string = '';
  approvalAction: string = '';
  approvalApproveLabel: string = '';
  approvalRejectLabel: string = '';
  kvItems: UiKvItem[] = [];
  statItems: UiStatItem[] = [];
  stepItems: UiStepItem[] = [];
  cardItems: UiSubCardItem[] = [];
  tableHeaders: string[] = [];
  tableRows: string[][] = [];
}

export function isSystemActionUiCardType(rawType: string): boolean {
  const lower: string = rawType.trim().toLowerCase();
  return lower === 'system_action' || lower === 'system_proposal';
}

export function isApprovalUiCardType(rawType: string): boolean {
  const lower: string = rawType.trim().toLowerCase();
  return (
    lower === 'task_approval' ||
    lower === 'governance_approval' ||
    isSystemActionUiCardType(lower)
  );
}

export function isApprovalStatusSettled(localDecision: string, statusRaw: string): boolean {
  if (localDecision.length > 0) {
    return true;
  }
  const st: string = statusRaw.trim().toLowerCase();
  return (
    st === 'approved' ||
    st === 'accepted' ||
    st === 'applied' ||
    st === 'confirmed' ||
    st === 'done' ||
    st === 'completed' ||
    st === 'rejected' ||
    st === 'denied' ||
    st === 'cancelled' ||
    st === 'canceled' ||
    st === 'expired'
  );
}

export function isApprovalStatusApproved(localDecision: string, statusRaw: string): boolean {
  if (localDecision === 'approved') {
    return true;
  }
  if (localDecision === 'rejected') {
    return false;
  }
  const st: string = statusRaw.trim().toLowerCase();
  return (
    st === 'approved' ||
    st === 'accepted' ||
    st === 'applied' ||
    st === 'confirmed' ||
    st === 'done' ||
    st === 'completed'
  );
}

export function formatApprovalStatusLabel(localDecision: string, statusRaw: string): string {
  if (localDecision === 'approved') {
    return '已批准';
  }
  if (localDecision === 'rejected') {
    return '已拒绝';
  }
  const st: string = statusRaw.trim().toLowerCase();
  if (
    st === 'approved' ||
    st === 'accepted' ||
    st === 'applied' ||
    st === 'confirmed' ||
    st === 'done' ||
    st === 'completed'
  ) {
    return '已批准';
  }
  if (st === 'rejected' || st === 'denied') {
    return '已拒绝';
  }
  if (st === 'cancelled' || st === 'canceled') {
    return '已取消';
  }
  if (st === 'expired') {
    return '已过期';
  }
  if (st === 'pending' || st === 'waiting' || st === 'waiting_human' || st === 'backlog') {
    return '待确认';
  }
  return '';
}

export function formatApprovalRiskLabel(riskRaw: string): string {
  const lower: string = riskRaw.trim().toLowerCase();
  if (lower === 'high' || lower === 'critical' || lower === 'severe' || lower === '高' || lower === '高风险') {
    return '高风险';
  }
  if (lower === 'medium' || lower === 'moderate' || lower === '中' || lower === '中风险') {
    return '中风险';
  }
  if (lower === 'low' || lower === '低' || lower === '低风险') {
    return '低风险';
  }
  return riskRaw.trim();
}

export function isApprovalHighRiskLevel(riskRaw: string): boolean {
  const lower: string = riskRaw.trim().toLowerCase();
  return lower === 'high' || lower === 'critical' || lower === 'severe' || lower === '高' || lower === '高风险';
}

function safeStr(v: string | undefined): string {
  return v !== undefined && typeof v === 'string' ? v.trim() : '';
}

function safeValStr(v: string | number | boolean | undefined): string {
  if (v === undefined || v === null) {
    return '';
  }
  if (typeof v === 'string') {
    return v.trim();
  }
  if (typeof v === 'number') {
    return v.toString();
  }
  if (typeof v === 'boolean') {
    return v ? '是' : '否';
  }
  return '';
}

function firstNonEmpty(a: string, b: string, c: string = ''): string {
  if (a.length > 0) {
    return a;
  }
  if (b.length > 0) {
    return b;
  }
  return c;
}

function sanitizeInteractiveTitle(raw: string): string {
  const trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return '交互视图';
  }
  if (trimmed.toLowerCase().indexOf('openui') >= 0) {
    return '交互视图';
  }
  return trimmed;
}

export function parseUiCardBlock(block: MarkdownBlock): ParsedUiCard {
  const card: ParsedUiCard = new ParsedUiCard();
  const blockUiType: string = block.uiType.trim().toLowerCase();
  card.rawType = blockUiType;

  if (
    blockUiType === 'streaming_placeholder' ||
    blockUiType === 'streaming' ||
    blockUiType === 'loading'
  ) {
    card.kind = 'streaming_placeholder';
    card.title = '正在生成交互视图…';
    return card;
  }

  const rawJson: string = block.uiPayloadJson.trim().length > 0 ? block.uiPayloadJson.trim() : block.text.trim();

  if (block.type === 'openui' || block.language.toLowerCase() === 'openui') {
    card.kind = 'summary';
    card.rawType = 'interactive';
    card.title = '交互视图';
    card.subtitle = '包含交互式布局，可在完整网页中查看全部内容';
    if (rawJson.startsWith('{')) {
      try {
        const obj: UiPayloadJson = JSON.parse(rawJson) as UiPayloadJson;
        const t: string = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
        if (t.length > 0) {
          card.title = sanitizeInteractiveTitle(t);
        }
        const sub: string = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));
        if (sub.length > 0 && sub.toLowerCase().indexOf('openui') < 0) {
          card.subtitle = sub;
        }
      } catch (_err) {
        // Ignore parse failures and keep clean summary fallback
      }
    }
    return card;
  }

  if (rawJson.length === 0 || !rawJson.startsWith('{')) {
    card.kind = 'summary';
    card.title = '交互视图';
    card.subtitle = '可在完整网页中查看全部交互内容';
    return card;
  }

  try {
    const rawParsed: Object = JSON.parse(rawJson) as Object;
    const obj: UiPayloadJson = rawParsed as UiPayloadJson;
    const resolvedType: string = firstNonEmpty(blockUiType, safeStr(obj.type).toLowerCase());
    card.rawType = resolvedType;
    card.title = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
    card.subtitle = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));

    if (isBrowserHandoffType(resolvedType)) {
      card.kind = 'browser_handoff';
      if (card.title.length === 0) {
        card.title = '需要你接管云端浏览器';
      }
      if (card.subtitle.length === 0) {
        card.subtitle = '云端浏览器与助手共享同一会话与登录态，完成后即可交还继续';
      }
      const rawUrl: string = firstNonEmpty(safeStr(obj.url), safeStr(obj.route), safeStr(obj.path));
      card.handoffUrl = rawUrl;
      if (rawUrl.length > 0) {
        card.handoffIsHttps = rawUrl.toLowerCase().startsWith('https://');
        const protoIdx: number = rawUrl.indexOf('://');
        const afterProto: string = protoIdx >= 0 ? rawUrl.substring(protoIdx + 3) : rawUrl;
        const slashIdx: number = afterProto.indexOf('/');
        if (slashIdx >= 0) {
          card.handoffHost = afterProto.substring(0, slashIdx);
          card.handoffPath = afterProto.substring(slashIdx);
        } else {
          card.handoffHost = afterProto;
          card.handoffPath = '';
        }
      }
      card.handoffReason = firstNonEmpty(
        safeStr(obj.reason),
        safeStr(obj.message),
        firstNonEmpty(safeStr(obj.body), safeStr(obj.text), '当前页面需要人工完成登录、二次验证或确认操作。点击下方按钮将为你打开浏览器并接管操作。')
      );
      card.handoffActionLabel = firstNonEmpty(safeStr(obj.action_label), safeStr(obj.actionLabel), '放大并接管浏览器');
      card.handoffContinueLabel = firstNonEmpty(safeStr(obj.continue_label), safeStr(obj.continueLabel), '交还并继续');
      card.handoffContinuePrompt = firstNonEmpty(
        safeStr(obj.continue_prompt),
        safeStr(obj.continuePrompt),
        '我已完成浏览器中的操作，请继续任务。'
      );
      return card;
    }

    if (isApprovalUiCardType(resolvedType)) {
      card.kind = 'approval';
      const isSysAction: boolean = isSystemActionUiCardType(resolvedType);
      const fallbackTitle: string = resolvedType === 'system_action'
        ? '系统操作确认'
        : (resolvedType === 'system_proposal'
          ? '系统设置变更确认'
          : (resolvedType === 'governance_approval' ? '高风险操作审批' : '任务审批确认'));
      card.title = firstNonEmpty(
        safeStr(obj.title),
        safeStr(obj.heading),
        firstNonEmpty(safeStr(obj.name), fallbackTitle)
      );
      card.approvalTicketId = isSysAction
        ? firstNonEmpty(
          safeStr(obj.proposalId),
          safeStr(obj.proposal_id),
          firstNonEmpty(safeStr(obj.reference), safeStr(obj.id))
        )
        : firstNonEmpty(
          safeStr(obj.ticketId),
          safeStr(obj.ticket_id),
          firstNonEmpty(
            safeStr(obj.identifier),
            safeStr(obj.reference),
            firstNonEmpty(safeStr(obj.proposalId), safeStr(obj.proposal_id), safeStr(obj.id))
          )
        );
      card.approvalAction = safeStr(obj.action);
      card.approvalRiskLevel = firstNonEmpty(safeStr(obj.riskLevel), safeStr(obj.risk_level));
      card.approvalStatus = safeStr(obj.status);
      const defaultSubtitle: string = isSysAction
        ? '系统操作 · 需网页端安全确认'
        : (resolvedType === 'governance_approval' ? '高风险审批 · 需本人确认' : '任务审批 · 确认后执行');
      card.subtitle = firstNonEmpty(
        safeStr(obj.subtitle),
        card.approvalAction,
        defaultSubtitle
      );
      const defaultBody: string = isSysAction
        ? '该系统操作需在网页端完成安全核验后才会生效，请前往网页端查看完整变更明细并确认。'
        : '该操作需要你确认后才会执行。';
      card.body = firstNonEmpty(
        safeStr(obj.summary),
        safeStr(obj.impact),
        firstNonEmpty(
          safeStr(obj.reason),
          safeStr(obj.description),
          firstNonEmpty(
            safeStr(obj.body),
            safeStr(obj.message),
            firstNonEmpty(safeStr(obj.text), defaultBody)
          )
        )
      );
      card.approvalApproveLabel = firstNonEmpty(
        safeStr(obj.approveLabel),
        safeStr(obj.approve_label),
        '批准执行'
      );
      card.approvalRejectLabel = firstNonEmpty(
        safeStr(obj.rejectLabel),
        safeStr(obj.reject_label),
        '拒绝'
      );
      card.handoffUrl = firstNonEmpty(safeStr(obj.url), safeStr(obj.route), safeStr(obj.path));
      return card;
    }

    if (resolvedType === 'callout' || resolvedType === 'alert' || resolvedType === 'notice') {
      card.kind = 'callout';
      card.tone = firstNonEmpty(safeStr(obj.tone), safeStr(obj.variant), safeStr(obj.level)).toLowerCase();
      if (card.tone.length === 0) {
        card.tone = 'info';
      }
      card.body = firstNonEmpty(
        safeStr(obj.body),
        safeStr(obj.content),
        firstNonEmpty(safeStr(obj.text), safeStr(obj.message))
      );
      if (card.title.length === 0 && card.body.length === 0) {
        card.body = card.subtitle;
      }
      return card;
    }

    if (resolvedType === 'kv' || resolvedType === 'key_value' || resolvedType === 'keyvalue') {
      card.kind = 'kv';
      const rowsAlt: UiPayloadKvRowsAltJson = rawParsed as UiPayloadKvRowsAltJson;
      const src: UiKvEntryJson[] = obj.items !== undefined && Array.isArray(obj.items)
        ? obj.items
        : (obj.pairs !== undefined && Array.isArray(obj.pairs)
          ? obj.pairs
          : (rowsAlt.rows !== undefined && Array.isArray(rowsAlt.rows) ? rowsAlt.rows : []));
      for (let i: number = 0; i < src.length; i++) {
        const row: UiKvEntryJson = src[i];
        const kv: UiKvItem = new UiKvItem();
        kv.label = firstNonEmpty(safeStr(row.label), safeStr(row.key), safeStr(row.name));
        kv.value = firstNonEmpty(safeValStr(row.value), safeStr(row.text), safeStr(row.desc));
        if (kv.label.length > 0 || kv.value.length > 0) {
          card.kvItems.push(kv);
        }
      }
      if (card.kvItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'stats' || resolvedType === 'metrics' || resolvedType === 'kpi') {
      card.kind = 'stats';
      const statAlt: UiPayloadStatAltJson = rawParsed as UiPayloadStatAltJson;
      const src: UiStatEntryJson[] = obj.stats !== undefined && Array.isArray(obj.stats)
        ? obj.stats
        : (obj.metrics !== undefined && Array.isArray(obj.metrics)
          ? obj.metrics
          : (statAlt.items !== undefined && Array.isArray(statAlt.items) ? statAlt.items : []));
      for (let i: number = 0; i < src.length; i++) {
        const s: UiStatEntryJson = src[i];
        const item: UiStatItem = new UiStatItem();
        item.label = firstNonEmpty(safeStr(s.label), safeStr(s.title), safeStr(s.name));
        const val: string = firstNonEmpty(safeValStr(s.value), safeValStr(s.number));
        const unit: string = safeStr(s.unit);
        item.value = unit.length > 0 ? val + ' ' + unit : val;
        item.delta = firstNonEmpty(
          safeValStr(s.delta),
          safeValStr(s.change),
          firstNonEmpty(safeStr(s.trend), safeStr(s.desc))
        );
        if (item.label.length > 0 || item.value.length > 0) {
          card.statItems.push(item);
        }
      }
      if (card.statItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'steps' || resolvedType === 'timeline') {
      card.kind = 'steps';
      const stepAlt: UiPayloadStepAltJson = rawParsed as UiPayloadStepAltJson;
      const src: UiStepEntryJson[] = obj.steps !== undefined && Array.isArray(obj.steps)
        ? obj.steps
        : (stepAlt.items !== undefined && Array.isArray(stepAlt.items) ? stepAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const st: UiStepEntryJson = src[i];
        const item: UiStepItem = new UiStepItem();
        item.title = firstNonEmpty(safeStr(st.title), safeStr(st.label), safeStr(st.name));
        item.desc = firstNonEmpty(
          safeStr(st.desc),
          safeStr(st.description),
          firstNonEmpty(safeStr(st.detail), safeStr(st.text))
        );
        item.status = safeStr(st.status).toLowerCase();
        if (item.title.length > 0 || item.desc.length > 0) {
          card.stepItems.push(item);
        }
      }
      if (card.stepItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'cards' || resolvedType === 'grid' || resolvedType === 'list') {
      card.kind = 'cards';
      const cardAlt: UiPayloadCardAltJson = rawParsed as UiPayloadCardAltJson;
      const src: UiCardEntryJson[] = obj.cards !== undefined && Array.isArray(obj.cards)
        ? obj.cards
        : (cardAlt.items !== undefined && Array.isArray(cardAlt.items) ? cardAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const sc: UiCardEntryJson = src[i];
        const item: UiSubCardItem = new UiSubCardItem();
        item.title = firstNonEmpty(safeStr(sc.title), safeStr(sc.label), safeStr(sc.name));
        item.desc = firstNonEmpty(
          safeStr(sc.desc),
          safeStr(sc.description),
          firstNonEmpty(safeStr(sc.subtitle), safeStr(sc.text))
        );
        item.badge = firstNonEmpty(
          safeStr(sc.badge),
          safeStr(sc.tag),
          firstNonEmpty(safeStr(sc.meta), safeValStr(sc.value))
        );
        if (item.title.length > 0 || item.desc.length > 0) {
          card.cardItems.push(item);
        }
      }
      if (card.cardItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'table') {
      card.kind = 'table';
      const headers: string[] = [];
      const colKeys: string[] = [];
      if (obj.headers !== undefined && Array.isArray(obj.headers)) {
        for (let i: number = 0; i < obj.headers.length; i++) {
          const h: string = safeValStr(obj.headers[i]);
          headers.push(h);
          colKeys.push(h);
        }
      } else if (obj.columns !== undefined && Array.isArray(obj.columns)) {
        const colObjAlt: UiPayloadColObjAltJson = rawParsed as UiPayloadColObjAltJson;
        for (let i: number = 0; i < obj.columns.length; i++) {
          const colVal: string = obj.columns[i];
          if (typeof colVal === 'string') {
            const h: string = colVal.trim();
            headers.push(h);
            colKeys.push(h);
          } else if (colObjAlt.columns !== undefined && i < colObjAlt.columns.length) {
            const co: UiTableColObjJson = colObjAlt.columns[i];
            const label: string = firstNonEmpty(
              safeStr(co.label),
              safeStr(co.title),
              firstNonEmpty(safeStr(co.name), safeStr(co.key))
            );
            const key: string = firstNonEmpty(safeStr(co.key), safeStr(co.name), label);
            headers.push(label);
            colKeys.push(key);
          }
        }
      }
      card.tableHeaders = headers;
      const objRowsAlt: UiPayloadObjRowsAltJson = rawParsed as UiPayloadObjRowsAltJson;
      if (objRowsAlt.rows !== undefined && Array.isArray(objRowsAlt.rows)) {
        for (let r: number = 0; r < objRowsAlt.rows.length; r++) {
          const rawRow: string[] | Record<string, string | number | boolean | null | undefined> = objRowsAlt.rows[r];
          if (Array.isArray(rawRow)) {
            const cleanRow: string[] = [];
            for (let c: number = 0; c < rawRow.length; c++) {
              cleanRow.push(safeValStr(rawRow[c]));
            }
            card.tableRows.push(cleanRow);
          } else if (rawRow !== undefined && rawRow !== null && typeof rawRow === 'object' && colKeys.length > 0) {
            const rec: Record<string, string | number | boolean | null | undefined> =
              rawRow as Record<string, string | number | boolean | null | undefined>;
            const cleanRow: string[] = [];
            for (let c: number = 0; c < colKeys.length; c++) {
              const cellKey: string = colKeys[c];
              let cellVal: string | number | boolean | null | undefined = rec[cellKey];
              if (cellVal === undefined && c < headers.length && headers[c] !== cellKey) {
                cellVal = rec[headers[c]];
              }
              cleanRow.push(cellVal !== undefined && cellVal !== null ? safeValStr(cellVal) : '');
            }
            card.tableRows.push(cleanRow);
          }
        }
      }
      if (card.tableHeaders.length > 0 || card.tableRows.length > 0) {
        return card;
      }
    }

    // Fallback: chart or complex interactive view -> clean summary card
    card.kind = 'summary';
    card.title = card.title.length > 0 ? sanitizeInteractiveTitle(card.title) : '交互视图';
    if (card.subtitle.length === 0 || card.subtitle.toLowerCase().indexOf('openui') >= 0) {
      card.subtitle = resolvedType === 'chart'
        ? '包含交互式图表，可前往查看完整效果'
        : '包含交互式视图，可前往查看完整内容';
    }
    return card;
  } catch (_err) {
    card.kind = 'summary';
    card.title = '交互视图';
    card.subtitle = '包含交互式视图，可前往查看完整内容';
    return card;
  }
}

export function isImageAttachment(att: MediaAttachment): boolean {
  if (att.kind === 'image') {
    return true;
  }
  return att.mimeType.toLowerCase().startsWith('image/');
}

export function isVideoAttachment(att: MediaAttachment): boolean {
  if (att.kind === 'video') {
    return true;
  }
  if (att.mimeType.toLowerCase().startsWith('video/')) {
    return true;
  }
  return isVideoPathOrExt(att.filename.length > 0 ? att.filename : att.url);
}

export function isAudioAttachment(att: MediaAttachment): boolean {
  if (att.kind === 'audio') {
    return true;
  }
  if (att.mimeType.toLowerCase().startsWith('audio/')) {
    return true;
  }
  return isAudioPathOrExt(att.filename.length > 0 ? att.filename : att.url);
}

export function isVideoPathOrExt(rawPath: string): boolean {
  let clean: string = rawPath.trim().toLowerCase();
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  return (
    clean.endsWith('.mp4') ||
    clean.endsWith('.webm') ||
    clean.endsWith('.mov') ||
    clean.endsWith('.m4v') ||
    clean.endsWith('.mkv')
  );
}

export function isAudioPathOrExt(rawPath: string): boolean {
  let clean: string = rawPath.trim().toLowerCase();
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  return (
    clean.endsWith('.mp3') ||
    clean.endsWith('.wav') ||
    clean.endsWith('.ogg') ||
    clean.endsWith('.oga') ||
    clean.endsWith('.m4a') ||
    clean.endsWith('.flac') ||
    clean.endsWith('.aac') ||
    clean.endsWith('.opus')
  );
}

export function formatDurationClock(sec: number): string {
  if (sec <= 0 || isNaN(sec)) {
    return '00:00';
  }
  const total: number = Math.floor(sec);
  const mins: number = Math.floor(total / 60);
  const rem: number = total % 60;
  const mStr: string = mins < 10 ? ('0' + mins.toString()) : mins.toString();
  const sStr: string = rem < 10 ? ('0' + rem.toString()) : rem.toString();
  return mStr + ':' + sStr;
}

export function isShellLanguage(lang: string): boolean {
  const lower: string = lang.trim().toLowerCase();
  return (
    lower === 'sh' ||
    lower === 'bash' ||
    lower === 'zsh' ||
    lower === 'shell' ||
    lower === 'console' ||
    lower === 'terminal' ||
    lower === 'powershell' ||
    lower === 'cmd'
  );
}

export function isImagePathOrExt(rawPath: string): boolean {
  let clean: string = rawPath.trim().toLowerCase();
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  return (
    clean.endsWith('.png') ||
    clean.endsWith('.jpg') ||
    clean.endsWith('.jpeg') ||
    clean.endsWith('.gif') ||
    clean.endsWith('.webp') ||
    clean.endsWith('.bmp') ||
    clean.endsWith('.svg') ||
    clean.endsWith('.avif') ||
    clean.endsWith('.heic') ||
    clean.endsWith('.heif')
  );
}

export function getFileTypeBadge(filename: string, mediaKind: string): string {
  if (mediaKind === 'video') {
    return '视频';
  }
  if (mediaKind === 'audio') {
    return '音频';
  }
  const lower: string = filename.trim().toLowerCase();
  const dotIdx: number = lower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext: string = lower.substring(dotIdx + 1).toUpperCase();
    if (ext.length <= 5) {
      return ext;
    }
  }
  return '文件';
}

export function formatFileSize(bytes: number): string {
  if (bytes <= 0) {
    return '';
  }
  if (bytes < 1024) {
    return bytes.toString() + ' B';
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + ' KB';
  }
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function extractFilenameFromUri(uri: string, forceImage: boolean): string {
  let clean: string = uri;
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  const slashIdx: number = clean.lastIndexOf('/');
  let rawName: string = slashIdx >= 0 ? clean.substring(slashIdx + 1) : clean;
  try {
    rawName = decodeURIComponent(rawName);
  } catch (_err) {
    // Keep rawName if URI decoding fails
  }
  rawName = rawName.trim();
  if (rawName.length === 0) {
    return forceImage
      ? 'image_' + (Date.now() % 100000).toString() + '.jpg'
      : 'file_' + (Date.now() % 100000).toString() + '.bin';
  }
  if (forceImage && rawName.indexOf('.') < 0) {
    return rawName + '.jpg';
  }
  return rawName;
}

export function guessMimeTypeFromName(filename: string, forceImage: boolean): string {
  const lower: string = filename.toLowerCase();
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lower.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) {
    return 'image/heic';
  }
  if (lower.endsWith('.pdf')) {
    return 'application/pdf';
  }
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return 'text/markdown';
  }
  if (lower.endsWith('.txt') || lower.endsWith('.log')) {
    return 'text/plain';
  }
  if (lower.endsWith('.json')) {
    return 'application/json';
  }
  if (lower.endsWith('.csv')) {
    return 'text/csv';
  }
  if (lower.endsWith('.doc')) {
    return 'application/msword';
  }
  if (lower.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lower.endsWith('.xls')) {
    return 'application/vnd.ms-excel';
  }
  if (lower.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  return forceImage ? 'image/jpeg' : 'application/octet-stream';
}

export class UriReadResult {
  ok: boolean = false;
  oversized: boolean = false;
  buffer: ArrayBuffer = new ArrayBuffer(0);
  errorMsg: string = '';
}

export async function readUriToArrayBufferAsync(uri: string): Promise<UriReadResult> {
  const result: UriReadResult = new UriReadResult();
  let openedFile: fileIo.File | null = null;
  try {
    openedFile = await fileIo.open(uri, fileIo.OpenMode.READ_ONLY);
    const stat: fileIo.Stat = await fileIo.stat(openedFile.fd);
    const size: number = stat.size;
    if (size <= 0) {
      result.errorMsg = '文件内容为空';
      return result;
    }
    if (size > MAX_UPLOAD_BYTES) {
      result.oversized = true;
      result.errorMsg = '文件超过 20MB 限制';
      return result;
    }
    const targetBuf: ArrayBuffer = new ArrayBuffer(size);
    const targetView: Uint8Array = new Uint8Array(targetBuf);
    const chunkSize: number = size < 262144 ? size : 262144;
    const chunkBuf: ArrayBuffer = new ArrayBuffer(chunkSize);
    const chunkView: Uint8Array = new Uint8Array(chunkBuf);
    let totalRead: number = 0;
    while (totalRead < size) {
      const bytesRead: number = await fileIo.read(openedFile.fd, chunkBuf);
      if (bytesRead <= 0) {
        break;
      }
      const copyLen: number = (totalRead + bytesRead) <= size ? bytesRead : (size - totalRead);
      targetView.set(chunkView.subarray(0, copyLen), totalRead);
      totalRead += copyLen;
    }
    if (totalRead <= 0) {
      result.errorMsg = '读取文件失败';
      return result;
    }
    result.ok = true;
    result.buffer = totalRead === size ? targetBuf : targetBuf.slice(0, totalRead);
    return result;
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    result.errorMsg = e.message !== undefined && e.message.length > 0 ? e.message : '读取文件失败';
    return result;
  } finally {
    if (openedFile !== null) {
      try {
        await fileIo.close(openedFile);
      } catch (_closeErr) {
        // Ignore close errors
      }
    }
  }
}

export function createQuickPrompts(): QuickPromptCard[] {
  const c1: QuickPromptCard = new QuickPromptCard();
  c1.tag = '效率';
  c1.title = '整理会议纪要';
  c1.desc = '提炼核心结论与待跟进事项';
  c1.prompt = '请帮我把接下来的会议内容整理成清晰的纪要，包含核心结论、关键决策和待办分工。';

  const c2: QuickPromptCard = new QuickPromptCard();
  c2.tag = '写作';
  c2.title = '润色邮件与文案';
  c2.desc = '调整语气表达，让沟通更得体清晰';
  c2.prompt = '请帮我润色一段对外沟通的邮件文案，要求语气礼貌专业、重点突出、简洁易读。';

  const c3: QuickPromptCard = new QuickPromptCard();
  c3.tag = '分析';
  c3.title = '梳理方案优劣';
  c3.desc = '对比关键维度，辅助做出清晰决策';
  c3.prompt = '请帮我从可行性、成本、周期与风险四个维度，对比两个备选方案的优劣并给出建议。';

  const c4: QuickPromptCard = new QuickPromptCard();
  c4.tag = '计划';
  c4.title = '拆解本周待办';
  c4.desc = '按优先级排序，规划每天推进节奏';
  c4.prompt = '请帮我把本周的主要工作目标拆解成可执行清单，按轻重缓急排出每日推进顺序。';

  return [c1, c2, c3, c4];
}

export class UiStatPair {
  index: number = 0;
  left: UiStatItem = new UiStatItem();
  right: UiStatItem | null = null;
}

