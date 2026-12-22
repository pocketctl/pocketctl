import type pg from 'pg'

// Created by the explicit migrator only. No job is enrolled by installation.
export async function installMaintenance(db: Pick<pg.Pool,'query'>) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS public.storage_maintenance_control (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
      paused boolean NOT NULL DEFAULT true,
      generation text, healthy_since timestamptz,
      last_sample timestamptz, next_run_at timestamptz NOT NULL DEFAULT '-infinity'
    );
    ALTER TABLE public.storage_maintenance_control
      ADD COLUMN IF NOT EXISTS usage_next_run_at timestamptz NOT NULL DEFAULT '-infinity';
    INSERT INTO public.storage_maintenance_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS public.maintenance_job_progress (
      job_kind text NOT NULL CHECK(job_kind IN ('usage','retirement')),
      scope_key text NOT NULL, generation text NOT NULL,
      status text NOT NULL DEFAULT 'paused' CHECK(status IN ('paused','ready','done','failed')),
      cursor jsonb NOT NULL DEFAULT '{}', cutoff timestamptz NOT NULL DEFAULT now(),
      phase text NOT NULL DEFAULT 'queued', attempts integer NOT NULL DEFAULT 0,
      next_run_at timestamptz NOT NULL DEFAULT now(), last_error_code text,
      page_size integer NOT NULL DEFAULT 128 CHECK (page_size BETWEEN 1 AND 128),
      verified_count bigint NOT NULL DEFAULT 0,
      PRIMARY KEY(job_kind,scope_key,generation)
    );
    CREATE INDEX IF NOT EXISTS maintenance_due ON public.maintenance_job_progress(status,next_run_at,job_kind);
    CREATE UNIQUE INDEX IF NOT EXISTS maintenance_one_scope ON public.maintenance_job_progress(job_kind,scope_key)
      WHERE status='ready';
    REVOKE ALL ON public.maintenance_job_progress,public.storage_maintenance_control FROM PUBLIC;
    CREATE OR REPLACE VIEW public.storage_maintenance_health AS
      SELECT (NOT paused AND healthy_since<=now()-interval '5 minutes' AND last_sample>=now()-interval '20 seconds') AS allowed
      FROM public.storage_maintenance_control WHERE singleton;
    REVOKE ALL ON public.storage_maintenance_health FROM PUBLIC;
    DO $grants$ BEGIN
      IF to_regrole('pocketctl_retirement_worker') IS NOT NULL THEN
        GRANT SELECT,UPDATE ON public.maintenance_job_progress,public.storage_maintenance_control TO pocketctl_retirement_worker;
      END IF;
    END $grants$;
  `)
}
