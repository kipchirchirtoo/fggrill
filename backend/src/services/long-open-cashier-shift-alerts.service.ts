import { supabase } from '../config/supabase';
import { logger } from '../utils/logger';
import notificationService from './notification.service';

/**
 * Cashier shifts are meant to be closed daily. When one is left open (a receptionist who
 * does not close at the end of the day, a forgotten shift), the next cashier opens another
 * shift and the first one's sales, logbook and reconciliation drift apart — e.g. Gloria's
 * shift ran Dec 9 -> Dec 11 while Mercy took all of Dec 10's sales in her own shift.
 *
 * This job does NOT force-close anything (closing needs the cashier's declared cash,
 * M-Pesa and card counts). It warns the cashier and the branch accountant, once a day per
 * shift, until the shift is closed.
 */

export const LONG_OPEN_SHIFT_HOURS = 24;
const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;

export interface LongOpenShiftAlertResult {
  checked: number;
  alerted: number;
  skippedRecentlyAlerted: number;
}

async function alertedRecently(shiftId: string): Promise<boolean> {
  const since = new Date(Date.now() - REMIND_EVERY_MS + 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from('notifications')
    .select('id')
    .eq('category', 'long_open_shift')
    .filter('metadata->>shift_id', 'eq', shiftId)
    .gte('created_at', since)
    .limit(1);
  // If the lookup itself fails, prefer a possible duplicate warning over silence.
  if (error) return false;
  return !!(data && data.length > 0);
}

export async function runLongOpenCashierShiftCheck(): Promise<LongOpenShiftAlertResult> {
  const result: LongOpenShiftAlertResult = { checked: 0, alerted: 0, skippedRecentlyAlerted: 0 };
  const cutoff = new Date(Date.now() - LONG_OPEN_SHIFT_HOURS * 60 * 60 * 1000).toISOString();

  const { data: shifts, error } = await supabase
    .from('cashier_shift_logs')
    .select('id, shift_number, branch_id, cashier_id, cashier_name, shift_start')
    .eq('status', 'open')
    .lt('shift_start', cutoff)
    .order('shift_start', { ascending: true })
    .limit(200);
  if (error) {
    logger.warn('[long-open-shifts] lookup failed:', error as any);
    return result;
  }

  for (const shift of (shifts || []) as Array<Record<string, any>>) {
    result.checked += 1;
    const shiftId = String(shift.id);
    if (await alertedRecently(shiftId)) {
      result.skippedRecentlyAlerted += 1;
      continue;
    }

    const hours = Math.floor((Date.now() - Date.parse(shift.shift_start)) / 3600000);
    const days = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} hours`;
    const who = shift.cashier_name || 'The cashier';
    const metadata = {
      shift_id: shiftId,
      shift_number: shift.shift_number,
      branch_id: shift.branch_id,
      cashier_id: shift.cashier_id,
      open_hours: hours,
    };

    try {
      if (shift.cashier_id) {
        await notificationService.notifyUser(
          shift.cashier_id,
          'Close your cashier shift',
          `Your shift ${shift.shift_number} has been open for ${days}. Close it at the end of each day so your sales and cash are reconciled for the right day.`,
          { type: 'warning', category: 'long_open_shift', priority: 'high', actionUrl: '/cashier/shifts', metadata }
        );
      }
      await notificationService.notifyRole(
        'branch_accountant',
        'Cashier shift left open',
        `${who}'s shift ${shift.shift_number} has been open for ${days}. Sales since the day it opened are mixing with other cashiers' shifts — ask the cashier to close it.`,
        {
          type: 'warning',
          category: 'long_open_shift',
          priority: 'high',
          actionUrl: '/dashboard/branch-accounting/shift-review',
          branchId: shift.branch_id,
          metadata,
        }
      );
      result.alerted += 1;
    } catch (err) {
      logger.warn(`[long-open-shifts] could not alert for shift ${shift.shift_number}:`, err as any);
    }
  }

  if (result.alerted > 0) {
    logger.info(`[long-open-shifts] alerted on ${result.alerted} of ${result.checked} shift(s) open over ${LONG_OPEN_SHIFT_HOURS}h`);
  }
  return result;
}
