DROP POLICY "Staff read sumup printed" ON public.sumup_printed_transactions;
DROP POLICY "Staff claim sumup printed" ON public.sumup_printed_transactions;
DROP POLICY "Staff release sumup printed" ON public.sumup_printed_transactions;
CREATE POLICY "Staff read sumup printed" ON public.sumup_printed_transactions FOR SELECT TO authenticated USING ((select public.is_staff((select auth.uid()))));
CREATE POLICY "Staff claim sumup printed" ON public.sumup_printed_transactions FOR INSERT TO authenticated WITH CHECK ((select public.is_staff((select auth.uid()))));
CREATE POLICY "Staff release sumup printed" ON public.sumup_printed_transactions FOR DELETE TO authenticated USING ((select public.is_staff((select auth.uid()))));