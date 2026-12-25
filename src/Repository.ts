import type { SkiAreaSummaryFeature } from "openskidata-format";
import { Pool } from "pg";

import { computeBounds } from "./geometry.ts";
import { calculateLocationRank, calculateRank } from "./RankCalculator.ts";
import type {
  Feature,
  LocationFeature,
  LocationType,
  SearchFeatureType,
  SearchResultFeature,
  SearchType,
} from "./types.ts";

const ALL_SEARCH_FEATURE_TYPES: SearchFeatureType[] = ["skiArea", "lift", "run"];
const ALL_LOCATION_TYPES: LocationType[] = ["peak", "city", "town", "village"];
const FEATURE_TYPE_SET = new Set<string>(ALL_SEARCH_FEATURE_TYPES);
const LOCATION_TYPE_SET = new Set<string>(ALL_LOCATION_TYPES);

interface ScoredResult {
  id: string;
  score: number;
  feature: SearchResultFeature;
}

/**
 * Prefix-matches every word of the search text ($1): "garmisch classic" → 'garmisch':* & 'classic':*
 *
 * Words are quoted so tsquery operators in user input are treated as text, and so Postgres
 * splits them ("St.Anton", "A/B", "10-12") the same way it did when indexing. This happens after
 * unaccent, as that can itself produce quotes and operators (’ → ', ⑴ → (1)).
 */
const PREFIX_TSQUERY_SQL = `to_tsquery('simple',
  '''' || replace(
    nullif(btrim(regexp_replace(unaccent($1), '[\\s''\\\\]+', ' ', 'g')), ''),
    ' ', ''':* & '''
  ) || ''':*')`;

export function buildGetInBoundsQuery(
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
  types?: string[]
): { text: string; values: unknown[] } {
  const values: unknown[] = [minLon, minLat, maxLon, maxLat];
  let typeFilter = "";
  if (types && types.length > 0) {
    values.push(types);
    typeFilter = ` AND type = ANY($${values.length})`;
  }

  return {
    text: `SELECT id, type, geometry, properties
       FROM features
       WHERE geometry IS NOT NULL
         AND box(point(min_lon, min_lat), point(max_lon, max_lat)) && box(point($1, $2), point($3, $4))
         AND min_lon <= $3
         AND max_lon >= $1
         AND min_lat <= $4
         AND max_lat >= $2${typeFilter}`,
    values,
  };
}

export class Repository {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  has = async (id: string): Promise<boolean> => {
    const result = await this.pool.query(
      "SELECT EXISTS(SELECT 1 FROM features WHERE id = $1) as exists",
      [id]
    );
    return result.rows[0].exists;
  };

  get = async (id: string): Promise<Feature> => {
    const result = await this.pool.query(
      `SELECT id, type, geometry, properties
       FROM features
       WHERE id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      throw new Error(`Feature ${id} not found`);
    }

    return rowToFeature(result.rows[0]);
  };

  getBySourceId = async (sourceType: string, sourceId: string): Promise<Feature> => {
    const result = await this.pool.query(
      `SELECT f.id, f.type, f.geometry, f.properties
       FROM features f
       JOIN feature_sources fs ON f.id = fs.feature_id
       WHERE fs.source_type = $1 AND fs.source_id = $2
       LIMIT 1`,
      [sourceType, sourceId]
    );

    if (result.rows.length === 0) {
      throw new Error(`Feature with source ${sourceType}/${sourceId} not found`);
    }

    return rowToFeature(result.rows[0]);
  };

  /**
   * Returns features whose bounding box overlaps the given bounding box.
   * This is an envelope-overlap match, so it can include features that only
   * clip the box even when their geometry falls outside it.
   */
  getInBounds = async (
    minLon: number,
    minLat: number,
    maxLon: number,
    maxLat: number,
    types?: string[]
  ): Promise<Feature[]> => {
    const query = buildGetInBoundsQuery(minLon, minLat, maxLon, maxLat, types);
    const result = await this.pool.query(query.text, query.values);

    return result.rows.map(rowToFeature);
  };

  search = async (
    text: string,
    limit: number,
    types?: SearchType[]
  ): Promise<SearchResultFeature[]> => {
    // Punctuation-only queries can't match any indexed word
    if (!/[\p{L}\p{N}]/u.test(text)) {
      return [];
    }

    const searchLower = text.toLowerCase();
    const searchLikePattern = escapeLikePattern(searchLower);

    // Skip ILIKE fallback for short queries (< 3 chars) since trigram indexes
    // need at least 3 characters to be effective
    const useTrigramFallback = searchLower.length >= 3;

    const featureTypes: SearchFeatureType[] = types
      ? (types.filter(t => FEATURE_TYPE_SET.has(t)) as SearchFeatureType[])
      : ALL_SEARCH_FEATURE_TYPES;
    const locationTypes: LocationType[] = types
      ? (types.filter(t => LOCATION_TYPE_SET.has(t)) as LocationType[])
      : ALL_LOCATION_TYPES;

    const includeLocations =
      locationTypes.length > 0 &&
      (searchLower.length >= 2 || featureTypes.length === 0);

    const [primaryFeatures, locationResults] = await Promise.all([
      featureTypes.length > 0
        ? this.searchFeaturesTsvectorOnly(searchLower, searchLikePattern, featureTypes, limit)
        : Promise.resolve<ScoredResult[]>([]),
      includeLocations
        ? this.searchLocations(searchLower, searchLikePattern, locationTypes, limit)
        : Promise.resolve<ScoredResult[]>([]),
    ]);

    const combinedCount = primaryFeatures.length + locationResults.length;
    let fallbackFeatures: ScoredResult[] = [];

    if (useTrigramFallback && featureTypes.length > 0 && combinedCount < limit) {
      const remainingLimit = limit - combinedCount;
      const excludeIds = primaryFeatures.map(item => item.id);
      fallbackFeatures = await this.searchFeaturesTrigramFallback(
        searchLower,
        searchLikePattern,
        featureTypes,
        excludeIds,
        remainingLimit
      );
    }

    const merged = [...primaryFeatures, ...locationResults, ...fallbackFeatures];
    merged.sort((a, b) => b.score - a.score);
    return merged.slice(0, limit).map(item => item.feature);
  };

  private searchFeaturesTsvectorOnly = async (
    searchLower: string,
    searchLikePattern: string,
    featureTypes: SearchFeatureType[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `WITH q AS MATERIALIZED (
         SELECT
           unaccent($1) AS needle,
           unaccent($4) AS like_needle,
           ${PREFIX_TSQUERY_SQL} AS tsq
       ),
       matched AS MATERIALIZED (
         SELECT
           f.id,
           f.type,
           f.rank,
           f.name_lower AS norm_name
         FROM features f
         WHERE f.searchable_text_ts @@ (SELECT tsq FROM q)
           AND f.type = ANY($2)
       ),
       scored AS (
         SELECT
           m.id,
           CASE
             WHEN m.type = 'skiArea' AND ns.name_score > 0 THEN 500 + ns.name_score * 10 + m.rank
             WHEN m.type IN ('lift', 'run') AND ns.name_score > 0 THEN 400 + ns.name_score * 10 + (CASE WHEN m.type = 'lift' THEN 1 ELSE 0 END) + m.rank
             WHEN m.type = 'skiArea' THEN 120 + m.rank
             WHEN m.type = 'lift' THEN 110 + m.rank
             WHEN m.type = 'run' THEN 100 + m.rank
             ELSE 0
           END AS score
         FROM matched m
         CROSS JOIN q
         CROSS JOIN LATERAL (
           SELECT
             CASE
               WHEN m.norm_name = q.needle THEN 3
               WHEN m.norm_name LIKE q.like_needle || '%' ESCAPE '\\' THEN 2
               WHEN m.norm_name LIKE '%' || q.like_needle || '%' ESCAPE '\\' THEN 1
               ELSE 0
             END AS name_score
         ) AS ns
       ),
       top_ids AS (
         SELECT id, score
         FROM scored
         ORDER BY score DESC
         LIMIT $3
       )
       SELECT f.id, f.type, f.geometry, f.properties, t.score
       FROM top_ids t
       JOIN features f ON f.id = t.id
       ORDER BY t.score DESC`,
      [searchLower, featureTypes, limit, searchLikePattern]
    );

    return result.rows.map(row => ({
      id: row.id,
      score: Number(row.score),
      feature: rowToFeature(row),
    }));
  };

  private searchFeaturesTrigramFallback = async (
    searchLower: string,
    searchLikePattern: string,
    featureTypes: SearchFeatureType[],
    excludeIds: string[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `WITH q AS MATERIALIZED (
         SELECT unaccent($1) AS needle, unaccent($5) AS like_needle
       ),
       matched AS MATERIALIZED (
         SELECT
           f.id,
           f.type,
           f.rank,
           f.name_lower AS norm_name
         FROM features f
         WHERE f.searchable_text ILIKE '%' || (SELECT like_needle FROM q) || '%' ESCAPE '\\'
           AND f.type = ANY($2)
           AND f.id != ALL($3::varchar[])
       ),
       top_ids AS (
         SELECT
           m.id,
           (
             50
             + (CASE
                 WHEN m.type = 'skiArea' THEN 3
                 WHEN m.type = 'lift' THEN 2
                 WHEN m.type = 'run' THEN 1
                 ELSE 0
               END) * 10
             + (CASE
                 WHEN m.norm_name = q.needle THEN 3
                 WHEN m.norm_name LIKE q.like_needle || '%' ESCAPE '\\' THEN 2
                 WHEN m.norm_name LIKE '%' || q.like_needle || '%' ESCAPE '\\' THEN 1
                 ELSE 0
               END)
             + m.rank
           ) AS score
         FROM matched m
         CROSS JOIN q
         ORDER BY score DESC
         LIMIT $4
       )
       SELECT f.id, f.type, f.geometry, f.properties, t.score
       FROM top_ids t
       JOIN features f ON f.id = t.id
       ORDER BY t.score DESC`,
      [searchLower, featureTypes, excludeIds, limit, searchLikePattern]
    );

    return result.rows.map(row => ({
      id: row.id,
      score: Number(row.score),
      feature: rowToFeature(row),
    }));
  };

  private searchLocations = async (
    searchLower: string,
    searchLikePattern: string,
    locationTypes: LocationType[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `WITH q AS (
         SELECT unaccent($1) AS needle, unaccent($4) AS like_needle, ${PREFIX_TSQUERY_SQL} AS tsq
       )
       SELECT
         l.id,
         l.type,
         l.name,
         l.lon,
         l.lat,
         l.elevation,
         l.country,
         l.region,
         (
           CASE WHEN l.type = 'peak' THEN 208 ELSE 200 END
           + (
             CASE
               WHEN l.name_lower = q.needle
                 OR q.needle = ANY(l.alt_names_lower)
                 THEN 3
               WHEN l.name_lower LIKE q.like_needle || '%' ESCAPE '\\'
                 OR EXISTS (SELECT 1 FROM unnest(l.alt_names_lower) AS a WHERE a LIKE q.like_needle || '%' ESCAPE '\\')
                 THEN 2
               ELSE 1
             END
           ) * 10
           + l.rank
         ) AS score
       FROM locations l, q
       WHERE l.searchable_text_ts @@ q.tsq
         AND l.type = ANY($2)
       ORDER BY score DESC
       LIMIT $3`,
      [searchLower, locationTypes, limit, searchLikePattern]
    );

    return result.rows.map(row => ({
      id: row.id,
      score: Number(row.score),
      feature: rowToLocationFeature(row),
    }));
  };

  removeExceptImport = async (importID: string): Promise<void> => {
    await this.pool.query(
      "DELETE FROM features WHERE import_id != $1",
      [importID]
    );
  };

  removeLocationsExceptImport = async (importID: string): Promise<void> => {
    await this.pool.query(
      "DELETE FROM locations WHERE import_id != $1",
      [importID]
    );
  };

  upsertLocationsBatch = async (
    locations: LocationFeature[],
    importID: string
  ): Promise<void> => {
    if (locations.length === 0) {
      return;
    }

    const ids: string[] = [];
    const types: string[] = [];
    const names: string[] = [];
    const altNamesJson: string[] = [];
    const searchableTexts: string[] = [];
    const lons: number[] = [];
    const lats: number[] = [];
    const elevations: (number | null)[] = [];
    const prominences: (number | null)[] = [];
    const populations: (number | null)[] = [];
    const countries: (string | null)[] = [];
    const countryCodes: (string | null)[] = [];
    const regions: (string | null)[] = [];
    const regionCodes: (string | null)[] = [];
    const ranks: number[] = [];

    for (const loc of locations) {
      const p = loc.properties;
      const alts = p.altNames ?? [];
      ids.push(p.id);
      types.push(p.type);
      names.push(p.name);
      altNamesJson.push(JSON.stringify(alts));
      searchableTexts.push([p.name, ...alts].join(" "));
      lons.push(loc.geometry.coordinates[0]);
      lats.push(loc.geometry.coordinates[1]);
      elevations.push(p.elevation ?? null);
      prominences.push(p.prominence ?? null);
      populations.push(p.population ?? null);
      countries.push(p.country ?? null);
      countryCodes.push(p.countryCode ?? null);
      regions.push(p.region ?? null);
      regionCodes.push(p.regionCode ?? null);
      ranks.push(calculateLocationRank(p));
    }

    await this.pool.query(
      `INSERT INTO locations (
         id, type, name, name_lower, alt_names_lower, searchable_text_ts,
         lon, lat, elevation, prominence, population,
         country, country_code, region, region_code, rank, import_id
       )
       SELECT
         v.id,
         v.type,
         v.name,
         unaccent(LOWER(v.name)),
         COALESCE(
           ARRAY(
             SELECT unaccent(LOWER(elem))
             FROM jsonb_array_elements_text(v.alt_names_json::jsonb) AS elem
           ),
           '{}'::text[]
         ),
         to_tsvector('simple', unaccent(v.searchable_text)),
         v.lon,
         v.lat,
         v.elevation,
         v.prominence,
         v.population,
         v.country,
         v.country_code,
         v.region,
         v.region_code,
         v.rank,
         $16::uuid
       FROM unnest(
         $1::varchar[],
         $2::varchar[],
         $3::text[],
         $4::text[],
         $5::text[],
         $6::float8[],
         $7::float8[],
         $8::float8[],
         $9::float8[],
         $10::int4[],
         $11::text[],
         $12::varchar[],
         $13::text[],
         $14::varchar[],
         $15::float4[]
       ) AS v(
         id, type, name, alt_names_json, searchable_text,
         lon, lat, elevation, prominence, population,
         country, country_code, region, region_code, rank
       )
       ON CONFLICT (id)
       DO UPDATE SET
         type = EXCLUDED.type,
         name = EXCLUDED.name,
         name_lower = EXCLUDED.name_lower,
         alt_names_lower = EXCLUDED.alt_names_lower,
         searchable_text_ts = EXCLUDED.searchable_text_ts,
         lon = EXCLUDED.lon,
         lat = EXCLUDED.lat,
         elevation = EXCLUDED.elevation,
         prominence = EXCLUDED.prominence,
         population = EXCLUDED.population,
         country = EXCLUDED.country,
         country_code = EXCLUDED.country_code,
         region = EXCLUDED.region,
         region_code = EXCLUDED.region_code,
         rank = EXCLUDED.rank,
         import_id = EXCLUDED.import_id`,
      [
        ids,
        types,
        names,
        altNamesJson,
        searchableTexts,
        lons,
        lats,
        elevations,
        prominences,
        populations,
        countries,
        countryCodes,
        regions,
        regionCodes,
        ranks,
        importID,
      ]
    );
  };

  upsertBatch = async (features: Feature[], importID: string): Promise<void> => {
    if (features.length === 0) {
      return;
    }

    // Deduplicate by feature ID using last-write-wins order so PostgreSQL
    // ON CONFLICT (id) DO UPDATE never fails on duplicate keys within a batch.
    const dedupedById = new Map<string, Feature>();
    for (const feature of features) {
      dedupedById.set(feature.properties.id, feature);
    }
    const dedupedFeatures = Array.from(dedupedById.values());

    const ids: string[] = [];
    const types: string[] = [];
    const searchableTexts: string[] = [];
    const names: (string | null)[] = [];
    const geometries: (string | null)[] = [];
    const propertiesJson: string[] = [];
    const ranks: number[] = [];
    const minLons: (number | null)[] = [];
    const minLats: (number | null)[] = [];
    const maxLons: (number | null)[] = [];
    const maxLats: (number | null)[] = [];

    const sourceFeatureIds: string[] = [];
    const sourceTypes: string[] = [];
    const sourceIds: string[] = [];

    for (const feature of dedupedFeatures) {
      const id = feature.properties.id;
      const bounds = computeBounds(feature.geometry);
      const name =
        "name" in feature.properties && typeof feature.properties.name === "string"
          ? feature.properties.name
          : null;

      ids.push(id);
      types.push(feature.properties.type);
      searchableTexts.push(getSearchableText(feature));
      names.push(name);
      geometries.push(
        feature.geometry == null ? null : JSON.stringify(feature.geometry)
      );
      propertiesJson.push(JSON.stringify(feature.properties));
      ranks.push(calculateRank(feature));
      minLons.push(bounds?.minLon ?? null);
      minLats.push(bounds?.minLat ?? null);
      maxLons.push(bounds?.maxLon ?? null);
      maxLats.push(bounds?.maxLat ?? null);

      const sources =
        (feature.properties as { sources?: Array<{ type: string; id: unknown }> })
          .sources ?? [];
      for (const source of sources) {
        sourceFeatureIds.push(id);
        sourceTypes.push(source.type);
        sourceIds.push(String(source.id));
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `INSERT INTO features (
           id, type, searchable_text, searchable_text_ts, name_lower, geometry, properties,
           rank, import_id, min_lon, min_lat, max_lon, max_lat
         )
         SELECT
           v.id,
           v.type,
           unaccent(v.searchable_text),
           to_tsvector('simple', unaccent(v.searchable_text)),
           unaccent(LOWER(v.name)),
           v.geometry::jsonb,
           v.properties::jsonb,
           v.rank,
           $12::uuid,
           v.min_lon,
           v.min_lat,
           v.max_lon,
           v.max_lat
         FROM unnest(
           $1::varchar[],
           $2::varchar[],
           $3::text[],
           $4::text[],
           $5::text[],
           $6::text[],
           $7::numeric[],
           $8::float8[],
           $9::float8[],
           $10::float8[],
           $11::float8[]
         ) AS v(
           id, type, searchable_text, name, geometry, properties,
           rank, min_lon, min_lat, max_lon, max_lat
         )
         ON CONFLICT (id)
         DO UPDATE SET
           type = EXCLUDED.type,
           searchable_text = EXCLUDED.searchable_text,
           searchable_text_ts = EXCLUDED.searchable_text_ts,
           name_lower = EXCLUDED.name_lower,
           geometry = EXCLUDED.geometry,
           properties = EXCLUDED.properties,
           rank = EXCLUDED.rank,
           import_id = EXCLUDED.import_id,
           min_lon = EXCLUDED.min_lon,
           min_lat = EXCLUDED.min_lat,
           max_lon = EXCLUDED.max_lon,
           max_lat = EXCLUDED.max_lat,
           updated_at = NOW()`,
        [
          ids,
          types,
          searchableTexts,
          names,
          geometries,
          propertiesJson,
          ranks,
          minLons,
          minLats,
          maxLons,
          maxLats,
          importID,
        ]
      );

      await client.query(
        "DELETE FROM feature_sources WHERE feature_id = ANY($1::varchar[])",
        [ids]
      );

      if (sourceFeatureIds.length > 0) {
        await client.query(
          `INSERT INTO feature_sources (feature_id, source_type, source_id)
           SELECT v.feature_id, v.source_type, v.source_id
           FROM unnest($1::varchar[], $2::varchar[], $3::text[])
             AS v(feature_id, source_type, source_id)
           ON CONFLICT (feature_id, source_type, source_id) DO NOTHING`,
          [sourceFeatureIds, sourceTypes, sourceIds]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original error if rollback fails.
      }
      throw error;
    } finally {
      client.release();
    }
  };
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function getSearchableText(feature: Feature | SkiAreaSummaryFeature): string {
  let searchableText: (string | undefined | null)[] = [];

  if ('name' in feature.properties) {
    searchableText.push(feature.properties.name);
  }

  if ('places' in feature.properties) {
    feature.properties.places.forEach(place => {
      searchableText.push(place.localized.en.locality);
    });
  }

  if ('skiAreas' in feature.properties) {
    feature.properties.skiAreas.forEach(skiArea => {
      searchableText.push(getSearchableText(skiArea));
    });
  }

  return [...new Set(searchableText.filter((v): v is string => !!v))].join(' ');
}

function rowToFeature(row: any): any {
  return {
    type: "Feature",
    properties: row.properties,
    geometry: row.geometry,
  };
}

function rowToLocationFeature(row: any): LocationFeature {
  const properties: LocationFeature["properties"] = {
    id: row.id,
    type: row.type,
    name: row.name,
  };
  if (row.elevation !== null && row.elevation !== undefined) {
    properties.elevation = Number(row.elevation);
  }
  if (row.country) {
    properties.country = row.country;
  }
  if (row.region) {
    properties.region = row.region;
  }

  return {
    type: "Feature",
    properties,
    geometry: {
      type: "Point",
      coordinates: [Number(row.lon), Number(row.lat)],
    },
  };
}
