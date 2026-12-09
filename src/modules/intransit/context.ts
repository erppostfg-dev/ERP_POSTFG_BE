import type { QcChannelRow } from './qc/summary';
import { defaultFacilityStock, FACILITY_GROUPS, type FacilityGroups, type FacilityStock } from '../../constants';
import type { ComboCheckResult } from './combo-check';
import type { NewSku, SkuFill, SkuReviewSettings } from './sku-fill';
import type { WhSummaryRow } from './stages/wh-summary';
import path from 'path';
import { withOurColumns } from './columns';
import { Frame } from './frame';
import { readCsv } from './io';

/*
 * The run context passed through every stage (intransit-service/intransit/context.py). Stages talk to each other
 * only through named frames held here; which stage writes which frame is listed in pipeline.ts (FRAMES).
 */

export interface IntransitSettings {
  /** Folder with the 19 input CSVs. */
  inputDir: string;
  /** The template workbook (Intransit_Stock_Report.xlsx). */
  templateXlsx: string;
  /** Where the report is written. */
  outputDir: string;
  /** Reference date (YYYY-MM-DD) for the age-based rules, so a rerun gives the same report. */
  asOf: string;
  /**
   * Start date (YYYY-MM-DD): Shipment_Status rows and PO_Format lines with an earlier Entry Date are dropped before
   * the stages run (user's fix plan W1, 2026-10-19: the reference report starts at 1 Aug). Null/absent = keep all.
   */
  fromDate?: string | null;
  /**
   * The stock the report counts, [group, Channel type, facilities] (master_facilities.intransit_group, read by the
   * server before the build, 2026-10-30). Absent = FACILITY_GROUPS (the CLI build, no database).
   */
  facilityGroups?: FacilityGroups;
  /**
   * Each counted facility's feed and units formula by lower-case code (Masters > Warehouses, 2026-11-02; read by the
   * server with facilityGroups). Absent, or a facility missing = its bucket's default (the CLI build).
   */
  facilityStock?: Record<string, FacilityStock>;
  /**
   * Filling missing Sheet35 values (Uniware MRP, COGS = 20% of MRP) and finding new SKUs (user, 2026-11-02; sku-fill.ts).
   * Absent = neither (the CLI build).
   */
  skuReview?: SkuReviewSettings;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The start date from a setting: "YYYY-MM-DD" (fixed), a number of days before asOf ("80" = rolling), or blank (none).
 * Throws on anything else, so a typo in .env or the request is not silently ignored.
 */
export const resolveFromDate = (spec: string | null | undefined, asOf: string): string | null => {
  const s = (spec ?? '').trim();
  if (s === '') return null;
  if (DAY_RE.test(s) && !Number.isNaN(Date.parse(s))) return s;
  if (/^\d+$/.test(s)) return new Date(Date.parse(asOf) - Number(s) * 86400000).toISOString().slice(0, 10);
  throw new Error(`start date must be YYYY-MM-DD or a number of days, got "${s}"`);
};

/** Export-B2B quantity lookups (stage lookups), used by quantities and b2b_orders. */
export interface Lookups {
  /** One row per PO: PO Number + QTY_COLS. */
  po: Frame;
  /** One row per (PO, Channel SKU Code). */
  channel: Frame;
  /** One row per (PO, SKU Code). */
  sku: Frame;
  /** The PO keys present in Export-B2B. */
  poKeys: Set<string>;
  /** PO key -> its distinct Sale Order Status values, comma-joined. */
  status: Map<string, string>;
  qtyCols: readonly string[];
}

export class Context {
  readonly frames = new Map<string, Frame>();
  readonly timings: Record<string, number> = {};
  /** The mail's WH table (stages/wh-summary.ts), kept with the run. */
  whSummary?: WhSummaryRow[];
  /** The same table of the unsynced (quarantined) stock, when the snapshot carries it (2026-12-02). */
  whSummaryUnsynced?: WhSummaryRow[];
  /** Things a person should see about this build (shown with the run, e.g. an optional input with no copy). */
  readonly warnings: string[] = [];
  lookups?: Lookups;
  /** Sheet35 values this build filled (stage final_sku; saved to the master by the server). */
  skuFills: SkuFill[] = [];
  /** New SKUs / marketplace codes and the other issues to ask about (stage final_sku). */
  newSkus: NewSku[] = [];
  /** The QC report's per-channel table (qc/summary.ts). */
  qcSummary?: QcChannelRow[];
  /** The combo check, when stage final_sku already ran it (for the question list); else run after the build. */
  comboCheck?: ComboCheckResult;
  private readonly inputs = new Map<string, Promise<Frame>>();
  private readonly t0 = Date.now();

  constructor(
    readonly settings: IntransitSettings,
    private readonly onLog?: (line: string) => void,
  ) {}

  /** Log a warning and keep it for the run's result. */
  warn(msg: string): void {
    this.warnings.push(msg);
    this.log(`  WARNING ${msg}`);
  }

  get facilityGroups(): FacilityGroups {
    return this.settings.facilityGroups ?? FACILITY_GROUPS;
  }

  /** A counted facility's feed and formula: the stored one, else its bucket's default; null = a bucket without one. */
  stockOf(group: string, code: string): FacilityStock | null {
    return this.settings.facilityStock?.[code.toLowerCase()] ?? defaultFacilityStock(group, code);
  }

  log(msg: string): void {
    const line = `[${((Date.now() - this.t0) / 1000).toFixed(1).padStart(6)}s] ${msg}`;
    if (this.onLog) this.onLog(line);
    else console.log(line);
  }

  inputPath(name: string): string {
    return path.join(this.settings.inputDir, name);
  }

  /**
   * Hand the stages a prepared copy of an input instead of the file (the QC report, 2026-12-02: Shipment_Status /
   * PO_Format cut to the QC channels before the shared D2C stages read them). Call before the first read of `name`.
   */
  seedInput(name: string, frame: Frame): void {
    this.inputs.set(name, Promise.resolve(frame));
  }

  /**
   * All-text read of an input CSV, cached for the run (frames are never changed in place, so sharing is safe). A
   * header written differently or under another name of one of our columns is read as ours (columns.ts), and logged.
   */
  readInput(name: string): Promise<Frame> {
    let f = this.inputs.get(name);
    if (!f) {
      f = readCsv(this.inputPath(name)).then((df) => {
        const { frame, renamed } = withOurColumns(name, df);
        if (renamed.length) this.log(`  ${name}: read column ${renamed.join(', ')}`);
        return frame;
      });
      this.inputs.set(name, f);
    }
    return f;
  }

  get(name: string): Frame {
    const f = this.frames.get(name);
    if (!f) throw new Error(`frame not built yet: ${name}`);
    return f;
  }

  set(name: string, frame: Frame): void {
    this.frames.set(name, frame);
  }

  getLookups(): Lookups {
    if (!this.lookups) throw new Error('lookups not built yet');
    return this.lookups;
  }
}

/** "1234567" -> "1,234,567" (Python's f"{n:,}"). */
export const fmtInt = (n: number): string => Math.trunc(n).toLocaleString('en-US');
