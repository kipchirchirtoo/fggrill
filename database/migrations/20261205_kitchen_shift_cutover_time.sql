-- Automatic kitchen Shift A / Shift B: per-branch cutover time.
-- Shift A runs from the restaurant/reception cashier shift opening until the cutover
-- time (East Africa Time); Shift B runs from the cutover until that cashier shift closes.
-- Default is 15:30. Additive and safe to re-run; the app falls back to 15:30 until applied.
ALTER TABLE public.branch_shift_config
  ADD COLUMN IF NOT EXISTS cutover_time TIME NOT NULL DEFAULT '15:30';

COMMENT ON COLUMN public.branch_shift_config.cutover_time IS
  'Kitchen Shift A -> Shift B handover time (Africa/Nairobi) when shift_mode = TWO_SHIFT. Default 15:30.';
