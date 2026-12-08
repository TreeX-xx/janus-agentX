// Note: .agents/notes/agent/harness-reliability.md
import { hasExplicitWorkspaceMutationIntent } from '@janus-agent/chat-core'

export type ToolProfile = 'auto' | 'chat' | 'read' | 'work'

const readTools = new Set(['workspace_list', 'workspace_overview', 'workspace_search', 'workspace_read',
  'git_status', 'git_diff', 'git_log', 'project_detect', 'mcp_status'])

export function resolveToolProfile(profile: ToolProfile, query: string): Exclude<ToolProfile, 'auto'> {
  if (profile !== 'auto') return profile
  const text = query.trim()
  if (/(?:只读|只(?:需|要)?(?:分析|检查|查看)|不要(?:修改|编辑|写入)|read[- ]only|analysis only|without (?:editing|changing))/i.test(text)) return 'read'
  if (hasExplicitWorkspaceMutationIntent(text)) return 'work'
  if (/[,，。;]?\s*(?:and then|then|然后|接着)\s*(?:run|execute|test|运行|执行|验证)/i.test(text)) return 'work'
  if (/(?:我[的们]|my |our |from |search |打开|检索|搜索).*(?:notion|slack|jira|connector|mcp|连接器)|(?:notion|slack|jira|连接器).*(?:里|中|消息|文档)/i.test(text)) return 'work'
  const workspace = /仓库|工作区|代码库|源码|文件|目录|\b(?:repo(?:sitory)?|workspace|codebase|files?|directory|git diff)\b|[\w-]+\.(?:[cm]?[jt]sx?|py|rs|go|md|json|ya?ml|toml|css|cpp|java|txt|xml|csv|html|sh)\b|(?:^|\s)(?:\.\/|src\/|packages\/)/i.test(text)
  if (workspace && /分析|检查|查看|梳理|解释|查找|阅读|搜索|总结|扫描|\b(?:analy[sz]e|audit|review|inspect|explain|summari[sz]e|show|find|read|list|search|where)\b/i.test(text)) return 'read'
  if (!workspace && /^(?:你好|您好|谢谢|hello|hi|thanks)[!！。.\s]*$/i.test(text)) return 'chat'
  if (!workspace && /^(?:(?:请你?|帮我|用一句话|简单|简要|please\s+)\s*)*(?:解释|说明|翻译|润色|什么是|如何|怎样|为什么|写(?:一|份|段)|总结|概括|explain\b|translate\b|what (?:is|are)\b|how (?:to|do|can)\b|write (?:a|an) (?:poem|story|email|paragraph|summary|draft)\b)/i.test(text)) return 'chat'
  return 'work'
}

export function profileOffers(profile: Exclude<ToolProfile, 'auto'>, name: string): boolean {
  return profile === 'work' || (profile === 'read' && readTools.has(name.replace(/[.-]/g, '_')))
}
