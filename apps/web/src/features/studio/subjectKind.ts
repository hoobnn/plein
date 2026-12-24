import type { CastSubjectKind } from './model'

/**
 * 镜头里的名字没有随拆分给出类型时，按剧本里的介绍和名字本身判断。
 * 判断错的代价不对等：把物件当成角色会自动付费出一张人物定妆图。
 */

const SCENE_NAME =
  /(?:[室厅街楼梯店馆院站桥口场园村城屋房巷洞台廊厢]|公路|马路|道路|海边|河边|路边)$/

/** 只收基本不会当人名用的结尾；「信、钟、包」这类单字容易误伤名字，写成完整的词 */
const PROP_NAME =
  /(?:[盒箱靴鞋帽伞灯杯碗瓶壶桶锅椅桌]|[车机]|[菜餐订账清名传]单|[长宝短佩]剑|手枪|[菜匕水剪]刀|匕首|[背钱书挎]包|包裹|面包|信[件封纸]|[书情家]信|情书|日记|[记账]本|照片?|合照|相框|画像|海报|[报试图便]纸|纸条|便签|地图|电话|电脑|平板|手表|怀表|[闹挂座时]钟|钥匙|戒指|项链|手链|吊坠|硬币|钞票|[车门船机]票|[卡名]片|证件|花束|礼物|蛋糕|饼干|豆浆|咖啡|奶茶|火腿肠|药片|[坐靠]垫|雨衣|外套|围巾|手套|行李|遥控器|喇叭|蜡烛|绳子|[铅钢毛画]笔|[足篮皮气]球|玩具|玩偶)$/
/** 「小灯」「阿车」「老锅」是称呼，不当物件 */
const NICKNAME = /^[阿小老][^\s]$/

const PERSON_INTRO =
  /[\d一二三四五六七八九十两]+(?:多|来|几)?岁|男|女|少年|老人|[短长卷碎]发|寸头|板寸|[公母]猫|[公母]狗/

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 剧本里介绍过的人物（「阿峥，二十六岁，……」），或有自己的对白行 */
export function introducedInStory(texts: readonly string[], name: string) {
  const intro = new RegExp(`^[-*#>\\s]*${escaped(name)}[*\\s]*([，,（(：:])(.*)$`, 'gm')
  return texts.some((text) =>
    [...text.matchAll(intro)].some(
      ([, mark, rest]) => /[：:]/.test(mark!) || PERSON_INTRO.test(rest!),
    ),
  )
}

/** 名字看起来是地点或物件时返回类型；看不出来返回空 */
export function kindByName(name: string): Exclude<CastSubjectKind, 'character'> | undefined {
  if (NICKNAME.test(name)) return undefined
  if (PROP_NAME.test(name)) return 'prop'
  return SCENE_NAME.test(name) ? 'scene' : undefined
}
