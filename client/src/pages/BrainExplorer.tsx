import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { useIPC } from '../hooks/useIPC'
import { useDataRevision } from '../contexts/DataChangeContext'
import { useDebounce } from '../hooks/useDebounce'
import { FilterBar } from '../components/explorer/FilterBar'
import { ListView } from '../components/explorer/ListView'
import { GraphView } from '../components/explorer/GraphView'
import { DetailPanel } from '../components/explorer/DetailPanel'
import type { ExplorerFilter } from '../lib/api'

export function BrainExplorer() {
  const { t } = useTranslation('explorer')
  const [searchParams, setSearchParams] = useSearchParams()

  const [options, setOptions] = useState<ExplorerFilter>(() => ({
    sortBy: 'created',
    sortDir: 'DESC',
    limit: 30,
    offset: 0,
    // 与 FilterBar 滑块默认显示值保持一致，避免首次加载时后端不加热度过滤
    heatMin: 0.05,
  }))
  // URL 是标签筛选的唯一来源，前进、后退和清空链接时也保持一致。
  const tags = searchParams.get('tag') || undefined
  const filter = { ...options, tags }
  const [selectedId, setSelectedId] = useState<string | null>(
    searchParams.get('node') || null,
  )
  const [viewMode, setViewMode] = useState<'list' | 'graph'>('list')
  const [page, setPage] = useState(0)
  // perf-optimization-2026-05-17 P2-2:GraphView 节点上限。默认 500,用户可
  // 在 GraphToolbar 调到 200/500/1000/2000。d3 force 是 O(n²),万节点级别
  // 直接锁死 renderer——加显式上限避免误开导致卡死。
  const [graphLimit, setGraphLimit] = useState(500)

  // Sync URL params
  useEffect(() => {
    const nodeParam = searchParams.get('node')
    if (nodeParam) {
      setSelectedId(nodeParam)
      // 一次性消费 entry intent:清掉 node,避免后续 tag 改动重跑本 effect 时把
      // 用户当前选中的节点 snap 回旧的 ?node=ID。
      setSearchParams(prev => {
        const p = new URLSearchParams(prev)
        p.delete('node')
        return p
      }, { replace: true })
    }
  }, [searchParams, setSearchParams])

  const rev = useDataRevision(['nodes', 'links'])
  const debouncedSearch = useDebounce(filter.search ?? '', 300)
  const useSearchMode = debouncedSearch.length > 0

  useEffect(() => { setPage(0) }, [debouncedSearch, tags])

  // window.api.nodes.list 把整个 filter 传后端，下面所有字段都参与查询。
  // deps 漏一个就意味着改这个过滤项不会触发重取，列表与实际过滤错位。
  // GraphView 已经做过同样补全 (filter.archived/sortDir/createdAfter/createdBefore/graphLimit)。
  // 注:deps 只列 filter 各字段而非 filter 对象本身,因为本组件每次渲染都会
  // 新建 filter(setFilter patch),依赖整个 filter 引用会引发不必要的 refetch。
  const fetchList = useCallback(
    async () => {
      if (viewMode !== 'list') return null
      return useSearchMode
        ? window.api.nodes.search(debouncedSearch, 30)
        : window.api.nodes.list({ ...filter, search: undefined, offset: page * 30 })
    },
    [
      viewMode, debouncedSearch, useSearchMode,
      filter.type, filter.tags, filter.sortBy, filter.sortDir,
      filter.heatMin, filter.heatMax, filter.archived,
      filter.createdAfter, filter.createdBefore, filter.limit,
      page,
    ],
  )
  const { data, loading, error } = useIPC(fetchList, rev)
  const listData = Array.isArray(data?.nodes) ? data : null
  const listFailed = !listData && (error || data)
  // 后台刷新可能移除最后一页的全部记录。空列表不显示翻页按钮，需主动回退。
  useEffect(() => {
    if (!listData || page === 0 || page * 30 < listData.total) return
    setPage(Math.max(0, Math.ceil(listData.total / 30) - 1))
  }, [listData, page])

  const handleFilterChange = (patch: Partial<ExplorerFilter>) => {
    const { tags, ...rest } = patch
    if ('tags' in patch) {
      setSearchParams(prev => {
        const p = new URLSearchParams(prev)
        if (tags) p.set('tag', tags)
        else p.delete('tag')
        return p
      }, { replace: true })
    }
    if (Object.keys(rest).length) setOptions(previous => ({ ...previous, ...rest }))
    setPage(0)
  }

  return (
    <div className="flex h-full gap-0">
      {/* Left panel */}
      <div className="flex-1 flex flex-col min-w-0 border-r border-white/5">
        {/* Filter bar (includes view switcher) */}
        <div className="px-4 pt-9 pb-3 border-b border-white/5">
          <FilterBar
            filter={filter}
            onFilterChange={handleFilterChange}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            filtersDisabled={viewMode === 'list' && useSearchMode}
          />
        </div>

        {/* View content */}
        <div className="flex-1 overflow-auto">
          {viewMode === 'list' ? (
            listFailed ? (
              <p className="py-20 text-center text-sm text-gray-500">{t('common:errors.somethingWentWrong')}</p>
            ) : (
              <ListView
                nodes={listData?.nodes ?? []}
                total={listData?.total ?? 0}
                page={page}
                onPageChange={setPage}
                selectedId={selectedId}
                onSelect={setSelectedId}
                loading={loading || !listData}
              />
            )
          ) : (
            <div className="relative h-full">
              <GraphView
                filter={{ ...filter, search: debouncedSearch || undefined, graphLimit }}
                selectedId={selectedId}
                onSelect={setSelectedId}
                graphLimit={graphLimit}
                onGraphLimitChange={setGraphLimit}
              />
            </div>
          )}
        </div>
      </div>

      {/* Right panel -- Detail */}
      <div className="w-[420px] flex-shrink-0 overflow-auto pt-8">
        <DetailPanel key={selectedId} nodeId={selectedId} onNavigate={setSelectedId} />
      </div>
    </div>
  )
}
