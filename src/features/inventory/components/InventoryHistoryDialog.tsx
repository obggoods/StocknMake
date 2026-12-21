import { useEffect, useRef, useState } from "react"
import { AppButton } from "@/components/app/AppButton"
import { AppSelect } from "@/components/app/AppSelect"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  listInventoryHistory, listInventoryHistoryStores, movementLabels,
  type InventoryMovement, type InventoryStockLocation, type MovementType,
} from "@/data/inventoryHistory"

const quantity = new Intl.NumberFormat("ko-KR")
const dateTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "short", timeZone: "Asia/Seoul",
})
const all = "__all__"
const headquarters = "headquarters"
const storePrefix = "store:"
const periodOptions = [
  { value: "1", label: "최근 1개월" }, { value: "3", label: "최근 3개월" },
  { value: "6", label: "최근 6개월" }, { value: "custom", label: "직접 지정" },
]
const movementOptions = [
  { value: all, label: "모든 변동 유형" },
  ...Object.entries(movementLabels).map(([value, label]) => ({ value, label })),
]

function dayAfter(day: string) {
  const date = new Date(day + "T00:00:00Z")
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

function monthsBefore(day: string, months: number) {
  const date = new Date(day + "T00:00:00Z")
  const dayOfMonth = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() - months)
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(dayOfMonth, lastDay))
  return date.toISOString().slice(0, 10)
}

function MovementReason({ row }: { row: InventoryMovement }) {
  const short = row.movement_type === "sale" && row.sold_qty !== null && row.sold_qty > -row.quantity_delta
  return (
    <div className="min-w-0">
      <div>{movementLabels[row.movement_type]}</div>
      {row.period_month && <div className="text-xs text-muted-foreground">{row.period_month} 정산</div>}
      {short && <div className="text-xs text-destructive">재고 부족 · 판매 {quantity.format(row.sold_qty ?? 0)}개</div>}
    </div>
  )
}

function Delta({ amount }: { amount: number }) {
  return (
    <span className={amount > 0 ? "rounded bg-success px-1 text-success-foreground" : amount < 0 ? "text-destructive" : undefined}>
      {amount > 0 ? "+" : ""}{quantity.format(amount)}개
    </span>
  )
}

function locationLabel(row: InventoryMovement) {
  return row.stock_location === "headquarters" ? "본사" : `입점처 · ${row.store_name}`
}

export function InventoryHistoryDialog({ initialLocation, currentStores, onClose }: {
  initialLocation: "all" | "headquarters" | { storeId: string }
  currentStores: readonly { id: string; name: string }[]
  onClose: () => void
}) {
  const [today] = useState(() => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10))
  const [location, setLocation] = useState(() =>
    typeof initialLocation === "object" ? storePrefix + initialLocation.storeId
      : initialLocation === headquarters ? headquarters : all)
  const [stores, setStores] = useState<{ store_id: string; store_name: string }[]>([])
  const [product, setProduct] = useState("")
  const [kind, setKind] = useState(all)
  const [period, setPeriod] = useState("1")
  const [start, setStart] = useState(() => monthsBefore(today, 1))
  const [end, setEnd] = useState(today)
  const [page, setPage] = useState<{ rows: InventoryMovement[]; hasMore: boolean }>({ rows: [], hasMore: false })
  const [loadedFilter, setLoadedFilter] = useState("")
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const request = useRef<AbortController | null>(null)
  const pagination = useRef<AbortController | null>(null)

  const fromDay = period === "custom" ? start : monthsBefore(today, Number(period))
  const untilDay = period === "custom" ? end : today
  const invalid = !/^\d{4}-\d{2}-\d{2}$/.test(fromDay) || !/^\d{4}-\d{2}-\d{2}$/.test(untilDay) || fromDay > untilDay
  const locationScope: InventoryStockLocation | undefined =
    location === all ? undefined : location === headquarters ? headquarters : "store"
  const storeId = locationScope === "store" ? location.slice(storePrefix.length) : undefined
  const filterKey = JSON.stringify([location, product, kind, fromDay, untilDay, attempt])
  const currentPage = loadedFilter === filterKey

  useEffect(() => {
    const controller = new AbortController()
    void listInventoryHistoryStores(controller.signal).then(setStores).catch(() => {
      if (!controller.signal.aborted) setStores([])
    })
    return () => controller.abort()
  }, [attempt])

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    pagination.current?.abort()
    const timer = window.setTimeout(() => {
      setLoadedFilter(filterKey)
      setPage({ rows: [], hasMore: false })
      setLoadingMore(false)
      setError("")
      if (invalid) {
        setLoading(false)
        return
      }
      setLoading(true)
      void listInventoryHistory({
        from: fromDay + "T00:00:00+09:00", until: dayAfter(untilDay) + "T00:00:00+09:00",
        location: locationScope,
        store: storeId,
        product: product.trim() || undefined,
        kind: kind === all ? undefined : kind as MovementType,
      }, controller.signal).then(result => {
        if (!controller.signal.aborted) setPage(result)
      }).catch(() => {
        if (!controller.signal.aborted) setError("재고 변동 이력을 조회하지 못했어요.")
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    }, 200)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      pagination.current?.abort()
    }
  }, [filterKey, fromDay, invalid, kind, locationScope, product, storeId, untilDay])

  const loadMore = async () => {
    const cursor = page.rows[page.rows.length - 1]
    if (!cursor || loadingMore || !currentPage || invalid || request.current?.signal.aborted) return
    if (pagination.current && !pagination.current.signal.aborted) return
    const controller = new AbortController()
    pagination.current = controller
    setLoadingMore(true)
    setError("")
    try {
      const next = await listInventoryHistory({
        from: fromDay + "T00:00:00+09:00", until: dayAfter(untilDay) + "T00:00:00+09:00",
        location: locationScope,
        store: storeId,
        product: product.trim() || undefined,
        kind: kind === all ? undefined : kind as MovementType,
        cursor,
      }, controller.signal)
      if (!controller.signal.aborted) setPage(previous => ({ ...next, rows: [...previous.rows, ...next.rows] }))
    } catch {
      if (!controller.signal.aborted) setError("다음 재고 이력을 조회하지 못했어요.")
    } finally {
      if (pagination.current === controller) pagination.current = null
      if (!controller.signal.aborted) setLoadingMore(false)
    }
  }

  const storeNames = new Map(stores.map(s => [s.store_id, s.store_name]))
  for (const store of currentStores) storeNames.set(store.id, store.name)
  const locationOptions = [
    { value: all, label: "전체" },
    { value: headquarters, label: "본사" },
    ...Array.from(storeNames, ([id, name]) => ({ value: storePrefix + id, label: `입점처 · ${name}` })),
  ]

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="flex max-h-[90dvh] min-h-0 flex-col p-4 sm:max-w-4xl sm:p-6">
        <DialogHeader className="pr-7 text-left">
          <DialogTitle>재고 변동 이력</DialogTitle>
          <DialogDescription>본사와 입점처의 재고 변경 내역을 조회합니다.</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="min-w-0 space-y-1 text-sm"><div>재고 위치</div><AppSelect className="min-w-0" value={location} onValueChange={setLocation} options={locationOptions} placeholder="재고 위치" /></div>
            <label className="min-w-0 space-y-1 text-sm">제품 검색<Input value={product} maxLength={120} onChange={e => setProduct(e.target.value)} placeholder="제품명" /></label>
            <div className="min-w-0 space-y-1 text-sm"><div>조회 기간</div><AppSelect className="min-w-0" value={period} onValueChange={setPeriod} options={periodOptions} placeholder="조회 기간" /></div>
            <div className="min-w-0 space-y-1 text-sm"><div>변동 유형</div><AppSelect className="min-w-0" value={kind} onValueChange={setKind} options={movementOptions} placeholder="변동 유형" /></div>
          </div>
          {period === "custom" && <div className="grid grid-cols-2 gap-3">
            <label className="min-w-0 space-y-1 text-sm">시작일<Input className="min-w-0" type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
            <label className="min-w-0 space-y-1 text-sm">종료일<Input className="min-w-0" type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
          </div>}
          {invalid ? <p className="py-4 text-sm text-destructive">조회 시작일과 종료일을 확인해 주세요.</p> :
          !currentPage || loading ? <p role="status" className="py-6 text-sm text-muted-foreground">재고 변동 이력을 불러오는 중이에요.</p> : <>
            {error && <div role="alert" className="flex flex-wrap items-center gap-2 py-4 text-sm">
              <span>{error}</span><AppButton size="sm" variant="outline" onClick={() => page.rows.length ? void loadMore() : setAttempt(n => n + 1)}>다시 시도</AppButton>
            </div>}
            {!loading && !error && !page.rows.length && <p className="whitespace-pre-line py-8 text-center text-sm text-muted-foreground">
              {location === all && !product.trim() && kind === all && period === "1"
                ? "아직 기록된 재고 변동 이력이 없습니다.\n재고 변동 이력은 기능 적용 이후부터 기록됩니다."
                : "선택한 조건에 해당하는 재고 변동 이력이 없습니다."}
            </p>}
            {page.rows.length > 0 && <div className="hidden sm:block">
              <Table><TableHeader><TableRow>
                {["변경 일시", "재고 위치", "제품명", "변경 사유", "이전 재고", "변동량", "변경 후 재고"].map(label =>
                  <TableHead key={label}>{label}</TableHead>)}
              </TableRow></TableHeader><TableBody>
                {page.rows.map(row => <TableRow key={row.id}>
                  <TableCell>{dateTime.format(new Date(row.created_at))}</TableCell>
                  <TableCell className="whitespace-normal break-words">{locationLabel(row)}</TableCell>
                  <TableCell className="whitespace-normal break-words">{row.product_name}</TableCell>
                  <TableCell><MovementReason row={row} /></TableCell>
                  <TableCell className="text-right tabular-nums">{quantity.format(row.previous_qty)}개</TableCell>
                  <TableCell className="text-right tabular-nums"><Delta amount={row.quantity_delta} /></TableCell>
                  <TableCell className="text-right tabular-nums">{quantity.format(row.resulting_qty)}개</TableCell>
                </TableRow>)}
              </TableBody></Table>
            </div>}
            <ul className="space-y-2 sm:hidden">
              {page.rows.map(row => <li key={row.id} className="min-w-0 space-y-2 rounded-lg border p-3 text-sm">
                <div className="text-xs text-muted-foreground">{dateTime.format(new Date(row.created_at))}</div>
                <div className="break-all font-medium">{row.product_name}</div>
                <div className="break-all text-muted-foreground">{locationLabel(row)}</div>
                <MovementReason row={row} />
                <dl className="grid grid-cols-3 gap-1 text-xs tabular-nums">
                  <div><dt className="text-muted-foreground">이전 재고</dt><dd className="break-all">{quantity.format(row.previous_qty)}개</dd></div>
                  <div><dt className="text-muted-foreground">변동량</dt><dd className="break-all"><Delta amount={row.quantity_delta} /></dd></div>
                  <div><dt className="text-muted-foreground">변경 후 재고</dt><dd className="break-all">{quantity.format(row.resulting_qty)}개</dd></div>
                </dl>
              </li>)}
            </ul>
            {page.hasMore && !error && <AppButton className="w-full" variant="outline" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? "불러오는 중…" : "더 보기"}
            </AppButton>}
          </>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
