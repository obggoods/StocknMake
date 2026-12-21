import { type WheelEvent, useEffect, useMemo, useRef, useState } from "react"
import { Check, ChevronsUpDown, Trash2 } from "lucide-react"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { AppButton } from "@/components/app/AppButton"
import { AppInput } from "@/components/app/AppInput"
import { createManualSettlementDB, getMarketplaceCommissionRateDB } from "@/data/store.supabase"
import { inventoryUpgradeMessage } from "@/data/inventoryHistory"
import { formatCommissionPercent } from "@/lib/commissionRate"
import { toast } from "@/lib/toast"
import { supabase } from "@/lib/supabaseClient"

type Product = { id: string; name: string; category?: string | null; price?: number | null; sku?: string | null; barcode?: string | null; active?: boolean }
type Store = { id: string; name: string; status?: string | null; commissionRate?: number | null; commission_rate?: number | null }
type StoreProductState = { storeId: string; productId: string; enabled: boolean }

function previousMonth() {
  const date = new Date()
  date.setDate(1)
  date.setMonth(date.getMonth() - 1)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

function monthOptions() {
  const date = new Date()
  date.setDate(1)
  date.setMonth(date.getMonth() - 25)
  return Array.from({ length: 25 }, () => {
    const value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
    const option = { value, label: `${date.getFullYear()}년 ${date.getMonth() + 1}월` }
    date.setMonth(date.getMonth() + 1)
    return option
  })
}

function parseQuantity(value: string) {
  if (value.trim() === "") return 0
  const number = Number(value)
  return Number.isInteger(number) && Number.isFinite(number) && number >= 0 ? number : null
}

function parseUnitPrice(value: string) {
  if (value.trim() === "") return null
  const number = Number(value)
  return Number.isInteger(number) && Number.isFinite(number) && number >= 0 ? number : null
}

type SettlementDraft = { savedAt: number; marketplaceId: string; periodMonth: string; products: Array<{ productId: string; quantity: string; unitPrice: string }> }
const draftKey = (userId: string) => `stocknmake:manual-settlement-draft:${userId}`

function keepDropdownWheelInside(event: WheelEvent<HTMLDivElement>) {
  const list = event.currentTarget
  if (list.scrollHeight <= list.clientHeight) return
  const nextTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, list.scrollTop + event.deltaY))
  if (nextTop !== list.scrollTop) {
    event.preventDefault()
    event.stopPropagation()
    list.scrollTop = nextTop
  }
}

export function ManualSettlementDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; stores: Store[]; products: Product[]; storeProductStates: StoreProductState[]; onSaved: () => Promise<void> }) {
  const [storeId, setStoreId] = useState("")
  const [month, setMonth] = useState(previousMonth)
  const [category, setCategory] = useState("")
  const [selectedProductId, setSelectedProductId] = useState("")
  const [addQuantity, setAddQuantity] = useState("1")
  const [quantities, setQuantities] = useState<Record<string, string>>({})
  const [unitPrices, setUnitPrices] = useState<Record<string, string>>({})
  const [itemOrder, setItemOrder] = useState<string[]>([])
  const [scrollAfterAdd, setScrollAfterAdd] = useState(false)
  const productListRef = useRef<HTMLDivElement>(null)
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false)
  const [storePickerOpen, setStorePickerOpen] = useState(false)
  const [productPickerOpen, setProductPickerOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [saving, setSaving] = useState(false)
  const [commissionRate, setCommissionRate] = useState<number | null>(null)
  const [authUserId, setAuthUserId] = useState("")
  const [draftPrompt, setDraftPrompt] = useState<SettlementDraft | null>(null)
  const [draftReady, setDraftReady] = useState(false)

  useEffect(() => {
    if (props.open) {
      setDraftReady(false)
      void supabase.auth.getUser().then(({ data }) => {
        const userId = data.user?.id ?? ""
        setAuthUserId(userId)
        if (!userId) { setDraftReady(true); return }
        try {
          const raw = localStorage.getItem(draftKey(userId))
          const draft = raw ? JSON.parse(raw) as SettlementDraft : null
          const valid = draft && draft.savedAt > Date.now() - 30 * 24 * 60 * 60 * 1000 && /^\d{4}-(0[1-9]|1[0-2])$/.test(draft.periodMonth) && props.stores.some((store) => store.id === draft.marketplaceId) && draft.products.every((item) => props.products.some((product) => product.id === item.productId) && (parseQuantity(item.quantity) ?? 0) > 0 && parseUnitPrice(item.unitPrice) != null)
          if (valid) setDraftPrompt(draft)
          else if (raw) localStorage.removeItem(draftKey(userId))
        } catch { localStorage.removeItem(draftKey(userId)) }
        setDraftReady(true)
      })
      return
    }
    setStoreId(""); setMonth(previousMonth()); setCategory(""); setSelectedProductId(""); setAddQuantity("1")
    setQuantities({}); setUnitPrices({}); setItemOrder([]); setScrollAfterAdd(false); setCategoryPickerOpen(false); setStorePickerOpen(false); setProductPickerOpen(false); setConfirming(false); setCommissionRate(null); setDraftPrompt(null); setDraftReady(false); setAuthUserId("")
  }, [props.open])

  useEffect(() => {
    if (!props.open || !draftReady || !authUserId) return
    const hasDraft = Boolean(storeId || itemOrder.length || month !== previousMonth())
    const key = draftKey(authUserId)
    const timer = window.setTimeout(() => {
      if (!hasDraft) { localStorage.removeItem(key); return }
      localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), marketplaceId: storeId, periodMonth: month, products: itemOrder.map((productId) => ({ productId, quantity: quantities[productId] ?? "", unitPrice: unitPrices[productId] ?? "" })) }))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [props.open, draftReady, authUserId, storeId, month, itemOrder, quantities, unitPrices])

  const startFresh = () => { if (authUserId) localStorage.removeItem(draftKey(authUserId)); setDraftPrompt(null); setStoreId(""); setMonth(previousMonth()); setQuantities({}); setUnitPrices({}); setItemOrder([]) }
  const continueDraft = () => {
    if (!draftPrompt) return
    setStoreId(draftPrompt.marketplaceId); setMonth(draftPrompt.periodMonth); setItemOrder(draftPrompt.products.map((item) => item.productId)); setQuantities(Object.fromEntries(draftPrompt.products.map((item) => [item.productId, item.quantity]))); setUnitPrices(Object.fromEntries(draftPrompt.products.map((item) => [item.productId, item.unitPrice]))); setDraftPrompt(null)
  }

  const eligibleProducts = useMemo(() => {
    const activeProducts = props.products.filter((product) => product.active !== false)
    if (!storeId) return []
    const states = props.storeProductStates.filter((state) => state.storeId === storeId)
    const handled = new Set(states.filter((state) => state.enabled).map((state) => state.productId))
    return activeProducts.filter((product) => handled.has(product.id))
  }, [props.products, props.storeProductStates, storeId])
  const categories = useMemo(() => Array.from(new Set(eligibleProducts.map((product) => product.category?.trim() || "미분류"))).sort((a, b) => a.localeCompare(b, "ko")), [eligibleProducts])
  const selectableProducts = useMemo(() => eligibleProducts.filter((product) => !category || (product.category?.trim() || "미분류") === category).sort((a, b) => a.name.localeCompare(b.name, "ko-KR")), [category, eligibleProducts])
  useEffect(() => {
    if (selectedProductId && !eligibleProducts.some((product) => product.id === selectedProductId)) setSelectedProductId("")
    if (category && !categories.includes(category)) setCategory("")
  }, [categories, eligibleProducts, category, selectedProductId])
  const months = useMemo(monthOptions, [])
  const monthIndex = Math.max(0, months.findIndex((option) => option.value === month))
  const moveMonth = (offset: number) => {
    const nextIndex = monthIndex + offset
    if (nextIndex >= 0 && nextIndex < months.length) setMonth(months[nextIndex].value)
  }
  const selectedProduct = eligibleProducts.find((product) => product.id === selectedProductId)
  const items = useMemo(() => itemOrder.flatMap((id) => { const product = eligibleProducts.find((candidate) => candidate.id === id); if (!product) return []; const sold = parseQuantity(quantities[id] ?? "") ?? 0; const unitPrice = parseUnitPrice(unitPrices[id] ?? ""); return [{ product, quantity: sold, unitPrice, gross: sold * (unitPrice ?? 0) }] }), [eligibleProducts, itemOrder, quantities, unitPrices])
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0)
  const grossAmount = items.reduce((sum, item) => sum + item.gross, 0)
  const selectedStore = props.stores.find((store) => store.id === storeId)
  useEffect(() => {
    if (!scrollAfterAdd || !productListRef.current) return
    productListRef.current.scrollTop = productListRef.current.scrollHeight
    setScrollAfterAdd(false)
  }, [items.length, scrollAfterAdd])
  useEffect(() => {
    if (!props.open || !storeId) { setCommissionRate(null); return }
    let cancelled = false
    void getMarketplaceCommissionRateDB({ marketplaceId: storeId }).then((configuredRate) => {
      if (cancelled) return
      if (configuredRate > 0) setCommissionRate(configuredRate)
      else {
        const storeRate = selectedStore?.commissionRate ?? selectedStore?.commission_rate
        setCommissionRate(storeRate == null ? null : Number(formatCommissionPercent(storeRate)) / 100)
      }
    }).catch(() => {
      if (!cancelled) {
        const storeRate = selectedStore?.commissionRate ?? selectedStore?.commission_rate
        setCommissionRate(storeRate == null ? null : Number(formatCommissionPercent(storeRate)) / 100)
      }
    })
    return () => { cancelled = true }
  }, [props.open, selectedStore, storeId])
  const commissionAmount = commissionRate == null ? null : Math.round(grossAmount * commissionRate)
  const expectedSettlement = commissionAmount == null ? null : grossAmount - commissionAmount

  const addProduct = () => {
    const qty = parseQuantity(addQuantity)
    if (!selectedProduct) return toast.error("제품을 선택해주세요.")
    if (!qty || qty < 1) return toast.error("판매 수량은 1개 이상 입력해주세요.")
    if (quantities[selectedProduct.id] !== undefined) return toast.error("이미 추가된 제품입니다.")
    setQuantities((previous) => ({ ...previous, [selectedProduct.id]: String(qty) }))
    setUnitPrices((previous) => ({ ...previous, [selectedProduct.id]: String(Number(selectedProduct.price ?? 0)) }))
    setItemOrder((previous) => [...previous, selectedProduct.id])
    setScrollAfterAdd(true)
    setSelectedProductId(""); setAddQuantity("1"); setProductPickerOpen(false)
  }
  const next = () => {
    if (!storeId || !month) return toast.error("입점처와 정산 월을 선택해주세요.")
    if (!items.length) return toast.error("판매 제품을 하나 이상 추가해주세요.")
    if (items.some((item) => item.quantity < 1)) return toast.error("판매 수량은 1개 이상 입력해주세요.")
    if (items.some((item) => item.unitPrice == null)) return toast.error("판매 단가를 올바르게 입력해주세요.")
    setConfirming(true)
  }
  const save = async () => {
    if (saving) return
    try {
      setSaving(true)
      const result = await createManualSettlementDB({ marketplaceId: storeId, periodMonth: month, items: items.map((item) => ({ productId: item.product.id, quantity: item.quantity, unitPrice: item.unitPrice as number })) })
      if (result.shortages.length > 0) toast.message("일부 제품의 판매 수량이 재고보다 많아 재고가 0으로 조정되었습니다.")
      await props.onSaved(); if (authUserId) localStorage.removeItem(draftKey(authUserId)); toast.success("정산이 등록되었습니다."); props.onOpenChange(false)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : ""
      toast.error(message === "DUPLICATE_SETTLEMENT" ? `${month} ${selectedStore?.name ?? "입점처"} 정산이 이미 존재합니다.` : message === inventoryUpgradeMessage ? message : "정산을 등록하지 못했습니다. 잠시 후 다시 시도해주세요.")
    } finally { setSaving(false) }
  }

  return <Dialog open={props.open} onOpenChange={(open) => !saving && props.onOpenChange(open)}>
    <DialogContent className="flex h-[min(820px,calc(100dvh-1rem))] w-[calc(100%-1rem)] max-w-4xl flex-col gap-3 overflow-hidden sm:w-[calc(100%-2rem)] sm:max-w-[820px]">
      <DialogHeader className="shrink-0"><DialogTitle>{confirming ? "정산 내용 확인" : "직접 정산 등록"}</DialogTitle></DialogHeader>
      {draftPrompt ? <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center"><p className="text-sm">작성 중인 정산이 있습니다.<br />이어서 작성하시겠어요?</p><div className="flex gap-2"><AppButton variant="outline" onClick={startFresh}>처음부터 작성</AppButton><AppButton onClick={continueDraft}>이어서 작성</AppButton></div></div> : confirming ? <div className="min-h-0 flex-1 space-y-4 overflow-y-auto text-sm"><div className="rounded-lg border p-4"><div>{month} · {selectedStore?.name}</div><div className="mt-2 font-semibold">판매 제품 {items.length}종 · 총 판매수량 {totalQuantity}개</div><div className="mt-3 grid gap-1 sm:max-w-sm"><div className="flex justify-between gap-4"><span>총매출</span><span className="font-semibold tabular-nums">{grossAmount.toLocaleString()}원</span></div>{commissionRate == null ? <div className="text-muted-foreground">{storeId ? "수수료율 미설정" : "입점처 선택 후 수수료를 계산합니다."}</div> : <><div className="flex justify-between gap-4 text-muted-foreground"><span>판매 수수료 {formatCommissionPercent(commissionRate * 100)}%</span><span className="tabular-nums">{commissionAmount?.toLocaleString()}원</span></div><div className="flex justify-between gap-4 border-t border-border/60 pt-1 font-semibold text-primary"><span>정산 예정액</span><span className="tabular-nums">{expectedSettlement?.toLocaleString()}원</span></div></>}</div></div><div className="space-y-2">{items.map((item) => <div key={item.product.id} className="flex justify-between gap-3"><span className="min-w-0 truncate">{item.product.name} · {item.unitPrice?.toLocaleString() ?? "-"}원 × {item.quantity}개</span><span className="shrink-0 tabular-nums">{item.gross.toLocaleString()}원</span></div>)}</div></div> : <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <div className="shrink-0 grid items-start gap-3 sm:grid-cols-2">
          <div className="space-y-1 text-sm"><span>입점처</span><Popover open={storePickerOpen} onOpenChange={setStorePickerOpen}><PopoverTrigger asChild><AppButton type="button" variant="outline" className="h-8 w-full min-w-0 justify-between px-3 text-left font-normal"><span className="truncate">{selectedStore?.name ?? "입점처 선택"}</span><ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" /></AppButton></PopoverTrigger><PopoverContent className="w-[min(420px,calc(100vw-3rem))] p-0" align="start"><Command><CommandInput placeholder="입점처 검색..." /><CommandList className="max-h-60"><CommandEmpty>입점처가 없습니다.</CommandEmpty><CommandGroup>{props.stores.filter((store) => store.status !== "inactive").map((store) => <CommandItem key={store.id} value={store.name} onSelect={() => { setStoreId(store.id); setStorePickerOpen(false) }}><Check className={`mr-2 h-4 w-4 ${store.id === storeId ? "opacity-100" : "opacity-0"}`} /><span className="min-w-0 truncate">{store.name}</span></CommandItem>)}</CommandGroup></CommandList></Command></PopoverContent></Popover></div>
          <div className="space-y-1 text-sm"><span>정산 대상 월</span><div className="flex h-8 w-full items-center overflow-hidden rounded-md border border-input bg-background"><AppButton type="button" variant="ghost" size="icon" className="h-full w-9 shrink-0 rounded-none border-0" aria-label="이전 달" onClick={() => moveMonth(-1)} disabled={monthIndex <= 0}>‹</AppButton><div className="min-w-0 flex-1 truncate border-x border-input/70 bg-primary/10 px-3 text-center text-sm font-medium leading-8 text-primary">{months[monthIndex]?.label}</div><AppButton type="button" variant="ghost" size="icon" className="h-full w-9 shrink-0 rounded-none border-0" aria-label="다음 달" onClick={() => moveMonth(1)} disabled={monthIndex >= months.length - 1}>›</AppButton></div></div>
        </div>
        <div className="shrink-0 space-y-3 rounded-xl border p-3 sm:p-4"><div className="text-sm font-medium">판매 제품 추가</div><div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] lg:items-end">
          <label className="min-w-0 space-y-1 text-sm">카테고리<Popover open={categoryPickerOpen} onOpenChange={setCategoryPickerOpen}><PopoverTrigger asChild><AppButton type="button" variant="outline" className="h-8 w-full min-w-0 justify-between px-3 text-left font-normal"><span className="truncate">{category || "전체 카테고리"}</span><ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" /></AppButton></PopoverTrigger><PopoverContent className="w-[min(320px,calc(100vw-3rem))] p-0" align="start"><Command><CommandInput placeholder="카테고리 검색..." /><CommandList onWheelCapture={keepDropdownWheelInside} className="max-h-60 overscroll-contain touch-pan-y"><CommandEmpty>카테고리가 없습니다.</CommandEmpty><CommandGroup><CommandItem value="전체 카테고리" onSelect={() => { setCategory(""); setSelectedProductId(""); setCategoryPickerOpen(false) }}><Check className={`mr-2 h-4 w-4 ${!category ? "opacity-100" : "opacity-0"}`} />전체 카테고리</CommandItem>{categories.map((value) => <CommandItem key={value} value={value} onSelect={() => { setCategory(value); setSelectedProductId(""); setCategoryPickerOpen(false) }}><Check className={`mr-2 h-4 w-4 ${category === value ? "opacity-100" : "opacity-0"}`} /><span className="truncate">{value}</span></CommandItem>)}</CommandGroup></CommandList></Command></PopoverContent></Popover></label>
          <label className="min-w-0 space-y-1 text-sm">제품<Popover open={productPickerOpen} onOpenChange={setProductPickerOpen}><PopoverTrigger asChild><AppButton type="button" variant="outline" className="h-8 w-full min-w-0 justify-between px-3 text-left font-normal" disabled={!storeId}><span className="min-w-0 truncate">{selectedProduct?.name ?? (storeId ? "제품명 검색 또는 선택" : "입점처 먼저 선택")}</span><ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" /></AppButton></PopoverTrigger><PopoverContent className="w-[min(420px,calc(100vw-3rem))] p-0" align="start"><Command><CommandInput placeholder="제품명, SKU, 바코드 검색..." /><CommandList onWheelCapture={keepDropdownWheelInside} className="max-h-60 overscroll-contain touch-pan-y"><CommandEmpty>제품이 없습니다.</CommandEmpty><CommandGroup>{selectableProducts.map((product) => { const added = quantities[product.id] !== undefined; return <CommandItem key={product.id} value={`${product.name} ${product.sku ?? ""} ${product.barcode ?? ""}`} disabled={added} onSelect={() => { if (!added) { setSelectedProductId(product.id); setProductPickerOpen(false) } }}><Check className={`mr-2 h-4 w-4 ${selectedProductId === product.id ? "opacity-100" : "opacity-0"}`} /><span className="min-w-0 flex-1 truncate">{product.name}</span>{added ? <span className="text-xs text-muted-foreground">이미 추가됨</span> : null}</CommandItem> })}</CommandGroup></CommandList></Command></PopoverContent></Popover></label>
          <label className="min-w-0 space-y-1 text-sm">판매 수량<AppInput className="h-8" type="number" min="1" step="1" inputMode="numeric" value={addQuantity} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setAddQuantity(event.target.value)} /></label><AppButton type="button" className="h-8 w-full self-end whitespace-nowrap" onClick={addProduct} disabled={!selectedProduct}>제품 추가</AppButton>
        </div></div>
        <div className={items.length > 3 ? "flex min-h-0 flex-1 flex-col space-y-2" : "shrink-0 space-y-2"}><div className="shrink-0 text-sm font-medium">판매 제품 {items.length}종</div><div ref={productListRef} className={items.length > 3 ? "min-h-0 flex-1 max-h-[min(340px,32vh)] overflow-y-auto overflow-x-hidden pr-1" : "shrink-0"}>{items.length === 0 ? <div className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">아직 추가된 판매 제품이 없습니다.<br />위에서 제품과 수량을 선택해 추가해주세요.</div> : items.map((item) => <div key={item.product.id} className="mb-2 grid gap-2 rounded-lg border p-3 last:mb-0 sm:grid-cols-[1fr_110px_110px_120px_auto] sm:items-center"><div className="min-w-0"><div className="text-xs text-muted-foreground">{item.product.category?.trim() || "미분류"}</div><div className="truncate font-medium">{item.product.name}</div></div><AppInput aria-label={`${item.product.name} 판매 단가`} type="number" min="0" step="1" inputMode="numeric" value={unitPrices[item.product.id] ?? ""} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setUnitPrices((previous) => ({ ...previous, [item.product.id]: event.target.value }))} /><AppInput aria-label={`${item.product.name} 판매 수량`} type="number" min="1" step="1" inputMode="numeric" value={quantities[item.product.id] ?? ""} onFocus={(event) => event.currentTarget.select()} onBlur={(event) => { if (!event.target.value.trim()) setQuantities((previous) => ({ ...previous, [item.product.id]: "1" })) }} onChange={(event) => setQuantities((previous) => ({ ...previous, [item.product.id]: event.target.value }))} /><div className="text-right text-sm tabular-nums">{item.gross.toLocaleString()}원</div><AppButton type="button" variant="ghost" size="icon" aria-label={`${item.product.name} 삭제`} onClick={() => { setQuantities((previous) => { const next = { ...previous }; delete next[item.product.id]; return next }); setUnitPrices((previous) => { const next = { ...previous }; delete next[item.product.id]; return next }); setItemOrder((previous) => previous.filter((id) => id !== item.product.id)) }}><Trash2 className="h-4 w-4" /></AppButton></div>)}</div></div>
        <div className="shrink-0 flex flex-col gap-2 rounded-lg bg-muted p-3 text-sm sm:flex-row sm:items-center sm:justify-between"><span>판매 제품 {items.length}종 · 총 판매수량 {totalQuantity}개</span><div className="grid gap-1 sm:min-w-[230px]"><div className="flex justify-between gap-4"><span>총매출</span><span className="font-semibold tabular-nums">{grossAmount.toLocaleString()}원</span></div>{commissionRate == null ? <div className="text-muted-foreground">{storeId ? "수수료율 미설정" : "입점처 선택 후 수수료를 계산합니다."}</div> : <><div className="flex justify-between gap-4 text-muted-foreground"><span>판매 수수료 {formatCommissionPercent(commissionRate * 100)}%</span><span className="tabular-nums">{commissionAmount?.toLocaleString()}원</span></div><div className="flex justify-between gap-4 border-t border-border/60 pt-1 font-semibold text-primary"><span>정산 예정액</span><span className="tabular-nums">{expectedSettlement?.toLocaleString()}원</span></div></>}</div></div>
      </div>}
      <DialogFooter className="shrink-0">{draftPrompt ? null : confirming ? <><AppButton variant="outline" onClick={() => setConfirming(false)} disabled={saving}>이전</AppButton><AppButton onClick={save} disabled={saving}>{saving ? "정산 등록 중..." : "정산 등록"}</AppButton></> : <AppButton onClick={next} disabled={!items.length}>내용 확인</AppButton>}</DialogFooter>
    </DialogContent>
  </Dialog>
}
