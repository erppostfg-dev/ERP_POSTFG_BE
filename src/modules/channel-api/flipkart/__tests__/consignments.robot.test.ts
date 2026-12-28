import { describe, expect, it } from 'vitest';
import { readCounts } from '../consignments.robot';

/* The counts the robot trusts before it reads the Scheduled list (texts as Seller Hub showed them, 28-Dec-2026). */
const page = (footer: string): string => `8\nDraft\nLast 90 Days\n34\nScheduled\n26\nAwaiting Pickup\n218\nCompleted\nLast 30 Days\n${footer}`;

describe('Seller Hub Scheduled list counts', () => {
  it('reads the footer and the Scheduled card', () => {
    expect(readCounts(page('1-10 of 34 items\n1 of 4 pages'))).toEqual({ total: 34, pages: 4, scheduled: 34 });
  });

  it('a footer counting every consignment differs from the card', () => {
    expect(readCounts(page('1-10 of 613 items1 of 62 pages'))).toEqual({ total: 613, pages: 62, scheduled: 34 });
  });

  it('a page that did not load has no counts, never 0', () => {
    expect(readCounts('Loading')).toEqual({ total: null, pages: 1, scheduled: null });
  });
});
