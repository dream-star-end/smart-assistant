function ellipsize(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

/** 摘要(≤2000;确认卡首屏)。由**服务端校验后的 params** 生成,非模型自由文本。 */
export function buildWriteSummary(
  provider: string,
  action: string,
  params: Record<string, unknown>,
  accountHint: string,
): string {
  const hint = accountHint ? `(${ellipsize(accountHint, 60)})` : ''
  switch (`${provider}/${action}`) {
    case 'webdav/put_file': {
      const path = String(params.path ?? '')
      const size = Buffer.from(String(params.contentBase64 ?? ''), 'base64').length
      return ellipsize(`向 WebDAV${hint} 写入文件 ${path}(${size} 字节)`, 2000)
    }
    case 'imap/send_email': {
      const to = Array.isArray(params.to) ? (params.to as string[]) : []
      const cc = Array.isArray(params.cc) ? (params.cc as string[]) : []
      const subject = String(params.subject ?? '')
      const rcpt = cc.length > 0 ? `${to.join('、')}(抄送 ${cc.length} 人)` : to.join('、')
      return ellipsize(`用邮箱${hint} 发送邮件给 ${rcpt},主题「${subject}」`, 2000)
    }
    case 'notion/create_page': {
      const title = String(params.title ?? '')
      return ellipsize(
        `在 Notion${hint} 页面 ${String(params.parentPageId ?? '')} 下创建页面「${title}」`,
        2000,
      )
    }
    case 'feishu/create_calendar_event': {
      const summary = String(params.summary ?? '')
      return ellipsize(
        `在飞书${hint} 日历创建日程「${summary}」(${String(params.startTime ?? '')} ~ ${String(params.endTime ?? '')})`,
        2000,
      )
    }
    case 'feishu/send_message': {
      const text = String(params.text ?? '')
      return ellipsize(
        `用飞书${hint} 向 ${String(params.receiveIdType ?? '')}:${String(params.receiveId ?? '')} 发送消息:「${ellipsize(text, 200)}」`,
        2000,
      )
    }
    case 'knowledge-planet/create_topic': {
      const text = String(params.text ?? '')
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      return ellipsize(
        `用知识星球${hint}在星球 ${String(params.groupId ?? '')} 发布主题（${media.filter((item) => (item as Record<string, unknown>)?.kind === 'image').length} 张图片、${media.filter((item) => (item as Record<string, unknown>)?.kind === 'file').length} 个附件）：「${ellipsize(text, 300)}」`,
        2000,
      )
    }
    case 'knowledge-planet/create_comment': {
      const text = String(params.text ?? '')
      const reply = params.repliedCommentId ? `，回复评论 ${String(params.repliedCommentId)}` : ''
      return ellipsize(
        `用知识星球${hint}在主题 ${String(params.topicId ?? '')}${reply} 发布评论：「${ellipsize(text, 300)}」`,
        2000,
      )
    }
    case 'knowledge-planet/edit_topic':
      return ellipsize(
        `用知识星球${hint}完整编辑主题 ${String(params.topicId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'knowledge-planet/delete_topic':
      return ellipsize(
        `用知识星球${hint}永久删除主题 ${String(params.topicId ?? '')}（不可撤销）`,
        2000,
      )
    case 'knowledge-planet/delete_comment':
      return ellipsize(
        `用知识星球${hint}永久删除主题 ${String(params.topicId ?? '')} 下的评论 ${String(params.commentId ?? '')}（不可撤销）`,
        2000,
      )
    case 'knowledge-planet/set_topic_like':
      return ellipsize(
        `用知识星球${hint}把主题 ${String(params.topicId ?? '')} 设置为${params.liked === true ? '已点赞' : '未点赞'}`,
        2000,
      )
    case 'knowledge-planet/set_comment_like':
      return ellipsize(
        `用知识星球${hint}把评论 ${String(params.commentId ?? '')} 设置为${params.liked === true ? '已点赞' : '未点赞'}`,
        2000,
      )

    case 'weibo/create_post': {
      const text = String(params.text ?? '')
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      return ellipsize(
        `用微博${hint}发布微博（${media.length} 张图片）：「${ellipsize(text, 300)}」`,
        2000,
      )
    }
    case 'weibo/edit_post':
      return ellipsize(
        `用微博${hint}编辑微博 ${String(params.postId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'weibo/delete_post':
      return ellipsize(`用微博${hint}永久删除微博 ${String(params.postId ?? '')}（不可撤销）`, 2000)
    case 'weibo/create_comment':
      return ellipsize(
        `用微博${hint}评论微博 ${String(params.postId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'weibo/reply_comment':
      return ellipsize(
        `用微博${hint}回复评论 ${String(params.commentId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'weibo/delete_comment':
      return ellipsize(
        `用微博${hint}永久删除评论 ${String(params.commentId ?? '')}（不可撤销）`,
        2000,
      )
    case 'weibo/repost_post':
      return ellipsize(
        `用微博${hint}转发微博 ${String(params.postId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'weibo/set_post_like':
      return ellipsize(
        `用微博${hint}把微博 ${String(params.postId ?? '')} 设置为${params.liked === true ? '已点赞' : '未点赞'}`,
        2000,
      )
    case 'weibo/set_following':
      return ellipsize(
        `用微博${hint}把用户 ${String(params.userId ?? '')} 设置为${params.following === true ? '已关注' : '未关注'}`,
        2000,
      )
    case 'weibo/send_message':
      return ellipsize(
        `用微博${hint}向用户 ${String(params.userId ?? '')} 发送私信：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'weibo/set_post_favorite':
      return ellipsize(
        `用微博${hint}把微博 ${String(params.postId ?? '')} 设置为${params.favorited === true ? '已收藏' : '未收藏'}`,
        2000,
      )
    case 'weibo/set_comment_like':
      return ellipsize(
        `用微博${hint}把评论 ${String(params.commentId ?? '')} 设置为${params.liked === true ? '已点赞' : '未点赞'}`,
        2000,
      )
    case 'zhihu/create_pin': {
      const text = String(params.text ?? '')
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      const images = media.length > 0 ? `（${media.length} 张图片）` : ''
      return ellipsize(
        `用知乎${hint}发布想法${images}：「${ellipsize(text, 300)}」`,
        2000,
      )
    }
    case 'zhihu/create_answer': {
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      const images = media.length > 0 ? `（${media.length} 张图片）` : ''
      return ellipsize(
        `用知乎${hint}回答问题 ${String(params.questionId ?? '')}${images}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    }
    case 'zhihu/edit_answer': {
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      const images = media.length > 0 ? `（${media.length} 张图片）` : ''
      return ellipsize(
        `用知乎${hint}编辑回答 ${String(params.answerId ?? '')}${images}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    }
    case 'zhihu/delete_answer':
      return ellipsize(
        `用知乎${hint}永久删除回答 ${String(params.answerId ?? '')}（不可撤销）`,
        2000,
      )
    case 'zhihu/create_comment':
      return ellipsize(
        `用知乎${hint}评论回答 ${String(params.answerId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'zhihu/reply_comment':
      return ellipsize(
        `用知乎${hint}回复评论 ${String(params.commentId ?? '')}：「${ellipsize(String(params.text ?? ''), 300)}」`,
        2000,
      )
    case 'zhihu/delete_comment':
      return ellipsize(
        `用知乎${hint}永久删除评论 ${String(params.commentId ?? '')}（不可撤销）`,
        2000,
      )
    case 'zhihu/set_vote':
      return ellipsize(
        `用知乎${hint}把回答 ${String(params.answerId ?? '')} 设置为${
          params.vote === 'up' ? '赞同' : params.vote === 'down' ? '反对' : '中立'
        }`,
        2000,
      )
    case 'zhihu/set_following':
      return ellipsize(
        `用知乎${hint}把用户 ${String(params.urlToken ?? '')} 设置为${params.following === true ? '已关注' : '未关注'}`,
        2000,
      )
    case 'zhihu/create_article': {
      const media = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
      const images = media.length > 0 ? `（${media.length} 张图片）` : ''
      return ellipsize(
        `用知乎${hint}发布文章${images}「${ellipsize(String(params.title ?? ''), 80)}」`,
        2000,
      )
    }
    default:
      return ellipsize(`${provider} 写操作 ${action}`, 2000)
  }
}
