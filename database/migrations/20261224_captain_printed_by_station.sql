-- Records which cashier station/terminal actually printed a captain order ticket.
ALTER TABLE pos_shift_orders
  ADD COLUMN IF NOT EXISTS captain_printed_by_station text;
