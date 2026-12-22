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
  score: number;
  feature: SearchResultFeature;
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
    const params: unknown[] = [minLon, minLat, maxLon, maxLat];
    let typeFilter = "";
    if (types && types.length > 0) {
      params.push(types);
      typeFilter = ` AND type = ANY($${params.length})`;
    }

    const result = await this.pool.query(
      `SELECT id, type, geometry, properties
       FROM features
       WHERE geometry IS NOT NULL
         AND min_lon <= $3
         AND max_lon >= $1
         AND min_lat <= $4
         AND max_lat >= $2${typeFilter}`,
      params
    );

    return result.rows.map(rowToFeature);
  };

  search = async (
    text: string,
    limit: number,
    types?: SearchType[]
  ): Promise<SearchResultFeature[]> => {
    const searchLower = text.toLowerCase();

    // Prepare tsquery with prefix matching for all tokens
    // "garmisch classic" → "garmisch:* & classic:*"
    const tokens = searchLower.split(/\s+/).filter(t => t.length > 0);
    const tsquery = tokens.map(t => `${t}:*`).join(' & ');

    // Skip ILIKE fallback for short queries (< 3 chars) since trigram indexes
    // need at least 3 characters to be effective
    const useTrigramFallback = searchLower.length >= 3;

    const featureTypes: SearchFeatureType[] = types
      ? (types.filter(t => FEATURE_TYPE_SET.has(t)) as SearchFeatureType[])
      : ALL_SEARCH_FEATURE_TYPES;
    const locationTypes: LocationType[] = types
      ? (types.filter(t => LOCATION_TYPE_SET.has(t)) as LocationType[])
      : ALL_LOCATION_TYPES;

    const queries: Promise<ScoredResult[]>[] = [];

    if (featureTypes.length > 0) {
      queries.push(
        useTrigramFallback
          ? this.searchFeaturesWithFallback(searchLower, tsquery, featureTypes, limit)
          : this.searchFeaturesTsvectorOnly(searchLower, tsquery, featureTypes, limit)
      );
    }

    const includeLocations =
      locationTypes.length > 0 &&
      (searchLower.length >= 2 || featureTypes.length === 0);

    if (includeLocations) {
      queries.push(
        this.searchLocations(searchLower, tsquery, locationTypes, limit)
      );
    }

    const groups = await Promise.all(queries);
    const merged = groups.flat();
    merged.sort((a, b) => b.score - a.score);
    return merged.slice(0, limit).map(item => item.feature);
  };

  private searchFeaturesTsvectorOnly = async (
    searchLower: string,
    tsquery: string,
    featureTypes: SearchFeatureType[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `SELECT id, type, geometry, properties, score FROM (
         SELECT
           id,
           type,
           geometry,
           properties,
           CASE
             WHEN type = 'skiArea' AND name_score > 0 THEN 500 + name_score * 10 + rank
             WHEN type IN ('lift', 'run') AND name_score > 0 THEN 400 + name_score * 10 + (CASE WHEN type = 'lift' THEN 1 ELSE 0 END) + rank
             WHEN type = 'skiArea' THEN 120 + rank
             WHEN type = 'lift' THEN 110 + rank
             WHEN type = 'run' THEN 100 + rank
             ELSE 0
           END AS score
         FROM (
           SELECT
             id,
             type,
             geometry,
             properties,
             rank,
             CASE
               WHEN unaccent(LOWER(properties->>'name')) = unaccent($1) THEN 3
               WHEN unaccent(LOWER(properties->>'name')) LIKE unaccent($1) || '%' THEN 2
               WHEN unaccent(LOWER(properties->>'name')) LIKE '%' || unaccent($1) || '%' THEN 1
               ELSE 0
             END AS name_score
           FROM features
           WHERE searchable_text_ts @@ to_tsquery('simple', unaccent($2))
             AND type = ANY($3)
         ) AS matched
       ) AS scored
       ORDER BY score DESC
       LIMIT $4`,
      [searchLower, tsquery, featureTypes, limit]
    );

    return result.rows.map(row => ({
      score: Number(row.score),
      feature: rowToFeature(row),
    }));
  };

  private searchFeaturesWithFallback = async (
    searchLower: string,
    tsquery: string,
    featureTypes: SearchFeatureType[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `WITH primary_matched AS (
         -- Primary: tsvector prefix search (word boundaries)
         SELECT
           id,
           type,
           geometry,
           properties,
           rank,
           CASE
             WHEN unaccent(LOWER(properties->>'name')) = unaccent($1) THEN 3
             WHEN unaccent(LOWER(properties->>'name')) LIKE unaccent($1) || '%' THEN 2
             WHEN unaccent(LOWER(properties->>'name')) LIKE '%' || unaccent($1) || '%' THEN 1
             ELSE 0
           END AS name_score
         FROM features
         WHERE searchable_text_ts @@ to_tsquery('simple', unaccent($2))
           AND type = ANY($3)
       ),
       primary_results AS (
         SELECT
           id,
           type,
           geometry,
           properties,
           CASE
             WHEN type = 'skiArea' AND name_score > 0 THEN 500 + name_score * 10 + rank
             WHEN type IN ('lift', 'run') AND name_score > 0 THEN 400 + name_score * 10 + (CASE WHEN type = 'lift' THEN 1 ELSE 0 END) + rank
             WHEN type = 'skiArea' THEN 120 + rank
             WHEN type = 'lift' THEN 110 + rank
             WHEN type = 'run' THEN 100 + rank
             ELSE 0
           END AS score
         FROM primary_matched
       ),
       fallback_results AS (
         -- Fallback: ILIKE search (substring matching anywhere)
         SELECT
           id,
           type,
           geometry,
           properties,
           50
             + (CASE
                 WHEN type = 'skiArea' THEN 3
                 WHEN type = 'lift' THEN 2
                 WHEN type = 'run' THEN 1
                 ELSE 0
               END) * 10
             + (CASE
                 WHEN unaccent(LOWER(properties->>'name')) = unaccent($1) THEN 3
                 WHEN unaccent(LOWER(properties->>'name')) LIKE unaccent($1) || '%' THEN 2
                 WHEN unaccent(LOWER(properties->>'name')) LIKE '%' || unaccent($1) || '%' THEN 1
                 ELSE 0
               END)
             + rank AS score
         FROM features
         WHERE searchable_text ILIKE '%' || unaccent($1) || '%'
           AND type = ANY($3)
           AND NOT EXISTS (SELECT 1 FROM primary_matched p WHERE p.id = features.id)
       ),
       combined_results AS (
         SELECT * FROM primary_results
         UNION ALL
         SELECT * FROM fallback_results
       )
       SELECT id, type, geometry, properties, score
       FROM combined_results
       ORDER BY score DESC
       LIMIT $4`,
      [searchLower, tsquery, featureTypes, limit]
    );

    return result.rows.map(row => ({
      score: Number(row.score),
      feature: rowToFeature(row),
    }));
  };

  private searchLocations = async (
    searchLower: string,
    tsquery: string,
    locationTypes: LocationType[],
    limit: number
  ): Promise<ScoredResult[]> => {
    const result = await this.pool.query(
      `WITH q AS (
         SELECT unaccent($1) AS needle, to_tsquery('simple', unaccent($2)) AS tsq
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
               WHEN l.name_lower LIKE q.needle || '%'
                 OR EXISTS (SELECT 1 FROM unnest(l.alt_names_lower) AS a WHERE a LIKE q.needle || '%')
                 THEN 2
               ELSE 1
             END
           ) * 10
           + l.rank
         ) AS score
       FROM locations l, q
       WHERE l.searchable_text_ts @@ q.tsq
         AND l.type = ANY($3)
       ORDER BY score DESC
       LIMIT $4`,
      [searchLower, tsquery, locationTypes, limit]
    );

    return result.rows.map(row => ({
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

      ids.push(id);
      types.push(feature.properties.type);
      searchableTexts.push(getSearchableText(feature));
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
           id, type, searchable_text, searchable_text_ts, geometry, properties,
           rank, import_id, min_lon, min_lat, max_lon, max_lat
         )
         SELECT
           v.id,
           v.type,
           unaccent(v.searchable_text),
           to_tsvector('simple', unaccent(v.searchable_text)),
           v.geometry::jsonb,
           v.properties::jsonb,
           v.rank,
           $11::uuid,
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
           $6::numeric[],
           $7::float8[],
           $8::float8[],
           $9::float8[],
           $10::float8[]
         ) AS v(
           id, type, searchable_text, geometry, properties,
           rank, min_lon, min_lat, max_lon, max_lat
         )
         ON CONFLICT (id)
         DO UPDATE SET
           type = EXCLUDED.type,
           searchable_text = EXCLUDED.searchable_text,
           searchable_text_ts = EXCLUDED.searchable_text_ts,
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

  upsert = async (feature: Feature, importID: string): Promise<void> => {
    await this.upsertBatch([feature], importID);
  };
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
