import { Column, Entity, PrimaryColumn } from 'typeorm';
import { TABLES } from '../constants/db';

/**
 * master_pincodes (2026-12-08, constants/pincodes.ts): one row per Indian pincode from the India Post directory. city =
 * its district, state = our spelling (the one sent to Uniware). Loaded by `npm run pincodes:load`; nothing else writes it.
 */
@Entity({ name: TABLES.MASTER_PINCODES })
export class MasterPincode {
  @PrimaryColumn({ name: 'pincode', type: 'char', length: 6 })
  pincode: string;

  @Column({ name: 'city', type: 'varchar', length: 100 })
  city: string;

  @Column({ name: 'state', type: 'varchar', length: 60 })
  state: string;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6, default: () => 'CURRENT_TIMESTAMP(6)', onUpdate: 'CURRENT_TIMESTAMP(6)' })
  updatedAt: Date;
}
