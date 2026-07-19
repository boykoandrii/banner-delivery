import type { Pool } from 'pg';
import type { IBannerRepository } from '../ports/banner-repository';
import { type Banner, type BannerRow, toBanner } from '../domain/banner';

// `NOW() AT TIME ZONE 'UTC'` rather than a bare `NOW()`: the columns are
// `TIMESTAMP` (no zone), and comparing those against a `timestamptz` makes the
// result depend on the session's TimeZone setting.
const FIND_ACTIVE_SQL = `
  SELECT id, title, image_url, target_url, priority,
         start_date, end_date, created_at, updated_at
    FROM banners
   WHERE is_active = TRUE
     AND (start_date IS NULL OR start_date <= (NOW() AT TIME ZONE 'UTC'))
     AND (end_date   IS NULL OR end_date   >  (NOW() AT TIME ZONE 'UTC'))
   ORDER BY priority DESC, created_at DESC
`;

const TOUCH_SQL = `
  UPDATE banners
     SET updated_at = (NOW() AT TIME ZONE 'UTC')
   WHERE id = $1
`;

export class PostgresBannerRepository implements IBannerRepository {
  constructor(private readonly pool: Pool) {}

  async findActive(): Promise<Banner[]> {
    const result = await this.pool.query<BannerRow>(FIND_ACTIVE_SQL);
    return result.rows.map(toBanner);
  }

  async touch(id: string): Promise<boolean> {
    const result = await this.pool.query(TOUCH_SQL, [id]);
    return (result.rowCount ?? 0) > 0;
  }
}
