import { expect, it } from 'vite-plus/test'
import { introducedInStory, kindByName } from './subjectKind'

const STORY = `# 雨夜的特殊订单
阿峥，二十六岁，板寸，藏青色外卖雨衣
奶黄，两岁，圆滚滚黄白花柯基
雨靴，沾满泥水

阿峥把餐盒放进餐箱。
林晓：拿着吧。`

it('物件和地点按名字识别，不当成角色', () => {
  for (const name of ['餐盒', '餐箱', '餐单', '雨靴', '路灯', '电动车', '伞', '热豆浆', '火腿肠'])
    expect(kindByName(name), name).toBe('prop')
  for (const name of ['三单元门洞', '雨夜巷口', '便利店'])
    expect(kindByName(name), name).toBe('scene')
})

it('人名和称呼不当成物件', () => {
  for (const name of ['阿峥', '林晓', '奶黄', '小灯', '老锅', '韩信', '李剑', '白胡子小厨师'])
    expect(kindByName(name), name).toBeUndefined()
})

it('剧本里介绍过或有对白的是角色', () => {
  expect(introducedInStory([STORY], '阿峥')).toBe(true)
  expect(introducedInStory([STORY], '奶黄')).toBe(true)
  expect(introducedInStory([STORY], '林晓')).toBe(true)
  expect(introducedInStory([STORY], '雨靴')).toBe(false)
  expect(introducedInStory([STORY], '餐盒')).toBe(false)
  expect(introducedInStory([STORY], '林(晓')).toBe(false)
})
