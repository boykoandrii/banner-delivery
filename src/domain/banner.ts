/**
 * Dates are ISO strings rather than `Date` because this object round-trips
 * through JSON into Redis and back, and `Date` does not survive that trip.
 */
export interface Banner {
  readonly id: string;
  readonly title: string;
  readonly imageUrl: string;
  readonly targetUrl: string;
  readonly priority: number;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** As Postgres returns it. */
export interface BannerRow {
  readonly id: string;
  readonly title: string;
  readonly image_url: string;
  readonly target_url: string;
  readonly priority: number | null;
  readonly start_date: Date | null;
  readonly end_date: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const toIso = (value: Date | null): string | null =>
  value === null ? null : value.toISOString();

export const toBanner = (row: BannerRow): Banner => ({
  id: row.id,
  title: row.title,
  imageUrl: row.image_url,
  targetUrl: row.target_url,
  // `priority INT DEFAULT 0` is nullable in the given DDL.
  priority: row.priority ?? 0,
  startDate: toIso(row.start_date),
  endDate: toIso(row.end_date),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});
