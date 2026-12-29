import { videoReferenceTokens } from '@plein/plugin-sdk'
/**
 * 提示词里的 @ 引用：`@林夏站在天台上` 引用名为“林夏”的资产卡。
 * 按名字匹配（不存 id），文本保持可读，复制粘贴到别处也看得懂；
 * 中文没有空格分词，取 @ 后能匹配上的最长名字。
 *
 * 重名必须显式消歧：画布上有两个“林夏”时，`@林夏` 不猜哪个生效，
 * 要写成 `@林夏#2`（序号按元素 id 排序，1 起）。名字被改掉后引用会断链，
 * 这时把可能的新名字找出来提示用户改，而不是悄悄当成普通文字。
 */

import { type CharacterProfile, matchProfile, type ProfilePick } from './profile'
import { type SceneView, matchSceneView } from './sceneViews'

/** @ 后面名字里不能出现的字符：空白与常见标点 */
const NAME_STOP = '\\s@，。,.!！?？:：;；、（）()【】\\[\\]「」"\'“”'

/** @ 后到这些字符为止 */
const STOP = new RegExp(`[${NAME_STOP}]`)

/**
 * @ 后面取名字用的最长字数。
 * 文件名式的资产名常见 20–40 字（`012-015_女生宿舍清晨调度图.png`），截成十几个字
 * 用户根本认不出说的是哪个资产，提醒也就没用了。
 */
const NAME_MAX = 64

/** @ 后面一整串名字（到空白或标点为止，`#序号` 不算名字） */
const NAME = new RegExp(`^[^${NAME_STOP}#]{1,${NAME_MAX}}`)

/** 序号：`@林夏#2`，一到三位数字 */
const INDEX = /^#(\d{1,3})/

/** 邮件中的 @ 和显式转义（\@、@@）保持普通文字；展示与实际生成共用此边界。 */
export function isMentionStart(text: string, at: number): boolean {
  if (at < 0 || text[at] !== '@' || /[a-zA-Z0-9._%+@-]/.test(text[at - 1] ?? '')) return false
  let slashes = 0
  for (let i = at - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 0
}

/** 一个可被 @ 引用的目标：名字可能重复，靠 id 区分 */
export interface MentionTarget {
  id: string
  name: string
  /** 角色档案：有时 `@林夏/少年/校服` 的 `/` 部分按它解析 */
  profile?: CharacterProfile
  sceneViews?: SceneView[]
}

/** 文本里的一处 @ 引用 */
export interface Mention {
  /** 在原文中的起止位置（含 @，含 #序号） */
  start: number
  end: number
  /** 命中的名字，不含 @ 与 #序号 */
  name: string
  /** 命中的目标 id；重名又没写序号、序号越界时为 undefined */
  id?: string
  /** 同名目标的个数：大于 1 说明光写名字指不明 */
  total: number
  /** 全部同名目标的 id，按 `sortMentionTargets` 的顺序；写 #序号 就是取这里的下标 */
  ids: string[]
  /** 用户写的序号（`@林夏#2` 里的 2），没写为 undefined */
  index?: number
  /** `@林夏/少年/校服` 里命中的档案项；end 已包含这一段 */
  pick?: ProfilePick
  /** 写了 `/xxx` 却对不上档案项时的 xxx */
  profileMiss?: string
  /** 服饰 / 次音色和写明的时期对不上 */
  profileConflict?: string
  sceneView?: SceneView
  sceneViewMiss?: string
}

/** 一处 @ 引用没有对上画布上的任何名字（多半是被改名了） */
export interface BrokenMention {
  start: number
  end: number
  /** 没对上名字的原文，不含 @ */
  name: string
  /** 像是改名前的名字的候选，按像的程度排序 */
  candidates: string[]
}

/**
 * 同名目标的 `#序号` 顺序：按元素 id 排。
 * 不能用 doc.elements() 的遍历顺序——那是 Y.Map 的插入 / 解码顺序，增量同步的副本与
 * 从快照加载的副本（服务端重启、新开浏览器）会不一样，`@林夏#2` 就会在两端指向不同的卡。
 */
export function sortMentionTargets<T extends MentionTarget>(targets: readonly T[]): T[] {
  return [...targets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** 一次画布快照可供多个提示词共用；重名顺序与解析时排除自身的规则保持一致。 */
export interface MentionIndex {
  readonly byName: ReadonlyMap<string, readonly MentionTarget[]>
  readonly byId: ReadonlyMap<string, MentionTarget>
  readonly lengths: readonly number[]
}

export function createMentionIndex(targets: readonly MentionTarget[]): MentionIndex {
  const byName = new Map<string, MentionTarget[]>()
  const byId = new Map<string, MentionTarget>()
  const lengths = new Set<number>()
  for (const t of sortMentionTargets(targets)) {
    const name = t.name.trim()
    if (!name) continue
    byId.set(t.id, t)
    lengths.add(name.length)
    const list = byName.get(name)
    if (list) list.push(t)
    else byName.set(name, [t])
  }
  return { byName, byId, lengths: [...lengths].sort((a, b) => b - a) }
}

type MentionSource = readonly MentionTarget[] | MentionIndex
const indexOf = (source: MentionSource) =>
  'byName' in source ? source : createMentionIndex(source)

/** 找出文本里引用了哪些目标；完全对不上名字的交给 findBrokenMentions */
export function findMentions(
  text: string,
  targets: MentionSource,
  excludeId?: string,
): Array<Mention> {
  if (!text.includes('@')) return []
  const { byName, lengths } = indexOf(targets)
  const out: Array<Mention> = []
  const reserved = new Set(videoReferenceTokens(text).map((t) => t.start))
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    if (!isMentionStart(text, i) || reserved.has(i)) continue
    const rest = text.slice(i + 1)
    // 长的名字优先。最长命中仅包含自己时，继续找更短的其他目标。
    let name = ''
    let list: readonly MentionTarget[] = []
    for (const length of lengths) {
      if (length > rest.length) continue
      const prefix = rest.slice(0, length)
      const candidates = byName.get(prefix)
      if (!candidates) continue
      list = excludeId === undefined ? candidates : candidates.filter((t) => t.id !== excludeId)
      if (list.length) {
        name = prefix
        break
      }
    }
    if (!name) continue
    const asked = rest.slice(name.length).match(INDEX)
    const index = asked ? Number(asked[1]) : undefined
    const picked = index && index >= 1 && index <= list.length ? list[index - 1] : undefined
    // 重名又没写序号时不猜：id 留空，交给调用方提示用户消歧
    const target = picked ?? (index === undefined && list.length === 1 ? list[0] : undefined)
    const end = i + 1 + name.length + (asked ? asked[0].length : 0)
    const profile = target?.profile ? matchProfile(text.slice(end), target.profile) : undefined
    const scene = target?.sceneViews
      ? matchSceneView(text.slice(end), target.sceneViews)
      : undefined
    out.push({
      start: i,
      end: end + (profile?.length ?? scene?.length ?? 0),
      name,
      id: target?.id,
      total: list.length,
      ids: list.map((t) => t.id),
      index,
      ...(profile?.length ? { pick: profile.pick } : {}),
      ...(profile?.miss ? { profileMiss: profile.miss } : {}),
      ...(profile?.conflict ? { profileConflict: profile.conflict } : {}),
      ...(scene?.view ? { sceneView: scene.view } : {}),
      ...(scene?.miss !== undefined ? { sceneViewMiss: scene.miss } : {}),
    })
  }
  return out
}

/** 这个名字可以照抄的消歧写法（带 @，用户直接粘进提示词）：`@林夏`、`@林夏#2` */
function mentionChoices(m: Mention): string[] {
  return m.total > 1 ? m.ids.map((_, i) => `@${m.name}#${i + 1}`) : [`@${m.name}`]
}

/**
 * 这处引用没法用时给用户的话：重名没写序号、或者序号越界。
 * 不给 undefined 就说明引用是清楚的，直接用即可。
 */
export function mentionProblem(m: Mention): string | undefined {
  if (m.id) return undefined
  const at = `@${m.name}${m.index === undefined ? '' : `#${m.index}`}`
  if (m.index !== undefined)
    return `「${at}」不存在，画布上「${m.name}」只有 ${mentionChoices(m).join('、')}`
  return `画布上有 ${m.total} 个「${m.name}」，请写成 ${mentionChoices(m).join(' 或 ')}`
}

/**
 * 找出对不上名字的 @ 引用：多半是资产卡被改名了。
 * 中文没有词边界，`@林夏站在天台` 会整串当成名字，所以只有像的候选才提示，
 * 否则 `@所有人`、`@someone` 这类普通写法会天天误报。
 */
export function findBrokenMentions(
  text: string,
  targets: MentionSource,
  excludeId?: string,
): Array<BrokenMention> {
  if (!text.includes('@')) return []
  const index = indexOf(targets)
  const hit = new Set(findMentions(text, index, excludeId).map((m) => m.start))
  let names: string[] | undefined
  const out: Array<BrokenMention> = []
  const reserved = new Set(videoReferenceTokens(text).map((t) => t.start))
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    if (hit.has(i) || !isMentionStart(text, i) || reserved.has(i)) continue
    // 名字取全（文件名式的资产名有二十几个字），提示里才看得出说的是哪个资产
    const word = text.slice(i + 1).match(NAME)?.[0]
    if (!word) continue
    names ??= [...index.byName.keys()].filter((name) =>
      index.byName.get(name)!.some((t) => t.id !== excludeId),
    )
    const candidates = similarNames(word, names)
    if (candidates.length === 0) continue
    out.push({ start: i, end: i + 1 + word.length, name: word, candidates })
  }
  return out
}

/** 文件名末尾的扩展名：`.png`、`.mp4` */
const EXTENSION = /\.[A-Za-z0-9]{1,8}$/

/** 名字开头的编号：`012-015_`、`01-01-` 这类序号，改名前后常变，不算名字本身 */
const COUNTER = /^[\d][\d._-]*/

/** 名字里真正的字（汉字、字母都算）：公共前缀里只有数字和符号的不算像 */
const WORD = /\p{L}/u

/** 去掉扩展名：`012-015_女生宿舍清晨调度图.png` → `012-015_女生宿舍清晨调度图` */
function stemOf(name: string): string {
  return name.replace(EXTENSION, '')
}

/** 去掉开头的编号：`012-015_女生宿舍清晨调度图` → `女生宿舍清晨调度图` */
function coreOf(name: string): string {
  return stemOf(name).replace(COUNTER, '')
}

/** 两个名字的公共前缀有多长 */
function commonPrefix(a: string, b: string): number {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

/**
 * 两个名字有多像：0 = 不像（不该提示）。
 *
 * 文件名式的资产名（`012-015_女生宿舍清晨调度图.png`）改名前后常常只差编号或时段，
 * 公共前缀只有一两个字符；中文名字（`林夏` → `林夏（成年）`）改一个字前缀就断了。
 * 所以分两路比：
 * - 去掉扩展名后比：公共前缀 ≥ min(4, 较短者长度) 个字才算像；
 * - 再去掉开头的编号比：应对编号不同的改名（`012-015_女生宿舍清晨调度图` → `001-010_女生宿舍夜间调度图`）；
 * - 公共前缀里只有数字和符号（`01-`、`001-`）的一律不算像——那是序号，不是名字；
 * - 短中文名的一两个字之差按占比兜住（`林小` → `林夏`）。
 *
 * 不按末段（最后一个分隔符之后）比：那样两个毫无关系的文件只要共用版本号
 * （`女生宿舍清晨调度图_V001.png` 与 `叶舒左侧机位_V001.png`）就会被当成改名候选。
 */
function similarity(query: string, name: string): number {
  const qStem = stemOf(query)
  const nStem = stemOf(name)
  if (!qStem || !nStem) return 0
  const pairs: Array<[string, string]> = [
    [qStem, nStem],
    [coreOf(query), coreOf(name)],
  ]
  let score = 0
  for (const [a, b] of pairs) {
    if (!a || !b) continue
    const prefix = commonPrefix(a, b)
    if (prefix === 0) continue
    // 只共享序号（`01-`、`001-`）不算像：那是编号，不是名字
    if (!WORD.test(a.slice(0, prefix))) continue
    const shorter = Math.min(a.length, b.length)
    // 公共前缀够长：文件名式的改名（`女生宿舍清晨调度图` → `女生宿舍夜间调度图`）
    if (prefix >= Math.min(4, shorter)) {
      score = Math.max(score, prefix)
      continue
    }
    // 短中文名改了一两个字：`林小` → `林夏`、`林夏` → `林夏（成年）`
    if (prefix / shorter >= 0.3) score = Math.max(score, prefix)
  }
  return score
}

/**
 * 和这个名字像的候选：改名通常留着姓或首字，按公共前缀的长度排序。
 * 首字不同的一律不算像——中文单字重合太常见（「天台」和「林夏站在天台」），
 * 报出来只会变成噪音，用户也就不会看这类提示了。
 * 只共享编号（`01-`）的同样不算像，见 `similarity`。
 */
function similarNames(query: string, names: readonly string[], limit = 4): string[] {
  if (!query) return []
  const scored: Array<{ name: string; score: number }> = []
  for (const name of names) {
    const score = similarity(query, name)
    if (score > 0) scored.push({ name, score })
  }
  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((s) => s.name)
}

/** 一个可被 @ 引用的目标的名字与候选（输入框弹出提示用） */
export interface MentionCandidate {
  name: string
  /** 插进提示词的写法：重名时自带 #序号 */
  insert: string
  /** 同名的目标个数 */
  total: number
}

/** 光标前正在输入的 @ 查询（用于弹出候选）；不在输入 @ 时返回 null */
export function mentionQuery(
  text: string,
  caret: number,
  targets: readonly MentionTarget[] = [],
): { start: number; query: string; candidates: MentionCandidate[] } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (!isMentionStart(text, at)) return null
  const query = before.slice(at + 1)
  if (
    STOP.test(query) &&
    !targets.some(
      (t) =>
        !/[\r\n]/.test(query) &&
        (t.name.startsWith(query) ||
          (query.startsWith(t.name) && !STOP.test(query.slice(t.name.length)))),
    )
  )
    return null
  const { byName } = createMentionIndex(targets)
  const candidates: MentionCandidate[] = []
  // 重名时一个目标给一条候选：用户要指明是哪一个，光给名字没用
  for (const [name, list] of byName) {
    if (query && !name.includes(query)) continue
    for (const [i] of list.entries())
      candidates.push({
        name,
        insert: list.length > 1 ? `${name}#${i + 1}` : name,
        total: list.length,
      })
  }
  return { start: at, query, candidates }
}

/** 资产卡节点类型：可以被 @ 引用 */
export const ASSET_NODE_TYPES: ReadonlySet<string> = new Set([
  'plein/character',
  'plein/scene',
  'plein/prop',
  'plein/style',
  'plein/effect',
])

/**
 * 元素能被 @ 引用时返回它的名字（去掉首尾空白），否则 null。
 * 资产卡（角色、场景、道具、风格、特效）和有名字的图片 / 视频 / 音频可以引用；前后端共用这一条规则。
 */
export function mentionName(el: {
  kind: string
  name?: string
  nodeType?: string
  assetId?: string
}): string | null {
  const name = el.name?.trim()
  if (!name) return null
  const asset = el.kind === 'node' && !!el.nodeType && ASSET_NODE_TYPES.has(el.nodeType)
  return asset || (['image', 'video', 'audio'].includes(el.kind) && el.assetId) ? name : null
}
