import {
  type AssetRef,
  type ReferenceLabelStyle,
  referenceMediaNumbering as sdkReferenceMediaNumbering,
  referenceNumbering as sdkReferenceNumbering,
} from 'modelbay'
import type { PortValue } from './ports'

export {
  referenceLabel,
  referenceLabelStyle,
  type ReferenceLabelStyle,
  type ReferenceMediaKind,
  referenceMediaLabel,
} from 'modelbay'

/** 端口值里只有媒体参与编号，文本和 JSON 不占序号。端口类型就是素材类型。 */
const mediaOf = (values: readonly PortValue[]): AssetRef[] =>
  values.flatMap((value) =>
    value.type !== 'text' && value.type !== 'json' && 'assetId' in value
      ? [{ assetId: value.assetId, kind: value.type }]
      : [],
  )

/** 图片、视频、音频各自按送入模型的顺序编号。 */
export const referenceMediaNumbering = (style: ReferenceLabelStyle, values: readonly PortValue[]) =>
  sdkReferenceMediaNumbering(style, mediaOf(values))

/** 参考图的编号与写法，面板列表和提示词正文共用。 */
export const referenceNumbering = (style: ReferenceLabelStyle, images: readonly PortValue[]) =>
  sdkReferenceNumbering(style, mediaOf(images))
