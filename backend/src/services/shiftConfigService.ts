import { supabase } from '../config/supabase';

export type KitchenShiftMode = 'SINGLE_SHIFT' | 'TWO_SHIFT';

/** Standard Shift A -> Shift B handover time (Africa/Nairobi) when a branch has no override. */
export const DEFAULT_CUTOVER_TIME = '15:30';

export function todayInBranchTimezone(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
}

export function isValidCutoverTime(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim());
}

/** Postgres TIME comes back as "15:30:00"; the app works in "HH:MM". */
function normalizeCutoverTime(value: unknown): string {
  const text = String(value || '').trim();
  const match = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(text);
  if (!match) return DEFAULT_CUTOVER_TIME;
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

export interface KitchenShiftConfig {
  mode: KitchenShiftMode;
  cutoverTime: string;
  effectiveFrom: string | null;
}

/**
 * The branch's kitchen shift configuration in force on a business date: the latest
 * branch_shift_config row whose effective date is on or before that date. Branches
 * with no row run a single shift, as before.
 */
export async function getShiftConfig(branchId: number, businessDate?: string): Promise<KitchenShiftConfig> {
  const date = businessDate ? String(businessDate).slice(0, 10) : todayInBranchTimezone();
  const fallback: KitchenShiftConfig = { mode: 'SINGLE_SHIFT', cutoverTime: DEFAULT_CUTOVER_TIME, effectiveFrom: null };
  if (!branchId) return fallback;

  const read = async (columns: string) =>
    supabase
      .from('branch_shift_config')
      .select(columns)
      .eq('branch_id', branchId)
      .lte('effective_from_business_date', date)
      .order('effective_from_business_date', { ascending: false })
      .order('changed_at', { ascending: false })
      .limit(1)
      .maybeSingle();

  let { data, error } = await read('shift_mode, cutover_time, effective_from_business_date');
  if (error && /cutover_time/i.test(error.message || '')) {
    // Migration 20261205_kitchen_shift_cutover_time not applied yet — default time.
    ({ data, error } = await read('shift_mode, effective_from_business_date'));
  }
  if (error || !data) return fallback;

  const row: any = data;
  return {
    mode: row.shift_mode === 'TWO_SHIFT' ? 'TWO_SHIFT' : 'SINGLE_SHIFT',
    cutoverTime: normalizeCutoverTime(row.cutover_time),
    effectiveFrom: row.effective_from_business_date ? String(row.effective_from_business_date).slice(0, 10) : null,
  };
}

export async function getActiveShiftMode(branchId: number, businessDate?: string): Promise<KitchenShiftMode> {
  return (await getShiftConfig(branchId, businessDate)).mode;
}

