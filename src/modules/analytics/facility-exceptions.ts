import { AppDataSource } from '../../config/data-source';
import { FACILITY_PICK, TABLES } from '../../constants';

/*
 * Facility exceptions (PRD piece 5, 2026-12-24): how often POs ship from another warehouse than their location's master
 * one, from po_facility_exceptions (read only): by week, channel, location, reason and person, how many also updated the
 * master, and the locations that keep needing it (a master to fix). Dates = IST days of the pick.
 */

type Row = { week: string; channel: string; location: string | null; reason: string; who: string | null; updated: number; masterTo: string | null; toFacility: string; n: number };

const count = <K extends string>(rows: Row[], key: (r: Row) => K) => {
  const m = new Map<K, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + r.n);
  return [...m.entries()].map(([k, n]) => ({ key: k, count: n })).sort((a, b) => b.count - a.count);
};

export const facilityExceptions = async (from: string, to: string) => {
  // one grouped read; the IST day = created_at + 5:30
  const rows = await AppDataSource.query<Row[]>(
    `SELECT DATE_FORMAT(DATE_SUB(DATE(e.created_at + INTERVAL 330 MINUTE), INTERVAL WEEKDAY(e.created_at + INTERVAL 330 MINUTE) DAY), '%Y-%m-%d') week,
            e.channel, e.location_code location, e.reason, e.created_by_email who, e.master_updated updated, e.master_facility masterTo, e.to_facility toFacility, COUNT(*) n
       FROM ${TABLES.PO_FACILITY_EXCEPTIONS} e
      WHERE e.created_at >= (? - INTERVAL 330 MINUTE) AND e.created_at < (? + INTERVAL 1 DAY - INTERVAL 330 MINUTE)
      GROUP BY week, e.channel, e.location_code, e.reason, e.created_by_email, e.master_updated, e.master_facility, e.to_facility`,
    [from, to],
  );
  const list = rows.map((r) => ({ ...r, n: Number(r.n), updated: Number(r.updated) }));
  const total = list.reduce((s, r) => s + r.n, 0);
  const repeat = count(list, (r) => `${r.channel} · ${r.location ?? '—'}`).filter((x) => x.count >= 2);
  return {
    from, to, total,
    masterUpdated: list.filter((r) => r.updated).reduce((s, r) => s + r.n, 0),
    byWeek: count(list, (r) => r.week).sort((a, b) => a.key.localeCompare(b.key)),
    byChannel: count(list, (r) => r.channel),
    byLocation: count(list, (r) => `${r.channel} · ${r.location ?? '—'}`),
    byReason: count(list, (r) => r.reason).map((x) => ({ ...x, label: FACILITY_PICK.REASONS[x.key] ?? x.key })),
    byPerson: count(list, (r) => r.who ?? '—'),
    byMove: count(list, (r) => `${r.masterTo ?? '—'} → ${r.toFacility}`),
    /** Locations picked away from their master 2+ times in the period and never updated: fix the master. */
    repeatLocations: repeat,
  };
};
