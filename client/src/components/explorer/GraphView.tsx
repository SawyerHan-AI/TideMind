import { useRef, useEffect, useLayoutEffect, useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
// d3 子包按需 import(perf-optimization-2026-05-17 P0-4):原 `import * as d3
// from 'd3'` 拉整个 d3 主包 ~400KB,实际只用 force / zoom / selection / drag。
import {
  forceSimulation,
  forceLink,
  forceManyBody,
  forceCenter,
  forceCollide,
  type Simulation,
  type SimulationNodeDatum,
  type SimulationLinkDatum,
  type ForceCenter,
} from 'd3-force'
import {
  zoom as d3Zoom,
  zoomIdentity,
  type ZoomBehavior,
  type ZoomTransform,
  type D3ZoomEvent,
} from 'd3-zoom'
import { select } from 'd3-selection'
import { drag as d3Drag } from 'd3-drag'
// d3-transition 通过副作用给 d3-selection 的 Selection 原型加上 .transition()
import 'd3-transition'
import { useIPC } from '../../hooks/useIPC'
import { useDataRevision } from '../../contexts/DataChangeContext'
import { GraphToolbar } from './GraphToolbar'
import { DERIVED_CATEGORY_COLORS, RELATION_COLORS, RELATION_LINE_STYLES } from '../../lib/constants'
import { deriveCategory } from '../../lib/dimensions'
import { brand, semantic } from '../../lib/tokens'
import type { ExplorerFilter, StructureHole } from '../../lib/api'

/* ---------- types ---------- */

interface GraphViewProps {
  filter: ExplorerFilter
  selectedId: string | null
  onSelect: (id: string | null) => void
  /** P2-2 节点上限(由父组件控制以便 BrainExplorer 在 list/graph 切换时持久化) */
  graphLimit?: number
  onGraphLimitChange?: (n: number) => void
}

interface SimNode extends SimulationNodeDatum {
  id: string
  type: string
  content: string
  title?: string | null
  heat: number
  refinement: number
  connectivity: number
  independence: number
  specificity: number
  subjectivity: number
  actuality: number
  project?: string | null
  is_keystone: number
  is_crystal: number
  is_tag: number
  is_meta: number
  color: string
  dimmedColor: string
  // d3 adds x, y, vx, vy, fx, fy
}

interface LinkRelation {
  type: string
  confidence: number
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  id: string
  from_id: string
  to_id: string
  relation: LinkRelation[]
  strength: number
  status: string
  color: string
  highlightedColor: string
  dash: number[]
}

/* ---------- helpers ---------- */

function nodeRadius(node: SimNode): number {
  return 4 + Math.min(node.connectivity * 2, 12)
}

// Link colors and dash patterns do not change during the simulation.
function linkStyle(relation: LinkRelation[]) {
  const valid = Array.isArray(relation) ? relation.filter(r => r && typeof r.type === 'string') : []
  const type = valid.length
    ? valid.reduce((best, r) => r.confidence > best.confidence ? r : best).type
    : 'analogous'
  const color = RELATION_COLORS[type] ?? RELATION_COLORS.analogous
  const style = RELATION_LINE_STYLES[type] ?? 'dashed'
  return {
    color: hexWithAlpha(color, 0.4),
    highlightedColor: hexWithAlpha(color, 0.8),
    dash: style === 'dashed' ? [5, 5] : style === 'dotted' ? [2, 2] : [],
  }
}

function truncate(s: string, len: number): string {
  return s.length <= len ? s : s.slice(0, len) + '...'
}

/** Draw a 5-pointed star at (cx, cy) */
function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath()
  for (let i = 0; i < 5; i++) {
    const angle = (i * 4 * Math.PI) / 5 - Math.PI / 2
    const method = i === 0 ? 'moveTo' : 'lineTo'
    ctx[method](cx + r * Math.cos(angle), cy + r * Math.sin(angle))
  }
  ctx.closePath()
}

/* ---------- component ---------- */

export function GraphView({ filter, selectedId: detailId, onSelect, graphLimit = 500, onGraphLimitChange }: GraphViewProps) {
  const { t } = useTranslation('explorer')
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const simulationRef = useRef<Simulation<SimNode, SimLink> | null>(null)
  const transformRef = useRef<ZoomTransform>(zoomIdentity)
  const nodesRef = useRef<SimNode[]>([])
  const linksRef = useRef<SimLink[]>([])
  const sizeRef = useRef({ width: 0, height: 0 })
  const labelColors = useRef({ primary: 'currentColor', secondary: 'currentColor' })
  const rafRef = useRef<number>(0)
  const zoomBehaviorRef = useRef<ZoomBehavior<HTMLCanvasElement, unknown> | null>(null)
  const draggedNodeRef = useRef<SimNode | null>(null)
  const pathRequest = useRef(0)

  // toolbar state
  const [neighborhoodDepth, setNeighborhoodDepth] = useState(0)
  const [pathMode, setPathMode] = useState(false)
  const [pathFrom, setPathFrom] = useState<string | null>(null)
  const [showStructureHoles, setShowStructureHoles] = useState(false)
  const [requestedThreshold, setConnectivityThreshold] = useState(0)
  const [highlightedPath, setHighlightedPath] = useState<Set<string>>(new Set())
  const [structureHoles, setStructureHoles] = useState<StructureHole[]>([])

  // data fetching
  const rev = useDataRevision(['nodes', 'links'])
  // structure-holes 单独一条 revision(v0.2.74):冷启 cache miss 时 IPC 先返回空 +
  // 后台 worker 预计算,算完主进程 emit data-changed{scopes:['structure-holes']}。
  // 订阅这条 revision 让面板在预计算完成后自动重取,而不是停在空状态等用户手动切换。
  const structureHolesRev = useDataRevision(['structure-holes'])
  // 修复 M33(2026-05-09):deps 加 archived/sortBy/sortDir/createdAfter/createdBefore。
  // 修复 (2026-05-19):再补 graphLimit。父组件把 graphLimit 通过 filter 透传,
  // 后端 nodes.graph(filter) 用它决定 Top-N。如果不放进 deps,GraphToolbar 切换
  // 节点上限(500/2000)时 IPC 不重取,图始终是初次的节点数,性能优化的限流控件失效。
  // 注:deps 只列 filter 各字段而非 filter 对象本身,因为父组件每次渲染都会
  // 新建 filter 对象引用 — 若依赖 filter,IPC 会被不必要地重取。
  const fetchGraph = useCallback(() => window.api.nodes.graph(filter), [
    filter.type, filter.tags, filter.heatMin, filter.heatMax, filter.search,
    filter.archived, filter.sortBy, filter.sortDir,
    filter.createdAfter, filter.createdBefore,
    filter.graphLimit,
  ])
  // 换查询或关闭路径工具时，旧图上的请求和起点都不应影响新图。
  useEffect(() => {
    setPathFrom(null)
    setHighlightedPath(path => path.size ? new Set() : path)
    return () => { pathRequest.current++ }
  }, [fetchGraph])
  const { data, error } = useIPC(fetchGraph, rev)
  // 参数不合法时 IPC 会返回结构化错误，不能把它当成图数据迭代。
  const graphData = data && Array.isArray(data.nodes) && Array.isArray(data.links) ? data : null
  const maxConnectivity = useMemo(() =>
    graphData?.nodes.reduce((max, node) => Math.max(max, node.connectivity), 0) ?? 0, [graphData])
  const connectivityThreshold = Math.min(requestedThreshold, maxConnectivity)
  // 详情可以来自列表或外部链接。图上没有这个节点时，不用它裁剪整张图。
  const selectedId = useMemo(() => {
    if (!detailId) return null
    const selected = graphData?.nodes.find(node => node.id === detailId)
    return selected && selected.connectivity >= connectivityThreshold ? detailId : null
  }, [graphData, detailId, connectivityThreshold])

  // Start the async read as soon as the toggle or Worker notification commits.
  // This does not wait for the Worker or perform graph computation on the UI thread.
  useLayoutEffect(() => {
    if (showStructureHoles) {
      let cancelled = false
      window.api.nodes.structureHoles(10)
        .then(result => { if (!cancelled) setStructureHoles(result) })
        .catch(() => { if (!cancelled) setStructureHoles([]) })
      return () => { cancelled = true }
    } else {
      setStructureHoles(previous => previous.length ? [] : previous)
    }
    // structureHolesRev:后台 worker 预计算完成后 emit 的 data-changed 会 bump 它,
    // 触发本 effect 重取(冷启首次 cache miss 返回空之后的自动刷新)。
  }, [showStructureHoles, structureHolesRev])

  // adjacency map for neighbor lookups
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>()
    if (!graphData) return map
    for (const l of graphData.links) {
      if (!map.has(l.from_id)) map.set(l.from_id, new Set())
      if (!map.has(l.to_id)) map.set(l.to_id, new Set())
      map.get(l.from_id)!.add(l.to_id)
      map.get(l.to_id)!.add(l.from_id)
    }
    return map
  }, [graphData])

  // compute N-hop neighborhood of selected node
  const neighborhoodSet = useMemo(() => {
    if (!selectedId || neighborhoodDepth === 0) return null
    const visited = new Set([selectedId])
    let frontier = [selectedId]
    for (let d = 0; d < neighborhoodDepth && frontier.length; d++) {
      const next: string[] = []
      for (const id of frontier) {
        for (const neighbor of adjacency.get(id) ?? []) {
          if (visited.has(neighbor)) continue
          visited.add(neighbor)
          next.push(neighbor)
        }
      }
      frontier = next
    }
    return visited
  }, [selectedId, neighborhoodDepth, adjacency])

  // 1-hop neighbors of selected
  const selectedNeighbors = useMemo(() => {
    if (!selectedId) return new Set<string>()
    return adjacency.get(selectedId) ?? new Set<string>()
  }, [selectedId, adjacency])

  // 所有画布操作共用一套可见性规则，隐藏节点也不能命中或影响缩放边界。
  const isVisible = useCallback((node: SimNode) => {
    return node.connectivity >= connectivityThreshold && (!neighborhoodSet || neighborhoodSet.has(node.id))
  }, [connectivityThreshold, neighborhoodSet])

  const holeNodeIds = useMemo(() =>
    new Set(structureHoles.flatMap(hole => [hole.nodeA, hole.nodeB])), [structureHoles])

  // O(1) lookup map for nodes — rebuilt when simulation nodes change
  const nodesByIdRef = useRef<Map<string, SimNode>>(new Map())
  // Keep the map in sync: updated inside the data-sync effect below

  /* ---- Render function ---- */
  const render = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const { width, height } = sizeRef.current
    const dpr = window.devicePixelRatio || 1
    const transform = transformRef.current

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    if (!graphData) {
      ctx.restore()
      return
    }
    ctx.translate(transform.x, transform.y)
    ctx.scale(transform.k, transform.k)

    const nodes = nodesRef.current
    const links = linksRef.current
    const pathSet = highlightedPath
    const nodesById = nodesByIdRef.current

    // Draw structure hole dashed lines
    if (structureHoles.length > 0) {
      ctx.strokeStyle = `${semantic.amber}66`
      ctx.lineWidth = 1.5
      ctx.setLineDash([4, 4])
      for (const hole of structureHoles) {
        const a = nodesById.get(hole.nodeA)
        const b = nodesById.get(hole.nodeB)
        if (a && b && isVisible(a) && isVisible(b) && a.x != null && a.y != null && b.x != null && b.y != null) {
          ctx.beginPath()
          ctx.moveTo(a.x, a.y)
          ctx.lineTo(b.x, b.y)
          ctx.stroke()
        }
      }
      ctx.setLineDash([])
    }

    // Draw links
    let lastDash: number | undefined
    for (const link of links) {
      const source = link.source as SimNode
      const target = link.target as SimNode
      if (source.x == null || source.y == null || target.x == null || target.y == null) continue
      if (!isVisible(source) || !isVisible(target)) continue

      const inPath = pathSet.size > 0 && pathSet.has(source.id) && pathSet.has(target.id)
      const baseThickness = 1 + link.strength * 3
      const thickness = inPath ? baseThickness * 2 : baseThickness
      ctx.beginPath()
      if (lastDash !== link.dash[0]) {
        ctx.setLineDash(link.dash)
        lastDash = link.dash[0]
      }
      ctx.strokeStyle = inPath ? link.highlightedColor : link.color
      ctx.lineWidth = thickness
      ctx.moveTo(source.x, source.y)
      ctx.lineTo(target.x, target.y)
      ctx.stroke()
    }
    ctx.setLineDash([])

    // Draw nodes
    const showLabelsZoom = transform.k > 1.2
    for (const node of nodes) {
      if (node.x == null || node.y == null) continue
      if (!isVisible(node)) continue

      const r = nodeRadius(node)
      const isSelected = node.id === selectedId
      const isNeighbor = selectedNeighbors.has(node.id)
      const isHoleNode = holeNodeIds.has(node.id)

      // opacity: if something is selected, dim nodes outside the active neighborhood
      let dimmed = false
      if (selectedId) {
        const inNeighborhood = neighborhoodSet
          ? neighborhoodSet.has(node.id)  // N-hop mode: use full depth set
          : isNeighbor                     // default: 1-hop neighbors
        dimmed = !isSelected && !inNeighborhood
      }

      // node circle
      ctx.beginPath()
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2)
      ctx.fillStyle = dimmed ? node.dimmedColor : node.color
      ctx.fill()

      // selected ring
      if (isSelected) {
        ctx.beginPath()
        ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2)
        ctx.strokeStyle = brand.primary
        ctx.lineWidth = 2
        ctx.stroke()
      }

      // path-from indicator (green ring for first node in path mode)
      if (pathFrom && node.id === pathFrom) {
        ctx.beginPath()
        ctx.arc(node.x, node.y, r + 5, 0, Math.PI * 2)
        ctx.strokeStyle = semantic.green
        ctx.lineWidth = 2.5
        ctx.stroke()
      }

      // highlighted path node indicator
      if (pathSet.size > 0 && pathSet.has(node.id)) {
        ctx.beginPath()
        ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2)
        ctx.strokeStyle = brand.primary
        ctx.lineWidth = 2
        ctx.stroke()
      }

      // keystone star
      if (node.is_keystone) {
        ctx.fillStyle = hexWithAlpha('#fbbf24', (0.3 + node.heat * 0.7) * (dimmed ? 0.3 : 1))
        drawStar(ctx, node.x + r + 4, node.y - r - 2, 4)
        ctx.fill()
      }

      // structure hole highlight ring
      if (isHoleNode) {
        ctx.beginPath()
        ctx.arc(node.x, node.y, r + 6, 0, Math.PI * 2)
        ctx.strokeStyle = `${semantic.amber}99`
        ctx.lineWidth = 1.5
        ctx.setLineDash([3, 3])
        ctx.stroke()
        ctx.setLineDash([])
      }

      // labels: show for selected, neighbors, or when zoomed in
      if (isSelected || isNeighbor || showLabelsZoom) {
        ctx.fillStyle = isSelected || isNeighbor ? labelColors.current.primary : labelColors.current.secondary
        ctx.font = '10px ui-sans-serif, system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillText(truncate(node.content || node.title || '', 10), node.x, node.y + r + 3)
      }
    }

    ctx.restore()
  }, [graphData, selectedId, selectedNeighbors, highlightedPath, neighborhoodSet, isVisible, structureHoles, holeNodeIds, pathFrom])

  /*
   * KEY FIX: use a ref so simulation ticks / zoom / resize always call
   * the LATEST render, not the one captured when the callback was created.
   */
  const renderRef = useRef(render)
  renderRef.current = render

  /** Stable scheduleRender — never changes identity, always calls latest render via ref */
  const scheduleRender = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => renderRef.current())
  }, []) // empty deps: stable reference forever

  // Cancel any pending RAF on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
    }
  }, [])

  /* ---- Convert raw data into SimNode/SimLink, preserving positions ---- */
  useLayoutEffect(() => {
    if (!graphData) {
      simulationRef.current?.stop()
      return
    }

    const nodes: SimNode[] = graphData.nodes.map(n => {
      const old = nodesByIdRef.current.get(n.id)
      const cat = deriveCategory(n.specificity ?? 0.5, n.subjectivity ?? 0.5, n.actuality ?? 0.5)
      const base = DERIVED_CATEGORY_COLORS[cat] ?? semantic.gray
      const alpha = 0.3 + n.heat * 0.7
      return {
        ...n,
        color: hexWithAlpha(base, alpha),
        dimmedColor: hexWithAlpha(base, alpha * 0.3),
        x: old?.x ?? sizeRef.current.width / 2 + (Math.random() - 0.5) * 200,
        y: old?.y ?? sizeRef.current.height / 2 + (Math.random() - 0.5) * 200,
      }
    })

    const nodesById = new Map(nodes.map(n => [n.id, n]))
    const links: SimLink[] = graphData.links
      .filter(l => nodesById.has(l.from_id) && nodesById.has(l.to_id))
      .map(l => ({
        ...l,
        ...linkStyle(l.relation),
        source: l.from_id,
        target: l.to_id,
      }))

    nodesRef.current = nodes
    linksRef.current = links
    nodesByIdRef.current = nodesById

    const { width, height } = sizeRef.current

    // perf-optimization-2026-05-17 P2-2:filter 变化时不再 stop + 新建 simulation,
    // 改成增量更新——同一个 simulation 实例换 nodes/links,alpha 设 0.3 让冲击
    // 柔和。这样:
    //  - 缩放/拖动/选中状态保留(simulation 内部状态延续)
    //  - 节点位置渐进过渡而不是闪动
    //  - filter 频繁切换(用户调滑块/搜索)不再每次都 O(n) 重启冲击
    //
    // 注意:simulation 的销毁不能放在本 effect 的 cleanup 里——React 在 effect
    // 重跑前必先执行上一次 cleanup,若 cleanup 里 stop + 清空 ref,下一次进入时
    // `existing` 恒为 null,增量分支永远不可达(每次都全量重建并以 alpha=1 重热)。
    // 销毁统一放在下面的 unmount-only effect。
    const existing = simulationRef.current
    if (existing) {
      existing.nodes(nodes)
      const linkForce = existing.force('link') as ReturnType<typeof forceLink<SimNode, SimLink>> | undefined
      if (linkForce) linkForce.links(links)
      // 居中力随窗口尺寸更新(尺寸变化时也走这里)
      const centerForce = existing.force('center') as ForceCenter<SimNode> | undefined
      if (centerForce) centerForce.x(width / 2).y(height / 2)
      existing.alpha(0.3).restart()
      return
    }

    const sim = forceSimulation<SimNode>(nodes)
      .force('link', forceLink<SimNode, SimLink>(links).id(d => d.id).distance(80))
      .force('charge', forceManyBody().strength(-120))
      .force('center', forceCenter(width / 2, height / 2))
      .force('collision', forceCollide<SimNode>().radius(d => nodeRadius(d) + 2))
      .alphaDecay(0.02)
      .on('tick', () => scheduleRender()) // scheduleRender is stable, always calls latest render

    simulationRef.current = sim
  }, [graphData, scheduleRender])

  // React has committed a visual change. Draw it before paint instead of
  // waiting for an additional frame. D3 ticks and zoom still coalesce via RAF.
  useLayoutEffect(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    render()
  }, [render])

  // simulation 只在组件 unmount 时销毁(见上方 P2-2 注释)
  useEffect(() => {
    return () => {
      simulationRef.current?.stop()
      simulationRef.current = null
    }
  }, [])

  /* ---- Canvas sizing ---- */
  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    const resizeCanvas = () => {
      const rect = container.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      sizeRef.current = { width: rect.width, height: rect.height }
      canvas.width = rect.width * dpr
      canvas.height = rect.height * dpr
      canvas.style.width = `${rect.width}px`
      canvas.style.height = `${rect.height}px`

      // update center force
      if (simulationRef.current) {
        const center = simulationRef.current.force('center') as ForceCenter<SimNode> | undefined
        if (center) {
          center.x(rect.width / 2).y(rect.height / 2)
        }
      }
      scheduleRender()
    }

    // Canvas 不会像 DOM 文字一样随主题重绘。只在主题变化时读取 CSS，避免每帧强制布局。
    const updateColors = () => {
      const style = getComputedStyle(canvas)
      labelColors.current = {
        primary: style.getPropertyValue('--fg-primary').trim() || 'currentColor',
        secondary: style.getPropertyValue('--fg-secondary').trim() || 'currentColor',
      }
      scheduleRender()
    }
    const theme = new MutationObserver(updateColors)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const observer = new ResizeObserver(resizeCanvas)
    observer.observe(container)
    updateColors()
    resizeCanvas()

    return () => { observer.disconnect(); theme.disconnect() }
  }, [scheduleRender])

  /* ---- Hit test ---- */
  const hitTest = useCallback((px: number, py: number): SimNode | null => {
    if (!graphData) return null
    const t = transformRef.current
    const x = (px - t.x) / t.k
    const y = (py - t.y) / t.k

    // Check in reverse order so top-drawn nodes are checked first
    const nodes = nodesRef.current
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]
      if (node.x == null || node.y == null || !isVisible(node)) continue
      const r = nodeRadius(node) + 2
      const dx = node.x - x
      const dy = node.y - y
      if (dx * dx + dy * dy <= r * r) return node
    }
    return null
  }, [graphData, isVisible])

  /* ---- Click (via pointerup to avoid D3 drag suppression) ---- */
  const pointerDownRef = useRef<{ x: number; y: number; time: number } | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const handlePointerDown = (e: PointerEvent) => {
      pointerDownRef.current = { x: e.clientX, y: e.clientY, time: Date.now() }
    }

    const handlePointerUp = (e: PointerEvent) => {
      const down = pointerDownRef.current
      pointerDownRef.current = null
      if (!down) return

      // Only treat as click if pointer moved < 5px and held < 500ms
      const dx = e.clientX - down.x
      const dy = e.clientY - down.y
      if (dx * dx + dy * dy > 25 || Date.now() - down.time > 500) return

      const rect = canvas.getBoundingClientRect()
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      const node = hitTest(px, py)

      if (node) {
        if (pathMode) {
          const request = ++pathRequest.current
          if (!pathFrom) {
            setHighlightedPath(new Set())
            setPathFrom(node.id)
          } else {
            window.api.nodes.path(pathFrom, node.id)
              .then(result => { if (request === pathRequest.current) setHighlightedPath(new Set(result.path)) })
              .catch(() => { if (request === pathRequest.current) setHighlightedPath(new Set()) })
            setPathFrom(null)
            // Keep pathMode on so user can see the result and toggle off manually
          }
        } else {
          onSelect(node.id)
          setHighlightedPath(new Set()) // clear any previous path
        }
      } else {
        // Click on empty space: deselect & clear path
        if (!pathMode) {
          onSelect(null)
          setHighlightedPath(new Set())
        }
      }
    }

    canvas.addEventListener('pointerdown', handlePointerDown)
    canvas.addEventListener('pointerup', handlePointerUp)
    return () => {
      canvas.removeEventListener('pointerdown', handlePointerDown)
      canvas.removeEventListener('pointerup', handlePointerUp)
    }
  }, [hitTest, onSelect, pathMode, pathFrom])

  /* ---- Drag ---- */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const sel = select(canvas)

    const drag = d3Drag<HTMLCanvasElement, unknown, { x: number; y: number; node: SimNode } | null>()
      .container(canvas)
      .subject((event) => {
        const node = hitTest(event.x, event.y)
        if (node) {
          // Return the node as subject with screen coords for d3
          const t = transformRef.current
          return { x: node.x! * t.k + t.x, y: node.y! * t.k + t.y, node }
        }
        return null
      })
      .on('start', (event) => {
        const node: SimNode = event.subject.node
        // Don't restart simulation here — wait for actual drag movement
        node.fx = node.x
        node.fy = node.y
        draggedNodeRef.current = node
      })
      .on('drag', (event) => {
        const node = draggedNodeRef.current
        if (!node) return
        // Restart simulation only on actual drag movement
        if (!event.active) simulationRef.current?.alphaTarget(0.3).restart()
        const t = transformRef.current
        node.fx = (event.x - t.x) / t.k
        node.fy = (event.y - t.y) / t.k
      })
      .on('end', (event) => {
        const node = draggedNodeRef.current
        if (!event.active) simulationRef.current?.alphaTarget(0)
        if (node) {
          node.fx = null
          node.fy = null
        }
        draggedNodeRef.current = null
      })

    // d3-zoom 会截断 mousedown 的后续监听。先尝试拖拽节点，空白处再交给平移。
    const zoom = d3Zoom<HTMLCanvasElement, unknown>()
      .scaleExtent([0.1, 8])
      .on('zoom', (event: D3ZoomEvent<HTMLCanvasElement, unknown>) => {
        transformRef.current = event.transform
        scheduleRender()
      })
    zoomBehaviorRef.current = zoom
    sel.call(drag).call(zoom).on('dblclick.zoom', null)

    return () => {
      sel.on('.drag', null).on('.zoom', null)
    }
  }, [hitTest, scheduleRender])

  /* ---- Double-click: center on node ---- */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const handleDblClick = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      const node = hitTest(px, py)
      if (node && node.x != null && node.y != null) {
        const { width, height } = sizeRef.current
        const targetK = 2
        const tx = width / 2 - node.x * targetK
        const ty = height / 2 - node.y * targetK
        const newTransform = zoomIdentity.translate(tx, ty).scale(targetK)

        const sel = select(canvas)
        if (zoomBehaviorRef.current) {
          sel.transition().duration(500).call(zoomBehaviorRef.current.transform, newTransform)
        }
        onSelect(node.id)
      }
    }

    canvas.addEventListener('dblclick', handleDblClick)
    return () => canvas.removeEventListener('dblclick', handleDblClick)
  }, [hitTest, onSelect])

  /* ---- Toolbar handlers ---- */
  const handleZoomIn = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !zoomBehaviorRef.current) return
    select(canvas).transition().duration(300).call(zoomBehaviorRef.current.scaleBy, 1.5)
  }, [])

  const handleZoomOut = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !zoomBehaviorRef.current) return
    select(canvas).transition().duration(300).call(zoomBehaviorRef.current.scaleBy, 1 / 1.5)
  }, [])

  const handleFitAll = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !zoomBehaviorRef.current) return
    const nodes = nodesRef.current
    if (!graphData || nodes.length === 0) return

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const n of nodes) {
      if (n.x == null || n.y == null || !isVisible(n)) continue
      const r = nodeRadius(n)
      minX = Math.min(minX, n.x - r)
      minY = Math.min(minY, n.y - r)
      maxX = Math.max(maxX, n.x + r)
      maxY = Math.max(maxY, n.y + r)
    }

    if (!isFinite(minX)) return

    const { width, height } = sizeRef.current
    const padding = 40
    const gw = maxX - minX || 1
    const gh = maxY - minY || 1
    if (width <= padding * 2 || height <= padding * 2) return
    const scale = Math.min((width - padding * 2) / gw, (height - padding * 2) / gh, 4)
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const tx = width / 2 - cx * scale
    const ty = height / 2 - cy * scale

    const newTransform = zoomIdentity.translate(tx, ty).scale(scale)
    select(canvas).transition().duration(500).call(zoomBehaviorRef.current.transform, newTransform)
  }, [graphData, isVisible])

  const handlePathModeToggle = useCallback(() => {
    pathRequest.current++
    setPathFrom(null)
    setHighlightedPath(new Set())
    setPathMode(m => !m)
  }, [])

  return (
    <div ref={containerRef} className="relative w-full h-full">
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
        style={{ cursor: pathMode ? 'crosshair' : 'default' }}
      />
      <GraphToolbar
        neighborhoodDepth={neighborhoodDepth}
        onNeighborhoodDepthChange={setNeighborhoodDepth}
        pathMode={pathMode}
        pathFrom={pathFrom}
        onPathModeToggle={handlePathModeToggle}
        showStructureHoles={showStructureHoles}
        onStructureHolesToggle={() => setShowStructureHoles(v => !v)}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onFitAll={handleFitAll}
        connectivityThreshold={connectivityThreshold}
        onConnectivityThresholdChange={setConnectivityThreshold}
        maxConnectivity={maxConnectivity}
        graphLimit={graphLimit}
        onGraphLimitChange={onGraphLimitChange}
        renderedNodeCount={graphData?.nodes.length}
      />
      {/* Loading indicator */}
      {!graphData && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="text-gray-500 text-sm">
            {error || data ? t('common:errors.somethingWentWrong') : t('explorer:graph.loading')}
          </div>
        </div>
      )}
      {graphData && graphData.nodes.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="text-gray-500 text-sm">{t('explorer:graph.noData')}</div>
        </div>
      )}
    </div>
  )
}

/* ---- utility ---- */
function hexWithAlpha(hex: string, alpha: number): string {
  // Expects a 6-digit #RRGGBB string (all callers in this file use that format)
  if (hex.length !== 7 || !hex.startsWith('#')) {
    // Fallback: return a transparent black rather than NaN-based rgba
    return `rgba(0, 0, 0, ${alpha})`
  }
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
