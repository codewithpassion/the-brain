/**
 * /wiki layout (W4a) — loads the sidebar tree once (wiki_list_pages) and renders the matched child
 * (index at /wiki/, page view at /wiki/$slug) into its Outlet. Two-column on md+, stacked on mobile.
 * The tree column is resizable by dragging its right edge (or arrow keys on the handle); the width
 * is remembered per browser in localStorage.
 */
import { createFileRoute, Outlet } from "@tanstack/react-router"
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react"
import { useEffect, useRef, useState } from "react"
import { RequireAuth } from "../components/RequireAuth"
import { WikiSidebar } from "../components/WikiSidebar"
import { wikiListPages } from "../server/fns"

export const Route = createFileRoute("/wiki")({
  loader: async () => {
    const res = await wikiListPages({ data: { limit: 500 } })
    return { pages: res.ok ? res.data.pages : [] }
  },
  component: WikiLayout,
})

const WIDTH_KEY = "brain-wiki-sidebar-width"
const DEFAULT_WIDTH = 240
const MIN_WIDTH = 180
const MAX_WIDTH = 640
const KEY_STEP = 16

const clampWidth = (w: number): number => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w)))

const saveWidth = (w: number): void => {
  try {
    localStorage.setItem(WIDTH_KEY, String(w))
  } catch {
    /* storage blocked (private mode) — the width just isn't remembered */
  }
}

/** The tree column width: restored from localStorage after mount (SSR renders the default). */
function useSidebarWidth() {
  const [width, setWidth] = useState(DEFAULT_WIDTH)
  useEffect(() => {
    try {
      const stored = Number(localStorage.getItem(WIDTH_KEY))
      if (stored > 0) setWidth(clampWidth(stored))
    } catch {
      /* storage blocked — keep the default */
    }
  }, [])
  return [width, setWidth] as const
}

function ResizeHandle({ width, onResize }: { width: number; onResize: (w: number) => void }) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null)

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { startX: e.clientX, startWidth: width }
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    onResize(clampWidth(drag.current.startWidth + e.clientX - drag.current.startX))
  }
  const onPointerUp = () => {
    if (!drag.current) return
    drag.current = null
    saveWidth(width)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const delta = e.key === "ArrowLeft" ? -KEY_STEP : e.key === "ArrowRight" ? KEY_STEP : 0
    if (delta === 0) return
    e.preventDefault()
    const next = clampWidth(width + delta)
    onResize(next)
    saveWidth(next)
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a draggable splitter has no native element; role=separator is the ARIA pattern
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize wiki tree"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      onDoubleClick={() => {
        onResize(DEFAULT_WIDTH)
        saveWidth(DEFAULT_WIDTH)
      }}
      title="Drag to resize, double-click to reset"
      className="absolute inset-y-0 right-0 hidden w-1.5 cursor-col-resize touch-none hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none md:block"
    />
  )
}

function WikiLayout() {
  const { pages } = Route.useLoaderData()
  const [width, setWidth] = useSidebarWidth()
  return (
    <RequireAuth>
      <div
        className="grid grid-cols-1 gap-6 md:grid-cols-[var(--wiki-tree-w)_minmax(0,1fr)]"
        style={{ "--wiki-tree-w": `${width}px` } as CSSProperties}
      >
        <aside className="relative md:sticky md:top-6 md:max-h-[calc(100vh-3rem)] md:self-start md:overflow-y-auto md:border-border md:border-r md:pr-4">
          <WikiSidebar pages={pages} />
          <ResizeHandle width={width} onResize={setWidth} />
        </aside>
        <div className="min-w-0">
          <Outlet />
        </div>
      </div>
    </RequireAuth>
  )
}
