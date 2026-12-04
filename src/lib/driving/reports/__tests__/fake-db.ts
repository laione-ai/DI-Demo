// A small in-memory stand-in for the Supabase client, covering the query
// shapes used by the Reports data/actions modules. Test-only.

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const RELATIONS: Record<string, { table: string; fk: string; many?: boolean }> = {
  learner: { table: 'learners', fk: 'learner_id' },
  instructor: { table: 'instructors', fk: 'instructor_id' },
  reminders: { table: 'lesson_reminders', fk: 'lesson_id', many: true },
};

let idSeq = 1;

export function makeFakeDb(tables: Tables, opts: { exclusion?: boolean } = {}) {
  const t = tables;
  for (const name of ['lesson_audit', 'lesson_reminders', 'lessons', 'learners', 'instructors', 'instructor_availability', 'conversations', 'messages', 'driving_school_config']) {
    t[name] ??= [];
  }

  function withJoins(table: string, row: Row, select: string): Row {
    const out: Row = { ...row };
    for (const m of select.matchAll(/(\w+):(\w+)\(/g)) {
      const rel = RELATIONS[m[1]];
      if (!rel) continue;
      if (rel.many) out[m[1]] = t[rel.table].filter((r) => r[rel.fk] === row.id);
      else out[m[1]] = t[rel.table].find((r) => r.id === row[rel.fk]) ?? null;
    }
    return out;
  }

  function query(table: string) {
    const filters: Array<(r: Row) => boolean> = [];
    let mode: 'select' | 'update' | 'insert' | 'upsert' | 'delete' = 'select';
    let selectStr = '*';
    let payload: Row | Row[] | null = null;
    let headCount = false;
    let upsertConflict: string[] = [];
    let sort: { k: string; asc: boolean } | null = null;
    let win: [number, number] | null = null;

    const rows = () => t[table].filter((r) => filters.every((f) => f(r)));
    // Postgres: a missing value never matches a comparison
    const cmp = (k: string, test: (a: string) => boolean) => (r: Row) => r[k] != null && test(String(r[k]));

    const run = (): { data: unknown; error: unknown; count?: number } => {
      if (mode === 'insert' || mode === 'upsert') {
        const list = (Array.isArray(payload) ? payload : [payload!]).map((r): Row => ({ id: `id${idSeq++}`, created_at: new Date().toISOString(), ...r }));
        for (const r of list) {
          if (table === 'lessons' && opts.exclusion !== false) {
            const clash = t.lessons.find(
              (o) =>
                o.instructor_id === r.instructor_id &&
                !['cancelled', 'rescheduled'].includes(o.status as string) &&
                Date.parse(o.starts_at as string) < Date.parse(r.ends_at as string) &&
                Date.parse(o.ends_at as string) > Date.parse(r.starts_at as string),
            );
            if (clash) return { data: null, error: { code: '23P01', message: 'exclusion' } };
          }
          if (mode === 'upsert' && upsertConflict.length) {
            const existing = t[table].find((o) => upsertConflict.every((k) => o[k] === r[k]));
            if (existing) {
              Object.assign(existing, r, { id: existing.id });
              continue;
            }
          }
          t[table].push(r);
        }
        return { data: list.map((r) => withJoins(table, r, selectStr)), error: null };
      }
      if (mode === 'delete') {
        const hit = rows();
        t[table] = t[table].filter((r) => !hit.includes(r));
        return { data: hit, error: null };
      }
      if (mode === 'update') {
        const hit = rows();
        hit.forEach((r) => Object.assign(r, payload));
        return { data: hit.map((r) => withJoins(table, r, selectStr)), error: null };
      }
      let hit = rows();
      if (sort) {
        const { k, asc } = sort;
        hit = [...hit].sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : String(a[k]) > String(b[k]) ? 1 : 0) * (asc ? 1 : -1));
      }
      if (win) hit = hit.slice(win[0], win[1] + 1);
      return { data: headCount ? null : hit.map((r) => withJoins(table, r, selectStr)), error: null, count: hit.length };
    };

    const q: Record<string, unknown> = {
      select(s = '*', o?: { count?: string; head?: boolean }) {
        selectStr = s;
        headCount = !!o?.head;
        return q;
      },
      insert(p: Row | Row[]) {
        mode = 'insert';
        payload = p;
        return q;
      },
      upsert(p: Row | Row[], o?: { onConflict?: string }) {
        mode = 'upsert';
        payload = p;
        upsertConflict = (o?.onConflict ?? '').split(',').filter(Boolean);
        return q;
      },
      update(p: Row) {
        mode = 'update';
        payload = p;
        return q;
      },
      delete() {
        mode = 'delete';
        return q;
      },
      eq(k: string, v: unknown) {
        filters.push((r) => r[k] === v);
        return q;
      },
      neq(k: string, v: unknown) {
        filters.push((r) => r[k] !== v);
        return q;
      },
      in(k: string, v: unknown[]) {
        filters.push((r) => v.includes(r[k]));
        return q;
      },
      gte(k: string, v: string) {
        filters.push(cmp(k, (a) => a >= v));
        return q;
      },
      gt(k: string, v: string) {
        filters.push(cmp(k, (a) => a > v));
        return q;
      },
      lte(k: string, v: string) {
        filters.push(cmp(k, (a) => a <= v));
        return q;
      },
      lt(k: string, v: string) {
        filters.push(cmp(k, (a) => a < v));
        return q;
      },
      or() {
        return q;
      },
      order(k: string, o?: { ascending?: boolean }) {
        sort = { k, asc: o?.ascending !== false };
        return q;
      },
      limit(n: number) {
        win = [0, n - 1];
        return q;
      },
      range(from: number, to: number) {
        win = [from, to];
        return q;
      },
      async single() {
        const r = run();
        const list = (r.data as Row[] | null) ?? [];
        if (r.error) return { data: null, error: r.error };
        return list.length ? { data: list[0], error: null } : { data: null, error: { message: 'no rows' } };
      },
      async maybeSingle() {
        const r = run();
        if (r.error) return { data: null, error: r.error };
        return { data: ((r.data as Row[] | null) ?? [])[0] ?? null, error: null };
      },
      then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
        try {
          resolve(run());
        } catch (e) {
          reject?.(e);
        }
      },
    };
    return q;
  }

  return {
    tables: t,
    from: (table: string) => query(table),
    rpc: async () => ({ error: { message: 'no rpc in fake db' } }),
  } as unknown as import('@supabase/supabase-js').SupabaseClient & { tables: Tables };
}
