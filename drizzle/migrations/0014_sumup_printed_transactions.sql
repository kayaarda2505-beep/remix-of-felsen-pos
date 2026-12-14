CREATE TABLE public.sumup_printed_transactions (
  transaction_id text PRIMARY KEY,
  amount numeric,
  paid_at timestamptz,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE ON public.sumup_printed_transactions TO authenticated;
GRANT ALL ON public.sumup_printed_transactions TO service_role;
ALTER TABLE public.sumup_printed_transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Staff read sumup printed" ON public.sumup_printed_transactions FOR SELECT TO authenticated USING (public.is_staff(auth.uid()));
CREATE POLICY "Staff claim sumup printed" ON public.sumup_printed_transactions FOR INSERT TO authenticated WITH CHECK (public.is_staff(auth.uid()));
CREATE POLICY "Staff release sumup printed" ON public.sumup_printed_transactions FOR DELETE TO authenticated USING (public.is_staff(auth.uid()));