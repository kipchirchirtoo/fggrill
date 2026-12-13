import { supabase } from '../config/supabase';
import { logger } from '../utils/logger';
import { getShiftConfig } from './shiftConfigService';
import { autoCloseOpenKitchenShiftsForBranch } from './kitchen-shift-auto-close.service';

/**
 * Automatic kitchen Shift A / Shift B for branches whose mode is TWO_SHIFT.
 *
 *  - Shift A opens by itself once BOTH are true: the restaurant/reception cashier shift is
 *    open AND the kitchen opening stocktake is submitted.
 *  - At the branch's cutover time (default 15:30 East Africa Time) Shift A is closed with
 *    the system's expected stock (no physical count) and Shift B opens, seeded from it.
 *  - If the cashier shift opens after the cutover (or the stocktake is only submitted
 *    then), the kitchen opens straight into Shift B.
 *  - Shift B ends when the anchor cashier shift closes (handled in the cashier close path).
 *
 * Single-shift branches are untouched. Only the KITCHEN department is automated.
 */

/** Cashier roles whose shift anchors the kitchen shifts. */
export const ANCHOR_CASHIER_ROLES = ['restaurant_cashier', 'receptionist', 'kyogong_reception_cashier'];

export type AutoShiftAction = 'none' | 'open_a' | 'open_b_direct' | 'rollover' | 'open_b_from_a';
type ShiftPresence = 'none' | 'open' | 'closed';

const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3, no daylight saving

export function nairobiDateOf(ms: number): string {
  return new Date(ms + NAIROBI_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant (UTC ms) of HH:MM Nairobi time on a Nairobi business date. */
export function cutoverInstantMs(businessDate: string, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const [y, mo, d] = businessDate.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, h - 3, m);
}

/** Pure decision rule — everything the tick does is chosen here. */
export function decideAutoShiftAction(input: {
  nowMs: number;
  cutoverMs: number;
  anchorOpen: boolean;
  a: ShiftPresence;
  b: ShiftPresence;
  aOpenedAtMs?: number | null;
  stocktakeReady: boolean;
  /**
   * True only when the anchor cashier shift started today (Nairobi). A cashier shift left
   * open from an earlier day must never spawn a brand-new kitchen shift; it can still
   * finish a Shift A -> B handover that was already under way.
   */
  anchorStartedToday?: boolean;
}): AutoShiftAction {
  if (!input.anchorOpen) return 'none';
  if (input.b !== 'none') return 'none';
  const beforeCutover = input.nowMs < input.cutoverMs;

  if (input.a === 'none') {
    if (!input.stocktakeReady) return 'none';
    if (input.anchorStartedToday === false) return 'none';
    return beforeCutover ? 'open_a' : 'open_b_direct';
  }
  // A shift A opened by hand after the cutover is a whole-day session; don't split it.
  if (input.aOpenedAtMs != null && input.aOpenedAtMs >= input.cutoverMs) return 'none';
  if (beforeCutover) return 'none';
  return input.a === 'open' ? 'rollover' : 'open_b_from_a';
}

const branchLocks = new Set<number>();

export interface AutoShiftTickResult {
  branchId: number;
  skipped?: string;
  action?: AutoShiftAction;
  detail?: Record<string, any>;
}

async function findAnchorCashierShift(branchId: number): Promise<any | null> {
  const { data: openShifts, error } = await supabase
    .from('cashier_shift_logs')
    .select('id, cashier_id, shift_start, shift_number')
    .eq('branch_id', branchId)
    .eq('status', 'open')
    .order('shift_start', { ascending: true })
    .limit(25);
  if (error || !openShifts || openShifts.length === 0) return null;

  const cashierIds = Array.from(new Set(openShifts.map((s: any) => s.cashier_id).filter(Boolean)));
  if (cashierIds.length === 0) return null;
  const { data: users } = await supabase.from('users').select('id, role').in('id', cashierIds);
  const roleById = new Map((users || []).map((u: any) => [String(u.id), String(u.role || '').toLowerCase()]));

  const anchors = openShifts.filter((s: any) => ANCHOR_CASHIER_ROLES.includes(roleById.get(String(s.cashier_id)) || ''));
  if (anchors.length === 0) return null;

  // Cashier shifts are sometimes left open for days. Prefer the earliest anchor shift that
  // started today; otherwise the most recent one (so a stale shift never hides today's).
  const today = nairobiDateOf(Date.now());
  const startedToday = anchors.find((s: any) => nairobiDateOf(Date.parse(s.shift_start)) === today);
  return startedToday || anchors[anchors.length - 1];
}

function presenceOf(row: any | undefined): ShiftPresence {
  if (!row) return 'none';
  return String(row.status || '').toLowerCase() === 'open' ? 'open' : 'closed';
}

/** One branch: look at the clock and the shifts, and do whatever is due. Idempotent. */
export async function runKitchenAutoShiftTickForBranch(
  branchId: number,
  opts: { dryRun?: boolean; nowMs?: number } = {}
): Promise<AutoShiftTickResult> {
  const result: AutoShiftTickResult = { branchId };
  if (!branchId) return { ...result, skipped: 'no_branch' };
  if (branchLocks.has(branchId)) return { ...result, skipped: 'busy' };
  branchLocks.add(branchId);
  try {
    const nowMs = opts.nowMs ?? Date.now();
    const config = await getShiftConfig(branchId, nairobiDateOf(nowMs));
    if (config.mode !== 'TWO_SHIFT') return { ...result, skipped: 'single_shift_mode' };

    const anchor = await findAnchorCashierShift(branchId);
    if (!anchor) return { ...result, skipped: 'no_open_restaurant_or_reception_cashier_shift' };

    const anchorStartMs = Date.parse(anchor.shift_start);
    const businessDate = nairobiDateOf(anchorStartMs);
    const cutoverMs = cutoverInstantMs(businessDate, config.cutoverTime);

    const { data: kitchenShifts, error: shiftsError } = await supabase
      .from('kitchen_shifts')
      .select('id, status, sub_shift_type, opened_at, store_keeper_id, opened_by, shift_date, department')
      .eq('branch_id', branchId)
      .eq('cashier_shift_id', anchor.id)
      .eq('department', 'KITCHEN');
    if (shiftsError) throw shiftsError;
    const shifts = kitchenShifts || [];

    // A kitchen session opened by hand as a single session on this cashier shift is left alone.
    if (shifts.some((s: any) => !s.sub_shift_type)) return { ...result, skipped: 'manual_single_session_in_progress' };

    const shiftA = shifts.find((s: any) => s.sub_shift_type === 'A');
    const shiftB = shifts.find((s: any) => s.sub_shift_type === 'B');

    // Only look up the (heavier) stocktake readiness when it could change the decision.
    let stocktakeReady = false;
    let openingItems: any[] = [];
    if (!shiftA && !shiftB) {
      const { getSubmittedKitchenOpeningStocktake } = await import('../controllers/kitchen-shift.controller');
      const readiness = await getSubmittedKitchenOpeningStocktake(branchId, businessDate, 'A');
      stocktakeReady = !!readiness.ready;
      openingItems = readiness.openingItems || [];
    }

    const action = decideAutoShiftAction({
      nowMs,
      cutoverMs,
      anchorOpen: true,
      a: presenceOf(shiftA),
      b: presenceOf(shiftB),
      aOpenedAtMs: shiftA?.opened_at ? Date.parse(shiftA.opened_at) : null,
      stocktakeReady,
      anchorStartedToday: businessDate === nairobiDateOf(nowMs),
    });
    result.action = action;
    result.detail = {
      anchor_shift: anchor.shift_number,
      business_date: businessDate,
      cutover_time: config.cutoverTime,
      cutover_at: new Date(cutoverMs).toISOString(),
      shift_a: presenceOf(shiftA),
      shift_b: presenceOf(shiftB),
      stocktake_ready: stocktakeReady,
    };
    if (action === 'none') return result;

    // Never start a second concurrent kitchen shift: sales are credited to whichever
    // kitchen shift is open, so two open at once would split and corrupt the controls.
    if (action === 'open_a' || action === 'open_b_direct') {
      const { data: otherOpen } = await supabase
        .from('kitchen_shifts')
        .select('shift_number')
        .eq('branch_id', branchId)
        .eq('department', 'KITCHEN')
        .eq('status', 'open')
        .limit(1);
      if (otherOpen && otherOpen.length > 0) {
        result.detail.would_have_done = action;
        result.action = 'none';
        result.skipped = `another_kitchen_shift_already_open (${otherOpen[0].shift_number})`;
        return result;
      }
    }

    if (opts.dryRun) return result;

    const {
      createKitchenShiftFromOpeningSeed,
    } = await import('../controllers/kitchen-shift.controller');

    const openedBy = String(anchor.cashier_id);

    if (action === 'open_a' || action === 'open_b_direct') {
      const sub = action === 'open_a' ? 'A' : 'B';
      const shift = await createKitchenShiftFromOpeningSeed({
        branchId,
        businessDate,
        shiftType: sub === 'A' ? 'morning' : 'afternoon',
        subShiftType: sub,
        department: 'KITCHEN',
        cashierShiftId: String(anchor.id),
        openedBy,
        assignedChefIds: [],
        assignedDispenseIds: [],
        openingItems,
        handoverRecordId: null,
      });
      logger.info(`[kitchen-auto-shift] Opened Shift ${sub} ${shift.shift_number} for branch ${branchId} (cashier shift ${anchor.shift_number})`);
      result.detail.opened_shift = shift.shift_number;
      return result;
    }

    // rollover / open_b_from_a — Shift A is closed (or being closed) with expected stock.
    if (!shiftA) {
      // rollover / open_b_from_a are only chosen when Shift A exists; guard for the type checker.
      result.skipped = 'shift_a_missing';
      return result;
    }
    const outgoing = shiftA;
    if (action === 'rollover') {
      const closed = await autoCloseOpenKitchenShiftsForBranch({
        branchId,
        cashierShiftId: String(anchor.id),
        userId: shiftA.store_keeper_id || shiftA.opened_by || openedBy,
        closingNotes: `Auto-closed at ${config.cutoverTime} EAT cutover to Shift B (system expected stock, no physical count)`,
        onlyShiftIds: [String(shiftA.id)],
      });
      if (!closed.length) {
        result.skipped = 'shift_a_close_failed';
        return result;
      }
    }

    const { data: aItems, error: itemsError } = await supabase
      .from('kitchen_shift_items')
      .select('*')
      .eq('shift_id', outgoing.id);
    if (itemsError) throw itemsError;

    const closingCounts = (aItems || []).map((it: any) => {
      const sysClose =
        Number(it.opening_stock || 0) + Number(it.additions || 0) - Number(it.sold_quantity || 0) - Number(it.spoilage_quantity || 0);
      const physical = it.physical_count != null ? Number(it.physical_count) : sysClose;
      return {
        item_sku: it.item_sku,
        item_name: it.item_name,
        unit_of_measure: it.unit_of_measure,
        cost_price: Number(it.cost_price || 0),
        physical_count: physical,
      };
    });

    // Handover ledger row (system generated) so Shift B's opening is traceable to A's closing.
    let handoverId: string | null = null;
    const { data: existingHandover } = await supabase
      .from('kitchen_shift_handovers')
      .select('id')
      .eq('outgoing_shift_id', outgoing.id)
      .maybeSingle();
    if (existingHandover) {
      handoverId = existingHandover.id;
    } else {
      const { data: created, error: handoverError } = await supabase
        .from('kitchen_shift_handovers')
        .insert({
          outgoing_shift_id: outgoing.id,
          branch_id: branchId,
          cashier_shift_id: String(anchor.id),
          department: 'KITCHEN',
          outgoing_witness_ids: [],
          incoming_witness_ids: [],
          closing_counts: closingCounts,
          notes: `System-generated handover at ${config.cutoverTime} EAT — expected stock, not a witnessed physical count`,
          confirmed_by: outgoing.store_keeper_id || outgoing.opened_by || openedBy,
        })
        .select('id')
        .single();
      if (handoverError) logger.warn('[kitchen-auto-shift] handover row failed', handoverError as any);
      handoverId = created?.id || null;
    }

    const shiftBRow = await createKitchenShiftFromOpeningSeed({
      branchId,
      businessDate,
      shiftType: 'afternoon',
      subShiftType: 'B',
      department: 'KITCHEN',
      cashierShiftId: String(anchor.id),
      openedBy: outgoing.store_keeper_id || outgoing.opened_by || openedBy,
      assignedChefIds: [],
      assignedDispenseIds: [],
      openingItems: closingCounts.map((c: any) => ({
        sku: c.item_sku,
        name: c.item_name,
        unit: c.unit_of_measure,
        cost_price: c.cost_price,
        quantity: c.physical_count,
      })),
      handoverRecordId: handoverId,
    });
    logger.info(`[kitchen-auto-shift] Rolled Shift A over to Shift B ${shiftBRow.shift_number} for branch ${branchId}`);
    result.detail.opened_shift = shiftBRow.shift_number;
    return result;
  } catch (error: any) {
    // 409 = another tick/instance already opened it; that is the desired outcome.
    if (error?.statusCode === 409 || /KITCHEN_SHIFT_ALREADY_OPEN/.test(String(error?.message || ''))) {
      return { ...result, skipped: 'already_open' };
    }
    logger.error(`[kitchen-auto-shift] tick failed for branch ${branchId}:`, error);
    return { ...result, skipped: `error: ${error?.message || error}` };
  } finally {
    branchLocks.delete(branchId);
  }
}

/** Every branch currently on TWO_SHIFT. Cheap: one small config query + per-branch checks. */
export async function runKitchenAutoShiftTickAll(opts: { dryRun?: boolean; nowMs?: number } = {}): Promise<AutoShiftTickResult[]> {
  const { data: rows, error } = await supabase
    .from('branch_shift_config')
    .select('branch_id, shift_mode, effective_from_business_date, changed_at')
    .order('effective_from_business_date', { ascending: false });
  if (error || !rows) return [];

  const today = nairobiDateOf(opts.nowMs ?? Date.now());
  const latest = new Map<number, any>();
  for (const row of rows as any[]) {
    if (String(row.effective_from_business_date).slice(0, 10) > today) continue;
    if (!latest.has(Number(row.branch_id))) latest.set(Number(row.branch_id), row);
  }
  const branches = [...latest.values()].filter((r) => r.shift_mode === 'TWO_SHIFT').map((r) => Number(r.branch_id));

  const results: AutoShiftTickResult[] = [];
  for (const branchId of branches) {
    results.push(await runKitchenAutoShiftTickForBranch(branchId, opts));
  }
  return results;
}

/** Fire-and-forget nudge used when a cashier shift opens or the kitchen stocktake is submitted. */
export function nudgeKitchenAutoShift(branchId: number | string | null | undefined): void {
  const id = Number(branchId);
  if (!id) return;
  void runKitchenAutoShiftTickForBranch(id).catch((err) =>
    logger.warn('[kitchen-auto-shift] nudge failed', err as any)
  );
}
