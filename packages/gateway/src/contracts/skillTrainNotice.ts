/** 站内信内容(交给 postInboxMessage 发送,标题/正文超长由其兜底截断)。 */
export interface SkillTrainCompleteNotice {
  title: string
  bodyMd: string
}

/**
 * 训练完成站内信文案。draft>0 报草稿数并引导到管理中心看 diff;draft=0 明确「未产生改进
 * 草稿」,避免用户白跑一趟管理中心。skillName 为 null(前端自动选目标)时用通用措辞。
 */
export function buildSkillTrainCompleteNotice(
  skillName: string | null,
  draftCount: number,
): SkillTrainCompleteNotice {
  const title = skillName ? `技能「${skillName}」训练优化完成` : '技能训练优化完成'
  const bodyMd =
    draftCount > 0
      ? `本次训练生成了 ${draftCount} 份改进草稿。到 管理中心 → 技能 → 训练优化 查看 diff 并决定是否合并。`
      : '本次训练未产生改进草稿。'
  return { title, bodyMd }
}
