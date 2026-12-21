import { supabase } from "@/lib/supabaseClient"

export const movementLabels = {
  manual: "수동 수정",
  incoming: "추가 입고",
  overwrite: "재고 덮어쓰기",
  sale: "정산 차감",
  restore: "정산 복원",
  settlement_edit: "정산 수정",
  initial: "최초 등록",
  other: "기타 재고 변경",
}

export type MovementType = keyof typeof movementLabels
export type InventoryStockLocation = "headquarters" | "store"
export type InventoryMovement = {
  id: number
  created_at: string
  stock_location: InventoryStockLocation
  store_name: string | null
  product_name: string
  movement_type: MovementType
  previous_qty: number
  quantity_delta: number
  resulting_qty: number
  period_month: string | null
  sold_qty: number | null
}

const PAGE_SIZE = 30

export async function listInventoryHistory(filter: {
  from: string
  until: string
  location?: InventoryStockLocation
  store?: string
  product?: string
  kind?: MovementType
  cursor?: Pick<InventoryMovement, "id" | "created_at">
}, signal?: AbortSignal) {
  const query = supabase.rpc("inventory_history_page", {
    p_from: filter.from,
    p_until: filter.until,
    p_location: filter.location ?? null,
    p_store: filter.store ?? null,
    p_product: filter.product ?? null,
    p_kind: filter.kind ?? null,
    p_before_at: filter.cursor?.created_at ?? null,
    p_before_id: filter.cursor?.id ?? null,
  })
  const { data, error } = await (signal ? query.abortSignal(signal) : query)
  if (error) throw error
  const rows = (data ?? []) as InventoryMovement[]
  return { rows: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE }
}

export async function listInventoryHistoryStores(signal: AbortSignal) {
  const { data, error } = await supabase.rpc("inventory_history_stores").abortSignal(signal)
  if (error) throw error
  return (data ?? []) as { store_id: string; store_name: string }[]
}

type OperationKind = "manual" | "incoming" | "overwrite" | "manual_settlement" |
  "settlement_upload" | "apply_settlement" | "delete_settlement"

const pendingRequests = new Map<string, Promise<unknown>>()
const requestIds = new Map<string, string>()
export const inventoryUpgradeMessage = "저장 기능을 전환 중이거나 앱 버전이 오래됐어요. 페이지를 새로고침한 뒤 다시 시도해 주세요."
export const inventoryVersionConflictMessage = "다른 작업에서 재고가 변경됐어요. 현재 수량을 확인한 뒤 다시 입력해 주세요."

function readRequestId(key: string) {
  try {
    return sessionStorage.getItem(key) ?? requestIds.get(key)
  } catch {
    return requestIds.get(key)
  }
}

function saveRequestId(key: string, id: string) {
  requestIds.set(key, id)
  try {
    sessionStorage.setItem(key, id)
  } catch {
    // The current tab can still retry when storage is disabled.
  }
}

function clearRequestId(key: string) {
  requestIds.delete(key)
  try {
    sessionStorage.removeItem(key)
  } catch {
    // The request already succeeded or was rejected by the database.
  }
}

export async function inventoryOperation<T>(kind: OperationKind, payload: unknown): Promise<T> {
  const fingerprint = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([kind, payload])))
  const key = "stocknmake-inventory:" + Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, "0")).join("")
  const pending = pendingRequests.get(key)
  if (pending) return pending as Promise<T>
  const requestId = readRequestId(key) ?? crypto.randomUUID()
  saveRequestId(key, requestId)
  const operation = (async () => {
    const { data, error, status } = await supabase.rpc("inventory_operation", {
      p_kind: kind, p_request_id: requestId, p_payload: payload,
    })
    if (error) {
      if (status >= 400 && status < 500) clearRequestId(key)
      if (error.code === "PGRST202" || error.message === "INVENTORY_UPGRADE_REQUIRED") {
        throw new Error(inventoryUpgradeMessage)
      }
      if (error.message === "INVENTORY_VERSION_CONFLICT") {
        throw new Error(inventoryVersionConflictMessage)
      }
      throw new Error(error.message)
    }
    clearRequestId(key)
    return data as T
  })()
  pendingRequests.set(key, operation)
  try {
    return await operation
  } finally {
    pendingRequests.delete(key)
  }
}

export type StockWrite = {
  storeId: string
  productId: string
  quantity: number
  expectedExists?: boolean
  expectedVersion?: string | null
}
export type SavedStock = Pick<StockWrite, "storeId" | "productId" | "quantity"> & { writeVersion: string | null }

export type SettlementSave = {
  marketplaceId: string
  periodMonth: string
  settlementType?: "detailed" | "summary"
  commissionRate?: number
  grossAmount?: number
  sourceFilename?: string | null
  applyToInventory?: boolean
  lines?: { productId: string; quantity: number; unitPrice: number }[]
}

export type SettlementReceipt = {
  settlement_id: string
  shortages: { product_id: string; before_qty: number; sold_qty: number; shortage_qty: number }[]
}

export type RestoreStatus = "not_applied" | "unverified" | "basis_changed" | "eligible"

export async function getInventoryRestoreStatus(settlementId: string) {
  const { data, error } = await supabase.rpc("inventory_restore_status", { p_settlement_id: settlementId })
  if (error) throw new Error(error.code === "PGRST202" ? inventoryUpgradeMessage : error.message)
  return (data ?? "unverified") as RestoreStatus
}
