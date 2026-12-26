import { Button, CopyChip, DescriptionList, DescriptionRow, Modal } from '../../../components/ui'
import { formatCredits } from '../../../lib/utils'
import {
  bucketLabel,
  type LedgerRow,
  note,
  signedCredits,
  sourceLabel,
  usageSummary,
} from './ledgerView'

export function LedgerDetail({
  row,
  onClose,
  onTrace,
}: {
  row: LedgerRow
  onClose: () => void
  onTrace: () => void
}) {
  const source = sourceLabel(row)
  const usage = usageSummary(row)
  const canTrace = Boolean(row.ref_type && row.ref_id)
  const cache = [
    row.cache_read_tokens != null && `读取 ${formatCredits(row.cache_read_tokens)}`,
    row.cache_write_tokens != null && `写入 ${formatCredits(row.cache_write_tokens)}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const details = [
    ['渠道', row.channel_label || row.channel],
    ['操作', row.operation],
    ['服务商', row.provider],
    ['模型', row.model],
    ['用量', usage],
    ['缓存 Token', cache],
    [
      'Flow 额度',
      row.flow_credits != null ? `${formatCredits(row.flow_credits)} Flow credits` : null,
    ],
    ['备注', note(row)],
  ] as const
  const refs = [
    ['流水编号', row.id],
    ['用户编号', row.user_id],
    ['组织编号', row.org_id],
    ['业务编号', row.ref_id],
    ['请求编号', row.request_id],
    ['会话编号', row.session_id],
    ['调度编号', row.dispatch_id],
    ['智能体', row.agent_id],
    ['受委派智能体', row.delegate_agent_id],
    ['任务编号', row.job_id],
    ['项目编号', row.project_id],
    ['看板项目', row.board_project_id],
    ['API 密钥编号', row.api_key_id],
  ] as const
  const time = new Date(row.created_at)
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title="积分流水详情"
      description={Number.isFinite(time.getTime()) ? time.toLocaleString('zh-CN') : row.created_at}
      size="lg"
      footer={
        <>
          <Button variant="ghost" size="sm" className="max-sm:min-h-11" onClick={onClose}>
            关闭
          </Button>
          {canTrace && (
            <Button variant="secondary" size="sm" className="max-sm:min-h-11" onClick={onTrace}>
              查看关联流水
            </Button>
          )}
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
        <div className="oc-surface-recessed rounded-xl px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-title font-semibold">
            <span>{source}</span>
            <span className={row.delta.startsWith('-') ? 'text-danger' : 'text-success'}>
              {signedCredits(row.delta)} 积分
            </span>
          </div>
          <div className="mt-1 flex flex-wrap justify-between gap-x-2 text-meta text-muted">
            <span>{bucketLabel(row)}</span>
            <span className="tabular-nums">变动后余额 {formatCredits(row.balance_after)} 积分</span>
          </div>
        </div>
        <DescriptionList divided className="oc-surface-card rounded-xl px-4 py-1">
          {details.map(([label, value]) =>
            value && value !== source && value !== '—' ? (
              <DescriptionRow key={label} label={label} value={value} />
            ) : null,
          )}
          <DescriptionRow label="变动原因代码" value={row.reason} />
          {row.mode && <DescriptionRow label="调用模式" value={row.mode} />}
          {row.workload && <DescriptionRow label="工作负载" value={row.workload} />}
        </DescriptionList>
        <section>
          <h3 className="mb-1 text-section font-semibold">关联记录</h3>
          {!canTrace ? (
            <p className="mb-2 text-meta text-muted">缺少业务类型或编号，无法自动关联其他流水。</p>
          ) : row.ref_type === 'usage_record' || (usage && usage !== '—') ? (
            <p className="mb-2 text-meta leading-relaxed text-muted">
              同一笔用量可能由多个账户分摊。此处只显示该账户的积分变动和余额。
            </p>
          ) : null}
          <DescriptionList divided className="oc-surface-card rounded-xl px-4 py-1">
            {row.ref_type && <DescriptionRow label="业务类型" value={row.ref_type} />}
            {refs.map(([label, value]) =>
              value ? (
                <DescriptionRow
                  key={label}
                  className="items-center py-1.5"
                  label={label}
                  value={
                    <CopyChip
                      value={value}
                      className="text-right [&>span]:min-w-0 [&>span]:whitespace-normal [&>span]:break-all"
                    />
                  }
                />
              ) : null,
            )}
          </DescriptionList>
        </section>
      </div>
    </Modal>
  )
}
