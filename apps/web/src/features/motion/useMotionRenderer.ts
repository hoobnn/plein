import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { queryKeys } from '../../api/query'

/** 只约束需要服务端启动渲染器的操作。预览、编辑及导出源工程无需启动浏览器。 */
export function useMotionRendererProblem(enabled: boolean): string | undefined {
  const query = useQuery({
    queryKey: queryKeys.mediaCaps,
    queryFn: ({ signal }) => api.mediaCaps(signal),
    enabled,
    // 部署修复后重新打开编辑器即可重新检查。
    staleTime: 0,
  })
  if (!enabled) return
  if (query.isPending) return '正在检查服务器的动画渲染环境…'
  if (query.isError) return '暂时无法检查动画渲染环境，请检查连接后重新打开编辑器。'
  const renderer = query.data.motionRenderer
  if (renderer && !renderer.ready) return renderer.message
}
