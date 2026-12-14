DROP POLICY IF EXISTS "Auth read tables limited" ON public.dining_tables;
DROP POLICY IF EXISTS "Managers read full tables" ON public.dining_tables;
CREATE POLICY "Staff read tables" ON public.dining_tables
  FOR SELECT TO authenticated
  USING ((select public.is_staff((select auth.uid()))));