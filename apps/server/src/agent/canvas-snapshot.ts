import { currentResult, inputEdges, type PleinDoc } from '@plein/doc'
import * as Y from 'yjs'
import { sha256 } from '../hash'

/** Yjs state vector revision. It changes even when a field is edited back to its old value. */
export function canvasRevision(doc: PleinDoc) {
  return sha256(Y.encodeStateVector(doc.ydoc))
}

/** Stable comparison for the JSON-shaped values stored in node params. */
export function sameCanvasValue(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Ordered identities of the values connected to a node's reference port. */
export function referenceBindings(doc: PleinDoc, nodeId: string, port = 'references') {
  return inputEdges(doc, nodeId, port).map((edge) => {
    const source = doc.get(edge.from[0])
    const result = source?.kind === 'node' ? currentResult(source, edge.from[1]) : undefined
    const assetId =
      result?.value && 'assetId' in result.value
        ? result.value.assetId
        : source?.kind === 'image'
          ? source.assetId
          : undefined
    return {
      id: edge.id,
      from: edge.from,
      order: edge.order,
      resultId: result?.id,
      assetId,
    }
  })
}
